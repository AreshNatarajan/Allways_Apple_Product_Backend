// ============================================================
// Regression test: customer-specific special pricing for serial products.
// The rule is GLOBAL (CustomerPricingRule, keyed by the customer's
// normalized mobile number): the same customer's record at any branch gets
// the same rule; customer records stay branch-scoped and are never merged.
//
//   npm run test:customer-special-pricing
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Real controllers (Global Settings, customer special pricing, quote,
// createSale, updateSale, Replacement, Return, getSaleById, P&L) against a
// disposable database. Unit: cost 60,000, list price 69,000, margin 1,000
// -> special price 61,000. The sale line keeps the ERP's conventions:
// sellingPrice = list price, discount = full reduction to the actual price,
// finalAmount = actual price, profit = actual - cost, margin-scheme GST on
// that profit; pricing.specialDiscount + additionalDiscount = discount.
//
// Runs against a NEW, EMPTY local database:  shopping-app-test-spcust-<14 digits>
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the database name is exactly shopping-app-test-spcust-<14 digits>
//   - that database does not exist yet, and the server is a replica set
// The database is left in place after the run; drop it yourself when done.
// ============================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

const SERVER_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017";
const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const DB_NAME = `shopping-app-test-spcust-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-spcust-\d{14}$/;
const FORBIDDEN_DB_PARTS = ["profit-analysis", "dev-copy", "development", "production", "prod"];

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "..", "src");
const imp = (rel) => import(pathToFileURL(path.join(src, rel)).href);

const assertSafeTarget = () => {
    if (!SERVER_URI.startsWith("mongodb://")) throw new Error(`Refusing: only plain mongodb:// local URIs are allowed (got ${SERVER_URI.split("://")[0]}://)`);
    const u = new URL(SERVER_URI);
    if (!["127.0.0.1", "localhost"].includes(u.hostname)) throw new Error(`Refusing: host must be 127.0.0.1 or localhost (got ${u.hostname})`);
    if (u.username || u.password) throw new Error("Refusing: credentials in TEST_MONGO_URI are not expected for a local test server");
    if (u.pathname && u.pathname !== "/") throw new Error("Refusing: TEST_MONGO_URI must not name a database - the test creates its own");
    if (!DB_NAME_RULE.test(DB_NAME) || FORBIDDEN_DB_PARTS.some((p) => DB_NAME.includes(p))) throw new Error(`Refusing: unexpected database name ${DB_NAME}`);
};
assertSafeTarget();

process.env.MONGO_URI = `${SERVER_URI.replace(/\/$/, "")}/${DB_NAME}`;
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "customer-special-pricing-regression-test-only";

const mongoose = (await import("mongoose")).default;
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

const COST = 60000;
const LIST = 69000;
const GST = 18;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

let M, ctl, seed;
const J = (x) => JSON.stringify(x);
const sid = (v) => (v === null || v === undefined ? null : String(v));
const call = async (ctrl, user, { body = {}, params = {}, query = {} } = {}) => {
    let status = null, json = null;
    const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; }, send(b) { json = b; return this; } };
    await ctrl({ user, body: JSON.parse(J(body)), params, query, headers: {}, ip: "127.0.0.1" }, res);
    return { status, message: json?.message, data: json?.data };
};
const ok = async (label, promise, expected = 200) => {
    const r = await promise;
    assert.equal(r.status, expected, `${label}: ${r.message}`);
    return r;
};

let snSeq = 0;
const nextSn = () => `SPC${RUN_ID}${String(++snSeq).padStart(3, "0")}`;
const cash = (amount) => ({ amount, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] });
const selfie = { key: "test/selfie.jpg", url: "https://example.invalid/selfie.jpg" };

const buySerial = async ({ cost = COST, list = LIST, buyer = seed.admin1 } = {}) => {
    const serialNumber = nextSn();
    await ok("purchase serial", call(ctl.createPurchase, buyer, { body: {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "special pricing regression test",
        invoiceFile: null, roundOff: false, paidAmount: cost, paymentStatus: "PAID", paymentDetails: [cash(cost)],
        items: [{ productId: sid(seed.phone._id), modelNumber: "TEST-SPC", serialNumber, purchasePrice: cost, sellingPrice: list, gstApplicable: true,
            description: { main: "unit", second: "" }, images: [], notes: "", mdm: false, icloud: false }],
    } }), 201);
    const serial = await M.ProductSerial.findOne({ serialNumber }).lean();
    assert.equal(serial?.status, "AVAILABLE");
    return serial;
};
const buyBatch = async (quantity) => {
    const r = await ok("purchase batch", call(ctl.createPurchase, seed.admin1, { body: {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "special pricing regression test",
        invoiceFile: null, roundOff: false, paidAmount: quantity * 100, paymentStatus: "PAID", paymentDetails: [cash(quantity * 100)],
        items: [{ productId: sid(seed.keyboard._id), quantity, purchasePrice: 100, sellingPrice: 150, purchaseGstPercent: 0 }],
    } }), 201);
    return M.BatchStock.findOne({ purchaseId: r.data.purchase._id }).lean();
};

// What Sale Create sends for a typed actual price (saleLinePricing.js):
// below the list price -> list price + the shortfall as the discount;
// above it -> the typed price, no discount.
const typedPrice = (actual, list = LIST) => ({ sellingPrice: actual > list ? actual : list, discount: round2(Math.max(0, list - actual)) });

let tagSeq = 0;
const sell = async (customer, serial, actual, { extra = {}, list = LIST, user = seed.staff1, expect = 201 } = {}) => {
    const tag = `spc-${RUN_ID}-${++tagSeq}`;
    const r = await call(ctl.createSale, user, { body: {
        customerId: sid(customer._id), saleDate: new Date().toISOString(), notes: tag, handledByUserId: sid(user._id), selfie,
        paymentDetails: [cash(actual)],
        items: [{ productId: sid(seed.phone._id), isSerialized: true, productSerialId: sid(serial._id), serialNumber: serial.serialNumber, ...typedPrice(actual, list), ...extra }],
    } });
    assert.equal(r.status, expect, `sale at ${actual}: ${r.message}`);
    return { r, sale: expect === 201 ? await M.Sale.findOne({ notes: tag }).lean() : null };
};
const counts = async () => ({ sales: await M.Sale.countDocuments({}), available: await M.ProductSerial.countDocuments({ status: "AVAILABLE" }) });
const setSettings = (specialPricing) => call(ctl.updateGstConfig, seed.superAdmin, { body: { specialPricing } });
// Global rule helpers (Super Admin).
const ruleFor = (customer) => M.CustomerPricingRule.findOne({ mobileKey: ctl.normalizeMobileKey(customer.mobile) }).lean();
const addRule = (customer, marginOverride = null) => call(ctl.addRule, seed.superAdmin, { body: { customerId: sid(customer._id), marginOverride } });
const updateRule = async (customer, body) => {
    const rule = await ruleFor(customer);
    return call(ctl.updateRule, seed.superAdmin, { params: { ruleId: sid(rule?._id) }, body });
};
// isActive true = select the customer (creates / re-enables the rule);
// anything else = change the existing rule.
const setCustomer = (customer, { isActive, marginOverride = null }) =>
    isActive === true ? addRule(customer, marginOverride) : updateRule(customer, { isActive, marginOverride });
const editSale = (user, saleId, body) => call(ctl.updateSale, user, { params: { id: sid(saleId) }, body });
const saleById = (id) => M.Sale.findById(id).lean();

// Expected money fields of a serial line (margin-scheme GST on profit).
const expectLine = (line, { reference, discount, special, additional, margin, specialPrice }, label) => {
    const actual = round2(reference - discount);
    const profit = round2(actual - COST);
    assert.equal(line.sellingPrice, reference, `${label}: sellingPrice = list price`);
    assert.equal(line.discount, discount, `${label}: discount = full reduction`);
    assert.equal(line.subtotal, reference, `${label}: subtotal`);
    assert.equal(line.finalAmount, actual, `${label}: finalAmount = actual price`);
    assert.equal(line.profit, profit, `${label}: profit = actual - cost`);
    assert.equal(line.gstAmount, profit > 0 ? round2((profit * GST) / 100) : 0, `${label}: margin GST on profit only`);
    if (special === undefined) {
        assert.equal(line.pricing, undefined, `${label}: no special pricing`);
    } else {
        assert.equal(line.pricing?.source, "CUSTOMER_SPECIAL", `${label}: special pricing`);
        assert.equal(line.pricing.specialDiscount, special, `${label}: special discount`);
        assert.equal(line.pricing.additionalDiscount, additional, `${label}: additional discount`);
        assert.equal(round2(line.pricing.specialDiscount + line.pricing.additionalDiscount), line.discount, `${label}: breakdown reconciles`);
        if (margin !== undefined) assert.equal(line.pricing.marginApplied, margin, `${label}: margin snapshot`);
        if (specialPrice !== undefined) assert.equal(line.pricing.specialPrice, specialPrice, `${label}: special price`);
    }
};

before(async () => {
    await mongoose.connect(SERVER_URI, { dbName: DB_NAME, serverSelectionTimeoutMS: 5000 });
    const conn = mongoose.connection;
    assert.equal(conn.db.databaseName, DB_NAME, "connected database must be the new test database");
    assert.ok(["127.0.0.1", "localhost"].includes(conn.host), `connected host must be local (got ${conn.host})`);
    const { databases } = await conn.db.admin().command({ listDatabases: 1, nameOnly: true });
    assert.ok(!databases.some((d) => d.name === DB_NAME), `${DB_NAME} already exists - refusing to reuse it`);
    const hello = await conn.db.admin().command({ hello: 1 });
    assert.ok(hello.setName, "MongoDB must be a replica set (transactions) - nothing was written");

    for (const f of fs.readdirSync(path.join(src, "models")).filter((f) => f.endsWith(".js"))) await imp(`models/${f}`);
    M = mongoose.models;
    for (const m of Object.values(M)) await m.createCollection().catch((e) => { if (e?.code !== 48) throw e; });
    await M.ProductSerial.createIndexes();
    await M.BatchStock.createIndexes();
    await M.CustomerPricingRule.createIndexes(); // one rule per mobile number

    ctl = {
        createPurchase: (await imp("controllers/purchase/createPurchase.controller.js")).createPurchaseController,
        createSale: (await imp("controllers/sale/createSale.controller.js")).createSaleController,
        updateSale: (await imp("controllers/sale/updateSale.controller.js")).updateSaleController,
        createSaleExchange: (await imp("controllers/sale/createSaleExchange.controller.js")).createSaleExchangeController,
        getSaleExchanges: (await imp("controllers/sale/getSaleExchanges.controller.js")).getSaleExchangesController,
        createSaleReturn: (await imp("controllers/sale/createSaleReturn.controller.js")).createSaleReturnController,
        getSaleById: (await imp("controllers/sale/getSaleById.controller.js")).getSaleByIdController,
        quote: (await imp("controllers/sale/getSpecialPriceQuote.controller.js")).getSpecialPriceQuoteController,
        getGstConfig: (await imp("controllers/gstConfig/getGstConfig.controller.js")).getGstConfigController,
        updateGstConfig: (await imp("controllers/gstConfig/updateGstConfig.controller.js")).updateGstConfigController,
        listRules: (await imp("controllers/customer/customerSpecialPricing.controller.js")).listCustomerSpecialPricingController,
        addRule: (await imp("controllers/customer/customerSpecialPricing.controller.js")).addCustomerSpecialPricingController,
        updateRule: (await imp("controllers/customer/customerSpecialPricing.controller.js")).updateCustomerSpecialPricingController,
        normalizeMobileKey: (await imp("services/sale/customerSpecialPricing.js")).normalizeMobileKey,
        profitLoss: (await imp("controllers/reports/getProfitLoss.controller.js")).getProfitLossController,
        onlySuperAdmin: (await imp("middleware/onlySuperAdmin.js")).default,
    };

    const b1 = new mongoose.Types.ObjectId();
    const b2 = new mongoose.Types.ObjectId();
    const mkUser = async (name, role, branchId) => {
        const doc = await M.User.create({ name, email: `${name.toLowerCase().replace(/\W+/g, "-")}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role, branchId, isActive: true, permissions: {} });
        return { ...doc.toObject(), _id: doc._id, id: String(doc._id), permissions: {} };
    };
    const superAdmin = await mkUser("TEST SPC Super", "SUPER_ADMIN", null);
    const admin1 = await mkUser("TEST SPC Admin 1", "BRANCH_ADMIN", b1);
    const staff1 = await mkUser("TEST SPC Staff 1", "STAFF", b1);
    const staff2 = await mkUser("TEST SPC Staff 2", "STAFF", b2);
    const admin2 = await mkUser("TEST SPC Admin 2", "BRANCH_ADMIN", b2);
    await M.Branch.create({ _id: b1, name: "TEST SPC Branch 1", code: "TSPC1", isActive: true, createdBy: admin1._id });
    await M.Branch.create({ _id: b2, name: "TEST SPC Branch 2", code: "TSPC2", isActive: true, createdBy: admin1._id });
    await M.GstConfig.create({ marginSchemeRate: GST, standardRate: GST });
    const vendor = await M.Vendor.create({ name: "TEST Vendor", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const phone = await M.Product.create({ name: "TEST MacBook SPC", category: "LAPTOP", isSerialized: true, hsnCode: "8471", modelNumber: "TEST-SPC", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const keyboard = await M.Product.create({ name: "TEST Keyboard SPC", category: "ACCESSORY", isSerialized: false, hsnCode: "8471", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const mkCustomer = (name, mobile, extra = {}) => M.Customer.create({ branchId: b1, name, mobile, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN", ...extra });
    seed = {
        b1: sid(b1), b2: sid(b2), superAdmin, admin1, admin2, staff1, staff2, vendor, phone, keyboard,
        special: await mkCustomer("TEST Special A", "9100000001"),
        normal: await mkCustomer("TEST Normal B", "9100000002"),
        override: await mkCustomer("TEST Override C", "9100000003"),
        special2: await mkCustomer("TEST Special D", "9100000004"),
        inactiveCust: await mkCustomer("TEST Inactive E", "9100000005", { isActive: false }),
        noMobile: await mkCustomer("TEST No Mobile F", ""),
        sales: {},
    };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

test("1. settings: Super Admin sets the margin and the customers; enabling needs a margin; bad values refused", async () => {
    const noMargin = await setSettings({ enabled: true });
    assert.equal(noMargin.status, 400);
    assert.match(noMargin.message, /default margin/);
    assert.equal((await setSettings({ enabled: true, defaultMargin: -5 })).status, 400);
    await ok("enable 1000", setSettings({ enabled: true, defaultMargin: 1000 }));
    const cfg = await M.GstConfig.findOne().lean();
    assert.deepEqual([cfg.specialPricing.enabled, cfg.specialPricing.defaultMargin], [true, 1000]);

    await ok("customer A", setCustomer(seed.special, { isActive: true, marginOverride: null }));
    await ok("customer C (1500)", setCustomer(seed.override, { isActive: true, marginOverride: 1500 }));
    await ok("customer D", setCustomer(seed.special2, { isActive: true, marginOverride: "" }));
    assert.equal((await setCustomer(seed.special, { isActive: "yes" })).status, 400);
    assert.equal((await setCustomer(seed.special, { isActive: true, marginOverride: -1 })).status, 400);
    const inactive = await setCustomer(seed.inactiveCust, { isActive: true });
    assert.equal(inactive.status, 400, "a deactivated customer can't be selected");
    const noMobile = await addRule(seed.noMobile);
    assert.equal(noMobile.status, 400, "no mobile number = no global identity");
    assert.match(noMobile.message, /mobile number/);
    // Selecting the same customer again re-uses its one rule.
    await ok("customer A again", setCustomer(seed.special, { isActive: true, marginOverride: null }));
    assert.equal(await M.CustomerPricingRule.countDocuments({ mobileKey: "9100000001" }), 1);

    const list = await ok("list", call(ctl.listRules, seed.superAdmin));
    const byName = Object.fromEntries(list.data.rules.map((r) => [r.customerName, r]));
    assert.deepEqual([byName["TEST Special A"].isActive, byName["TEST Special A"].marginOverride, byName["TEST Special A"].mobileKey], [true, null, "9100000001"]);
    assert.equal(byName["TEST Override C"].marginOverride, 1500);
    assert.deepEqual(byName["TEST Special A"].records.map((c) => c.branch?.name), ["TEST SPC Branch 1"]);
    assert.ok(!byName["TEST Normal B"], "a customer without a rule is not listed");
    const customerDoc = await M.Customer.findById(seed.special._id).lean();
    assert.equal(customerDoc.specialPricing, undefined, "the customer record itself is not changed");
});

test("2. normal customer: normal pricing, no special pricing snapshot", async () => {
    const unit = await buySerial();
    const { sale } = await sell(seed.normal, unit, 61000);
    expectLine(sale.items[0], { reference: LIST, discount: 8000 }, "normal");
    assert.equal(sale.specialPricing, undefined);
    assert.equal(sale.totalSpecialDiscount, 0);
    assert.equal(sale.totalDiscount, 8000);
    seed.sales.normal = sale;
});

test("3. selected customer at the special price: list 69,000, discount 8,000, actual 61,000, profit 1,000", async () => {
    const unit = await buySerial();
    const { sale, r } = await sell(seed.special, unit, 61000);
    expectLine(sale.items[0], { reference: LIST, discount: 8000, special: 8000, additional: 0, margin: 1000, specialPrice: 61000 }, "special");
    assert.equal(sale.items[0].pricing.listPrice, LIST);
    assert.deepEqual([sale.specialPricing.applied, sale.specialPricing.marginApplied], [true, 1000]);
    assert.equal(sale.subtotalAmount, LIST);
    assert.equal(sale.totalDiscount, 8000);
    assert.equal(sale.totalSpecialDiscount, 8000);
    assert.equal(sale.totalAmount, 61000, "payable = actual price");
    assert.equal(sale.totalProfit, 1000);
    assert.equal(sale.totalGstAmount, 180, "GST only on the 1,000 profit");
    assert.equal(r.data.items[0].pricing.marginApplied, undefined, "create response hides the margin from STAFF");
    seed.sales.special = sale;
});

test("4. additional ₹500 and ₹1,000 discounts: profit 500 and 0, all of it in the discount", async () => {
    const u1 = await buySerial();
    const s500 = (await sell(seed.special, u1, 60500)).sale;
    expectLine(s500.items[0], { reference: LIST, discount: 8500, special: 8000, additional: 500 }, "+500");
    assert.deepEqual([s500.totalDiscount, s500.totalSpecialDiscount, s500.totalAmount, s500.totalProfit, s500.totalGstAmount], [8500, 8000, 60500, 500, 90]);
    const u2 = await buySerial();
    const s1000 = (await sell(seed.special, u2, 60000)).sale;
    expectLine(s1000.items[0], { reference: LIST, discount: 9000, special: 8000, additional: 1000 }, "+1000");
    assert.deepEqual([s1000.totalDiscount, s1000.totalAmount, s1000.totalProfit, s1000.totalGstAmount], [9000, 60000, 0, 0]);
    seed.sales.s500 = s500;
});

test("5. below cost (₹1,500 additional discount) is rejected and nothing is written", async () => {
    const unit = await buySerial();
    const before = await counts();
    const { r } = await sell(seed.special, unit, 59500, { expect: 400 });
    assert.match(r.message, /below the purchase price/);
    assert.deepEqual(await counts(), before);
});

test("6. manipulated pricing is rejected; client-sent cost / margin / breakdown is ignored", async () => {
    const unit = await buySerial();
    const before = await counts();
    // Re-based on the special price instead of the list price.
    const rebased = await call(ctl.createSale, seed.staff1, { body: {
        customerId: sid(seed.special._id), saleDate: new Date().toISOString(), notes: "spc-manip", handledByUserId: sid(seed.staff1._id), selfie,
        paymentDetails: [cash(60500)],
        items: [{ productId: sid(seed.phone._id), isSerialized: true, productSerialId: sid(unit._id), serialNumber: unit.serialNumber, sellingPrice: 61000, discount: 500 }],
    } });
    assert.equal(rebased.status, 400);
    assert.match(rebased.message, /doesn't match this unit's list price/);
    assert.deepEqual(await counts(), before);
    // Fake cost, margin and breakdown in the payload: all recomputed.
    const { sale } = await sell(seed.special, unit, 61000, { extra: { purchasePrice: 1, profit: 99999, pricing: { source: "CUSTOMER_SPECIAL", specialDiscount: 0, additionalDiscount: 8000, marginApplied: 7 } } });
    expectLine(sale.items[0], { reference: LIST, discount: 8000, special: 8000, additional: 0, margin: 1000 }, "fake payload");
    assert.equal(sale.items[0].purchasePrice, COST);
});

test("7. batch / non-serial products never get special pricing", async () => {
    const batch = await buyBatch(5);
    const tag = `spc-batch-${RUN_ID}`;
    await ok("batch sale", call(ctl.createSale, seed.staff1, { body: {
        customerId: sid(seed.special._id), saleDate: new Date().toISOString(), notes: tag, handledByUserId: sid(seed.staff1._id), selfie,
        paymentDetails: [cash(354)],
        items: [{ productId: sid(seed.keyboard._id), isSerialized: false, quantity: 2, sellingPrice: 150, discount: 0, batches: [{ batchId: sid(batch.batchId), batchNumber: batch.batchNumber, quantity: 2 }] }],
    } }), 201);
    const sale = await M.Sale.findOne({ notes: tag }).lean();
    assert.equal(sale.items[0].pricing, undefined);
    assert.equal(sale.items[0].sellingPrice, 150, "normal batch price");
    assert.equal(sale.totalSpecialDiscount, 0);
});

test("8. trade-in and replacement units are excluded; special price above the list price is not capped", async () => {
    const tradeIn = await buySerial();
    await M.ProductSerial.updateOne({ _id: tradeIn._id }, { $set: { source: "CUSTOMER_EXCHANGE" } });
    const t = (await sell(seed.special, { ...tradeIn, source: "CUSTOMER_EXCHANGE" }, 61000)).sale;
    assert.equal(t.items[0].pricing, undefined, "trade-in unit: normal pricing");
    const replacement = await buySerial();
    await M.ProductSerial.updateOne({ _id: replacement._id }, { $set: { currentCostBasis: COST } });
    const rp = (await sell(seed.special, replacement, 61000)).sale;
    assert.equal(rp.items[0].pricing, undefined, "replacement unit: normal pricing");
    // cost 68,500 + 1,000 = 69,500 > list 69,000: sold at 69,500, no discount.
    const pricey = await buySerial({ cost: 68500 });
    const p = (await sell(seed.special, pricey, 69500)).sale;
    assert.deepEqual([p.items[0].sellingPrice, p.items[0].discount, p.items[0].finalAmount, p.items[0].profit], [69500, 0, 69500, 1000]);
    assert.deepEqual([p.items[0].pricing.specialPrice, p.items[0].pricing.specialDiscount, p.items[0].pricing.additionalDiscount], [69500, 0, 0]);
});

test("9. premium above the special price follows the existing rules", async () => {
    const between = (await sell(seed.special, await buySerial(), 63000)).sale;
    expectLine(between.items[0], { reference: LIST, discount: 6000, special: 6000, additional: 0 }, "63,000");
    const above = (await sell(seed.special, await buySerial(), 70000)).sale;
    expectLine(above.items[0], { reference: 70000, discount: 0, special: 0, additional: 0 }, "70,000 above list");
});

test("10. customer margin override, then a global margin change affects only new sales", async () => {
    const c = (await sell(seed.override, await buySerial(), 61500)).sale;
    expectLine(c.items[0], { reference: LIST, discount: 7500, special: 7500, additional: 0, margin: 1500, specialPrice: 61500 }, "override 1500");

    await ok("margin 2000", setSettings({ defaultMargin: 2000 }));
    const fresh = (await sell(seed.special, await buySerial(), 62000)).sale;
    expectLine(fresh.items[0], { reference: LIST, discount: 7000, special: 7000, additional: 0, margin: 2000, specialPrice: 62000 }, "new sale at 2000");
    const old = await saleById(seed.sales.special._id);
    expectLine(old.items[0], { reference: LIST, discount: 8000, special: 8000, additional: 0, margin: 1000, specialPrice: 61000 }, "old sale unchanged");
    assert.equal(old.specialPricing.marginApplied, 1000);
    const c2 = (await sell(seed.override, await buySerial(), 61500)).sale;
    assert.equal(c2.items[0].pricing.marginApplied, 1500, "the override still wins");
});

test("11. turning special pricing off: selected customers get normal pricing; on again works", async () => {
    await ok("disable", setSettings({ enabled: false }));
    const off = (await sell(seed.special, await buySerial(), 62000)).sale;
    expectLine(off.items[0], { reference: LIST, discount: 7000 }, "disabled");
    assert.equal(off.specialPricing, undefined);
    await ok("enable", setSettings({ enabled: true }));
    assert.equal((await M.GstConfig.findOne().lean()).specialPricing.defaultMargin, 2000, "margin kept while off");
    await ok("customer off", setCustomer(seed.special2, { isActive: false, marginOverride: null }));
    const d = (await sell(seed.special2, await buySerial(), 62000)).sale;
    assert.equal(d.items[0].pricing, undefined, "deactivated customer rule: normal pricing");
    await ok("customer on", setCustomer(seed.special2, { isActive: true, marginOverride: null }));
});

test("12. Sale Edit: an existing special line keeps its snapshot when its price is corrected", async () => {
    const sale = seed.sales.special; // created at margin 1000; settings now 2000
    await ok("edit price", editSale(seed.admin1, sale._id, { itemCorrections: { serialized: [{ productSerialId: sid(sale.items[0].productSerialId), finalPrice: 61200 }] } }));
    const after = await saleById(sale._id);
    expectLine(after.items[0], { reference: LIST, discount: 7800, special: 7800, additional: 0, margin: 1000, specialPrice: 61000 }, "edited line");
    assert.equal(after.totalSpecialDiscount, 7800);
    assert.equal(after.totalDiscount, 7800);
    assert.equal(after.specialPricing.marginApplied, 1000, "sale snapshot unchanged");
});

test("13. Sale Edit: added and swapped-in units follow the sale's margin snapshot, not today's setting", async () => {
    const sale = seed.sales.special;
    const added = await buySerial();
    await ok("add unit", editSale(seed.admin1, sale._id, { newItems: { serialized: [{ productId: sid(seed.phone._id), serialNumber: added.serialNumber, sellingPrice: LIST, discount: 0, finalPrice: 61000 }] } }));
    let after = await saleById(sale._id);
    const addedLine = after.items.find((it) => it.serialNumber === added.serialNumber);
    expectLine(addedLine, { reference: LIST, discount: 8000, special: 8000, additional: 0, margin: 1000, specialPrice: 61000 }, "added at snapshot 1000");
    // A manipulated added row is refused.
    const bad = await buySerial();
    const badEdit = await editSale(seed.admin1, sale._id, { newItems: { serialized: [{ productId: sid(seed.phone._id), serialNumber: bad.serialNumber, sellingPrice: 61000, discount: 0, finalPrice: 60500 }] } });
    assert.equal(badEdit.status, 400);

    const swapIn = await buySerial();
    await ok("swap", editSale(seed.admin1, sale._id, { itemCorrections: { serialized: [{ productSerialId: sid(addedLine.productSerialId), newSerialNumber: swapIn.serialNumber }] } }));
    after = await saleById(sale._id);
    const swapped = after.items.find((it) => it.serialNumber === swapIn.serialNumber);
    expectLine(swapped, { reference: LIST, discount: 8000, special: 8000, additional: 0, margin: 1000, specialPrice: 61000 }, "swapped-in default special price");
    assert.equal(after.totalSpecialDiscount, 15800);
});

test("14. Sale Edit customer change: existing lines kept; new / swapped lines follow the NEW customer's current rule", async () => {
    // special (A) -> normal (B)
    const s = (await sell(seed.special, await buySerial(), 62000)).sale;
    const addNormal = await buySerial();
    await ok("A -> B + add", editSale(seed.admin1, s._id, { customerId: sid(seed.normal._id), newItems: { serialized: [{ productId: sid(seed.phone._id), serialNumber: addNormal.serialNumber, sellingPrice: LIST, discount: 0, finalPrice: 62000 }] } }));
    let after = await saleById(s._id);
    expectLine(after.items[0], { reference: LIST, discount: 7000, special: 7000, additional: 0, margin: 2000 }, "kept line");
    expectLine(after.items.find((it) => it.serialNumber === addNormal.serialNumber), { reference: LIST, discount: 7000 }, "added for normal customer");
    assert.equal(after.specialPricing, undefined);
    assert.equal(sid(after.customerId), sid(seed.normal._id));

    // normal (B) -> special (D, current default 2000)
    const n = (await sell(seed.normal, await buySerial(), 64000)).sale;
    const addSpecial = await buySerial();
    await ok("B -> D + add", editSale(seed.admin1, n._id, { customerId: sid(seed.special2._id), newItems: { serialized: [{ productId: sid(seed.phone._id), serialNumber: addSpecial.serialNumber, sellingPrice: LIST, discount: 0, finalPrice: 62000 }] } }));
    after = await saleById(n._id);
    expectLine(after.items[0], { reference: LIST, discount: 5000 }, "existing normal line not re-priced");
    expectLine(after.items.find((it) => it.serialNumber === addSpecial.serialNumber), { reference: LIST, discount: 7000, special: 7000, additional: 0, margin: 2000 }, "added for special customer");
    assert.deepEqual([after.specialPricing.applied, after.specialPricing.marginApplied], [true, 2000]);
    const history = await M.SaleEditHistory.find({ saleId: n._id }).lean();
    assert.ok(history.some((h) => h.changes.some((c) => c.field === "specialPricing" && c.newValue === "On")), "change recorded");
});

test("15. Replacement (exchange): the new unit follows the sale snapshot; below cost refused; margin hidden from STAFF", async () => {
    const s = (await sell(seed.special, await buySerial(), 62000)).sale; // margin 2000
    const newUnit = await buySerial();
    const r = await ok("exchange", call(ctl.createSaleExchange, seed.staff1, { params: { id: sid(s._id) }, body: {
        oldProductSerialId: sid(s.items[0].productSerialId), newProductSerialId: sid(newUnit._id), newSellingPrice: LIST, newDiscount: 7000,
    } }), 201);
    assert.equal(r.data.saleExchange.newItem.pricing.marginApplied, undefined, "STAFF response hides the margin");
    const ex = await M.SaleExchange.findOne({ saleId: s._id }).lean();
    assert.deepEqual([ex.newItem.finalAmount, ex.newItem.discount, ex.priceDifference, ex.settlementType], [62000, 7000, 0, "NONE"]);
    assert.deepEqual([ex.newItem.pricing.specialDiscount, ex.newItem.pricing.additionalDiscount, ex.newItem.pricing.marginApplied], [7000, 0, 2000]);
    assert.equal(ex.oldItem.pricing.specialDiscount, 7000, "old side keeps its own breakdown");

    const s2 = (await sell(seed.special, await buySerial(), 62000)).sale;
    const tooLow = await buySerial();
    const below = await call(ctl.createSaleExchange, seed.staff1, { params: { id: sid(s2._id) }, body: {
        oldProductSerialId: sid(s2.items[0].productSerialId), newProductSerialId: sid(tooLow._id), newSellingPrice: LIST, newDiscount: 9500,
        settlementDetails: [{ amount: 2500, method: "CASH" }],
    } });
    assert.equal(below.status, 400);
    assert.match(below.message, /below the purchase price/);
    const list = await ok("list exchanges", call(ctl.getSaleExchanges, seed.staff1, { params: { id: sid(s._id) } }));
    assert.equal(list.data.exchanges[0].newItem.pricing.marginApplied, undefined);
    const listSa = await ok("list exchanges SA", call(ctl.getSaleExchanges, seed.superAdmin, { params: { id: sid(s._id) } }));
    assert.equal(listSa.data.exchanges[0].newItem.pricing.marginApplied, 2000);
});

test("16. Return: a special-priced line refunds its actual price (finalAmount)", async () => {
    const s = seed.sales.s500; // actual 60,500
    const r = await ok("return", call(ctl.createSaleReturn, seed.staff1, { params: { id: sid(s._id) }, body: {
        items: [{ productSerialId: sid(s.items[0].productSerialId) }], reason: "special pricing regression test", refundDetails: [],
    } }), 201);
    const ret = await M.SaleReturn.findById(r.data.saleReturn._id).lean();
    assert.equal(ret.items[0].lineRefundAmount, 60500, "refund value = the actual special price paid");
});

test("17. P&L: discounts = special + additional, and both reconcile with the sales", async () => {
    const r = await ok("P&L", call(ctl.profitLoss, seed.superAdmin, { query: {} }));
    const sales = await M.Sale.find({ isDeleted: { $ne: true } }).lean();
    const totalDiscount = round2(sales.reduce((t, s) => t + (s.totalDiscount || 0), 0));
    const totalSpecial = round2(sales.reduce((t, s) => t + (s.totalSpecialDiscount || 0), 0));
    assert.ok(totalSpecial > 0);
    const m = r.data.metrics;
    assert.equal(m.discounts.value, totalDiscount, "discounts card = Σ totalDiscount");
    assert.equal(m.specialDiscounts.value, totalSpecial, "special part = Σ totalSpecialDiscount");
    assert.equal(round2(m.specialDiscounts.value + m.additionalDiscounts.value), m.discounts.value, "special + additional = total");
    // Discount Analysis (line level) carries the same split.
    const dt = r.data.discountAnalysis.totals;
    assert.equal(dt.specialDiscount, totalSpecial, "Discount Analysis special part");
    assert.equal(round2(dt.specialDiscount + dt.additionalDiscount), dt.discount, "Discount Analysis: special + additional = total");
    for (const s of sales) {
        const lineSpecial = round2(s.items.reduce((t, it) => t + (it.pricing?.specialDiscount || 0), 0));
        assert.equal(s.totalSpecialDiscount || 0, lineSpecial, `${s.saleNumber}: totalSpecialDiscount = Σ line special discount`);
        assert.ok((s.totalSpecialDiscount || 0) <= s.totalDiscount, `${s.saleNumber}: special part within the total`);
    }
});

test("18. permissions: settings and margins are Super Admin only; quote shows only prices; branch isolation", async () => {
    const staffCfg = await ok("staff config", call(ctl.getGstConfig, seed.staff1));
    assert.equal(staffCfg.data.specialPricing, undefined, "STAFF never sees the margin settings");
    const adminCfg = await ok("branch admin config", call(ctl.getGstConfig, seed.admin1));
    assert.equal(adminCfg.data.specialPricing, undefined);
    const saCfg = await ok("SA config", call(ctl.getGstConfig, seed.superAdmin));
    assert.equal(saCfg.data.specialPricing.defaultMargin, 2000);

    let nextCalled = false, denied = null;
    ctl.onlySuperAdmin({ user: { role: "STAFF" } }, { status(c) { denied = c; return this; }, json() { return this; } }, () => { nextCalled = true; });
    assert.deepEqual([denied, nextCalled], [403, false], "settings routes refuse non-Super-Admin");

    const raw = await M.Customer.findById(seed.override._id).lean();
    assert.equal(raw.specialPricing, undefined, "customer records (branch APIs) never carry the rule or its margin");

    const staffSale = await ok("staff sale", call(ctl.getSaleById, seed.staff1, { params: { id: sid(seed.sales.special._id) } }));
    assert.equal(staffSale.data.items[0].pricing.marginApplied, undefined);
    assert.equal(staffSale.data.specialPricing.marginApplied, undefined);
    // Test 12 corrected this line to 61,200: special part 7,800, no extra.
    assert.equal(staffSale.data.items[0].pricing.specialDiscount, 7800, "breakdown still shown");
    const saSale = await ok("SA sale", call(ctl.getSaleById, seed.superAdmin, { params: { id: sid(seed.sales.special._id) } }));
    assert.equal(saSale.data.items[0].pricing.marginApplied, 1000);

    const unit = await buySerial();
    const q = await ok("quote", call(ctl.quote, seed.staff1, { body: { customerId: sid(seed.special._id), serialIds: [sid(unit._id)] } }));
    assert.deepEqual(q.data.items[0], { productSerialId: sid(unit._id), eligible: true, listPrice: LIST, specialPrice: 62000 });
    const qNormal = await ok("quote normal", call(ctl.quote, seed.staff1, { body: { customerId: sid(seed.normal._id), serialIds: [sid(unit._id)] } }));
    assert.deepEqual([qNormal.data.applies, qNormal.data.items.length], [false, 0]);
    const qOther = await ok("quote other branch", call(ctl.quote, seed.staff2, { body: { customerId: sid(seed.special._id), serialIds: [sid(unit._id)] } }));
    assert.equal(qOther.data.items.length, 0, "another branch's units are never quoted");
    const qSale = await ok("quote for a sale", call(ctl.quote, seed.staff1, { body: { saleId: sid(seed.sales.special._id), customerId: sid(seed.special._id), serialIds: [sid(unit._id)] } }));
    assert.equal(qSale.data.items[0].specialPrice, 61000, "an existing sale is quoted at its own snapshot margin");
    const qOtherSale = await call(ctl.quote, seed.staff2, { body: { saleId: sid(seed.sales.special._id), serialIds: [sid(unit._id)] } });
    assert.equal(qOtherSale.status, 403);
});

test("19. GLOBAL: the same customer's record at another branch gets the same rule; nothing is merged", async () => {
    // Customer A and C also visit Branch 2 - their Branch 2 records (same
    // number, different spelling) are separate records, never merged.
    const mk2 = (name, mobile) => M.Customer.create({ branchId: seed.b2, name, mobile, createdBy: seed.admin2._id, createdByRole: "BRANCH_ADMIN" });
    const a2 = await mk2("Special A (Coimbatore)", "919100000001");
    const c2 = await mk2("Override C (Coimbatore)", "09100000003");
    const stranger2 = await mk2("Unrelated G", "9100000099");

    // Rule A uses the default (2000 now); rule C its own 1500 - same as Branch 1.
    const u1 = await buySerial({ buyer: seed.admin2 });
    const atB2 = (await sell(a2, u1, 62000, { user: seed.staff2 })).sale;
    expectLine(atB2.items[0], { reference: LIST, discount: 7000, special: 7000, additional: 0, margin: 2000, specialPrice: 62000 }, "A at Branch 2");
    assert.equal(sid(atB2.branchId), seed.b2);
    assert.equal(sid(atB2.customerId), sid(a2._id), "the sale keeps its own branch record");
    const ruleA = await ruleFor(seed.special);
    assert.equal(sid(atB2.specialPricing.ruleId), sid(ruleA._id), "snapshot points to the one global rule");

    const u2 = await buySerial({ buyer: seed.admin2 });
    const cB2 = (await sell(c2, u2, 61500, { user: seed.staff2 })).sale;
    expectLine(cB2.items[0], { reference: LIST, discount: 7500, special: 7500, additional: 0, margin: 1500, specialPrice: 61500 }, "C override at Branch 2");

    // An unrelated Branch 2 customer gets normal pricing.
    const u3 = await buySerial({ buyer: seed.admin2 });
    const g = (await sell(stranger2, u3, 62000, { user: seed.staff2 })).sale;
    assert.equal(g.items[0].pricing, undefined);

    // Quote at Branch 2 shows the same special price (prices only).
    const u4 = await buySerial({ buyer: seed.admin2 });
    const q = await ok("quote B2", call(ctl.quote, seed.staff2, { body: { customerId: sid(a2._id), serialIds: [sid(u4._id)] } }));
    assert.deepEqual(q.data.items[0], { productSerialId: sid(u4._id), eligible: true, listPrice: LIST, specialPrice: 62000 });

    // Another branch's customer record never unlocks special pricing here.
    const foreign = await call(ctl.createSale, seed.staff2, { body: {
        customerId: sid(seed.special._id), saleDate: new Date().toISOString(), notes: `spc-foreign-${RUN_ID}`, handledByUserId: sid(seed.staff2._id), selfie,
        paymentDetails: [cash(62000)],
        items: [{ productId: sid(seed.phone._id), isSerialized: true, productSerialId: sid(u4._id), serialNumber: u4.serialNumber, ...typedPrice(62000) }],
    } });
    if (foreign.status === 201) {
        const fs2 = await M.Sale.findOne({ notes: `spc-foreign-${RUN_ID}` }).lean();
        assert.equal(fs2.items[0].pricing, undefined, "Branch 1 record used at Branch 2: no special pricing");
        assert.equal(fs2.specialPricing, undefined);
    } else {
        assert.ok(foreign.status >= 400 && foreign.status < 500, `foreign customer: ${foreign.message}`);
    }
    const qForeign = await ok("quote foreign", call(ctl.quote, seed.staff2, { body: { customerId: sid(seed.special._id), serialIds: [] } }));
    assert.equal(qForeign.data.applies, false);

    // Super Admin sees every branch record the rule matches; none were changed or merged.
    const list = await ok("list", call(ctl.listRules, seed.superAdmin));
    const ruleView = list.data.rules.find((r) => r.mobileKey === "9100000001");
    assert.deepEqual(ruleView.records.map((c) => sid(c._id)).sort(), [sid(seed.special._id), sid(a2._id)].sort());
    assert.equal(await M.Customer.countDocuments({ _id: { $in: [seed.special._id, a2._id] }, isDeleted: false }), 2);
    assert.equal(sid((await M.Customer.findById(a2._id).lean()).branchId), seed.b2);

    // Turning the rule off turns it off at every branch; old sales keep their snapshot.
    await ok("A off", setCustomer(seed.special, { isActive: false, marginOverride: null }));
    const u5 = await buySerial({ buyer: seed.admin2 });
    assert.equal((await sell(a2, u5, 62000, { user: seed.staff2 })).sale.items[0].pricing, undefined, "off at Branch 2");
    const u6 = await buySerial();
    assert.equal((await sell(seed.special, u6, 62000)).sale.items[0].pricing, undefined, "off at Branch 1");
    assert.equal((await saleById(atB2._id)).items[0].pricing.specialDiscount, 7000, "history kept");
    await ok("A on", setCustomer(seed.special, { isActive: true, marginOverride: null }));
});
