// ============================================================
// Regression test: Sale Create Exchange (trade-in) settlement, both ways.
//
//   npm run test:sale-exchange-settlement
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Real controllers against a disposable database. Branch 1 buys showroom
// iPhones (cost 50,000), then sells them with a customer trade-in:
//   A  sale 60,000 / trade-in 70,000 -> SHOWROOM_PAYS 10,000 (refund, cash OUT)
//   B  sale 70,000 / trade-in 60,000 -> CUSTOMER_PAYS 10,000
//   C  sale 60,000 / trade-in 60,000 -> SETTLED, PAID
// Plus: refund validation + rollback, Money Analytics cash-out (no double
// counting with a post-sale trade-in refund), Replacement unchanged, and
// branch isolation.
//
// Runs against a NEW, EMPTY local database:  shopping-app-test-exs-<14 digits>
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the database name is exactly shopping-app-test-exs-<14 digits>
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
const DB_NAME = `shopping-app-test-exs-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-exs-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "sale-exchange-settlement-regression-test-only";

const mongoose = (await import("mongoose")).default;
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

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
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const day = 24 * 60 * 60 * 1000;
const moneyRefunds = async (branchId) => {
    const r = await ok("money analytics", call(ctl.money, seed.admin1, { query: { branchId, startDate: ymd(new Date(Date.now() - day)), endDate: ymd(new Date(Date.now() + day)) } }));
    return { refunds: r.data.money.refunds, exchangeSettlementRefunds: r.data.money.exchangeSettlementRefunds };
};

let snSeq = 0;
const nextSn = (tag) => `${tag}${RUN_ID}${String(++snSeq).padStart(3, "0")}`;

// Showroom unit: bought at `cost`, listed at `price`.
const buySerial = async (user, cost, price) => {
    const serialNumber = nextSn("SHOW");
    await ok("purchase", call(ctl.createPurchase, user, { body: {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "exchange settlement regression test",
        invoiceFile: null, roundOff: false, paidAmount: cost, paymentStatus: "PAID",
        paymentDetails: [{ amount: cost, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] }],
        items: [{ productId: sid(seed.phone._id), modelNumber: "TEST-EXS", serialNumber, purchasePrice: cost, sellingPrice: price, gstApplicable: false,
            description: { main: "showroom unit", second: "" }, images: [], notes: "", mdm: false, icloud: false }],
    } }), 201);
    const serial = await M.ProductSerial.findOne({ serialNumber }).lean();
    assert.ok(serial && serial.status === "AVAILABLE", "showroom serial available");
    return serial;
};

const tradeInItem = (value, serialNumber = nextSn("CUST")) => ({
    productId: sid(seed.phone._id), productName: "Customer iPhone", isSerialized: true, serialNumber,
    purchasePrice: value, sellingPrice: value + 5000, gstApplicable: false,
    description: { main: "customer unit, good condition", second: "" }, images: [], notes: "", mdm: false, icloud: false,
});
const cash = (amount) => ({ amount, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] });
const refund = (amount, method = "CASH") => ({ amount, date: new Date().toISOString(), method, notes: "exchange difference", attachments: [] });

const sell = (user, serial, price, { tradeInItems, paymentDetails = [], tradeInRefundDetails, extra = {} } = {}) =>
    call(ctl.createSale, user, { body: {
        customerId: sid(seed.customer._id), saleDate: new Date().toISOString(), notes: "regression test",
        handledByUserId: sid(user._id), selfie: { key: "test/selfie.jpg", url: "https://example.invalid/selfie.jpg" },
        paymentDetails,
        items: [{ productId: sid(seed.phone._id), isSerialized: true, productSerialId: sid(serial._id), serialNumber: serial.serialNumber, sellingPrice: price, discount: 0 }],
        ...(tradeInItems ? { tradeInEnabled: true, tradeInItems } : {}),
        ...(tradeInRefundDetails ? { tradeInRefundDetails } : {}),
        ...extra,
    } });

const counts = async () => ({
    sales: await M.Sale.countDocuments({}),
    purchases: await M.Purchase.countDocuments({}),
    serials: await M.ProductSerial.countDocuments({}),
});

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

    ctl = {
        createPurchase: (await imp("controllers/purchase/createPurchase.controller.js")).createPurchaseController,
        createSale: (await imp("controllers/sale/createSale.controller.js")).createSaleController,
        createSaleTradeIn: (await imp("controllers/sale/createSaleTradeIn.controller.js")).createSaleTradeInController,
        money: (await imp("controllers/analytics/getMoneyAnalytics.controller.js")).getMoneyAnalyticsController,
    };

    const b1 = new mongoose.Types.ObjectId();
    const b2 = new mongoose.Types.ObjectId();
    const mkUser = async (name, branchId) => {
        const doc = await M.User.create({ name, email: `${name.toLowerCase().replace(/\W+/g, "-")}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role: "BRANCH_ADMIN", branchId, isActive: true, permissions: {} });
        return { ...doc.toObject(), _id: doc._id, id: String(doc._id), permissions: {} };
    };
    const admin1 = await mkUser("TEST EXS Admin 1", b1);
    const admin2 = await mkUser("TEST EXS Admin 2", b2);
    await M.Branch.create({ _id: b1, name: "TEST EXS Branch 1", code: "TEXS1", isActive: true, createdBy: admin1._id });
    await M.Branch.create({ _id: b2, name: "TEST EXS Branch 2", code: "TEXS2", isActive: true, createdBy: admin1._id });
    const vendor = await M.Vendor.create({ name: "TEST Vendor", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const phone = await M.Product.create({ name: "TEST iPhone", category: "MOBILE", isSerialized: true, hsnCode: "8517", modelNumber: "TEST-EXS", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const customer = await M.Customer.create({ branchId: b1, name: "TEST Customer", mobile: "9000000003", createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    seed = { b1: sid(b1), b2: sid(b2), admin1, admin2, vendor, phone, customer, sales: {} };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

test("1. customer trade-in worth more (A): allowed, Showroom Pays Customer 10,000, stock + cost + P&L correct", async () => {
    const before = await moneyRefunds(seed.b1);
    const unit = await buySerial(seed.admin1, 50000, 60000);
    const custItem = tradeInItem(70000);
    const r = await sell(seed.admin1, unit, 60000, { tradeInItems: [custItem], tradeInRefundDetails: [refund(6000, "CASH"), refund(4000, "UPI")] });
    assert.equal(r.status, 201, r.message);
    const sale = await M.Sale.findOne({ "items.productSerialId": unit._id }).lean();
    seed.sales.A = sale;
    assert.equal(sale.tradeInSettlementDirection, "SHOWROOM_PAYS");
    assert.equal(sale.tradeInRefundAmount, 10000);
    assert.equal(sale.tradeInRefundDetails.length, 2);
    assert.equal(sale.tradeInRefundDetails.reduce((t, x) => t + x.amount, 0), 10000);
    assert.equal(sid(sale.tradeInRefundDetails[0].handledBy.userId), sid(seed.admin1._id), "handler from the token, not the body");
    assert.equal(sale.tradeInTotalValue, 70000);
    assert.equal(sale.netPayableAmount, 0);
    // Revenue not reduced by the trade-in; profit only on the showroom unit.
    assert.equal(sale.totalAmount, 60000);
    assert.equal(sale.totalProfit, 10000);
    // Stock: showroom unit out, customer unit in at its trade-in value.
    assert.equal((await M.ProductSerial.findById(unit._id).lean()).status, "SOLD");
    const inUnit = await M.ProductSerial.findOne({ serialNumber: custItem.serialNumber }).lean();
    assert.equal(inUnit.status, "AVAILABLE");
    assert.equal(inUnit.purchasePrice, 70000, "trade-in cost basis = its trade-in value");
    assert.equal(sid(inUnit.currentBranchId), seed.b1);
    const tp = await M.Purchase.findById(sale.tradeInPurchaseId).lean();
    assert.equal(tp.source, "CUSTOMER_EXCHANGE");
    // Cash OUT in Money Analytics.
    const afterM = await moneyRefunds(seed.b1);
    assert.equal(afterM.refunds - before.refunds, 10000);
    assert.equal(afterM.exchangeSettlementRefunds - before.exchangeSettlementRefunds, 10000);
});

test("2. showroom product worth more (B): Customer Pays Showroom 10,000, no refund", async () => {
    const unit = await buySerial(seed.admin1, 50000, 70000);
    const r = await sell(seed.admin1, unit, 70000, { tradeInItems: [tradeInItem(60000)], paymentDetails: [cash(10000)] });
    assert.equal(r.status, 201, r.message);
    const sale = await M.Sale.findOne({ "items.productSerialId": unit._id }).lean();
    seed.sales.B = sale;
    assert.equal(sale.tradeInSettlementDirection, "CUSTOMER_PAYS");
    assert.equal(sale.netPayableAmount, 10000);
    assert.equal(sale.tradeInRefundAmount, 0);
    assert.equal(sale.tradeInRefundDetails.length, 0);
    assert.equal(sale.totalAmount, 70000);
    assert.equal(sale.totalProfit, 20000);
});

test("3. equal values (C): Exchange Settled, no payment or refund, PAID", async () => {
    const unit = await buySerial(seed.admin1, 50000, 60000);
    const r = await sell(seed.admin1, unit, 60000, { tradeInItems: [tradeInItem(60000)] });
    assert.equal(r.status, 201, r.message);
    const sale = await M.Sale.findOne({ "items.productSerialId": unit._id }).lean();
    seed.sales.C = sale;
    assert.equal(sale.tradeInSettlementDirection, "SETTLED");
    assert.equal(sale.netPayableAmount, 0);
    assert.equal(sale.tradeInRefundAmount, 0);
    assert.equal(sale.paymentStatus, "PAID", "was UNPAID before the fix");
    assert.equal(sale.pendingAmount, 0);
});

test("4. payment status and pending amount for every direction", async () => {
    assert.deepEqual([seed.sales.A.paymentStatus, seed.sales.A.paidAmount, seed.sales.A.pendingAmount], ["PAID", 0, 0]);
    assert.deepEqual([seed.sales.B.paymentStatus, seed.sales.B.paidAmount, seed.sales.B.pendingAmount], ["PAID", 10000, 0]);
    const unit = await buySerial(seed.admin1, 50000, 70000);
    const r = await sell(seed.admin1, unit, 70000, { tradeInItems: [tradeInItem(60000)], paymentDetails: [cash(4000)] });
    assert.equal(r.status, 201, r.message);
    const partial = await M.Sale.findOne({ "items.productSerialId": unit._id }).lean();
    assert.deepEqual([partial.paymentStatus, partial.paidAmount, partial.pendingAmount], ["PARTIAL", 4000, 6000]);
    // Customer cannot pay more than the difference.
    const unit2 = await buySerial(seed.admin1, 50000, 70000);
    const over = await sell(seed.admin1, unit2, 70000, { tradeInItems: [tradeInItem(60000)], paymentDetails: [cash(10001)] });
    assert.equal(over.status, 400);
    assert.match(over.message, /exceeds payable amount/);
});

test("5. refund settlement validation - every refused request writes nothing", async () => {
    const unit = await buySerial(seed.admin1, 50000, 60000);
    const cases = [
        [{ tradeInItems: [tradeInItem(70000)] }, /Refund details are required/],
        [{ tradeInItems: [tradeInItem(70000)], tradeInRefundDetails: [refund(9000)] }, /must exactly match the amount the showroom pays the customer \(10000\)/],
        [{ tradeInItems: [tradeInItem(70000)], tradeInRefundDetails: [refund(10000), refund(0)] }, /greater than 0/],
        [{ tradeInItems: [tradeInItem(70000)], tradeInRefundDetails: [refund(10000)], paymentDetails: [cash(100)] }, /No customer payment is needed/],
        [{ tradeInItems: [tradeInItem(60000)], tradeInRefundDetails: [refund(1)] }, /No refund is needed/],
        [{ tradeInItems: [tradeInItem(50000)], tradeInRefundDetails: [refund(1)] }, /No refund is needed/],
        [{ tradeInItems: [tradeInItem(60000)], paymentDetails: [cash(1)] }, /settled with no balance/],
        [{ tradeInRefundDetails: [refund(1)] }, /No refund is needed/],
    ];
    for (const [opts, re] of cases) {
        const before = await counts();
        const r = await sell(seed.admin1, unit, 60000, opts);
        assert.equal(r.status, 400, `expected refusal for ${J(opts).slice(0, 120)}`);
        assert.match(r.message, re);
        assert.deepEqual(await counts(), before, "no sale / purchase / serial written");
    }
    assert.equal((await M.ProductSerial.findById(unit._id).lean()).status, "AVAILABLE", "showroom unit untouched");
});

test("6. no duplicate refund counting: sale-time and post-sale refunds each counted once", async () => {
    const before = await moneyRefunds(seed.b1);
    // A fully paid plain sale, then a post-sale trade-in of 5,000 -> 5,000 refund on SaleTradeIn.
    const unit = await buySerial(seed.admin1, 50000, 60000);
    const r = await sell(seed.admin1, unit, 60000, { paymentDetails: [cash(60000)] });
    assert.equal(r.status, 201, r.message);
    const sale = await M.Sale.findOne({ "items.productSerialId": unit._id }).lean();
    assert.equal(sale.tradeInSettlementDirection, null, "plain sale has no settlement");
    const t = await call(ctl.createSaleTradeIn, seed.admin1, { params: { id: sid(sale._id) }, body: { items: [tradeInItem(5000)], settlementDetails: [refund(5000)] } });
    assert.equal(t.status, 201, t.message);
    const afterM = await moneyRefunds(seed.b1);
    assert.equal(afterM.refunds - before.refunds, 5000, "post-sale refund counted once");
    assert.equal(afterM.exchangeSettlementRefunds - before.exchangeSettlementRefunds, 0, "not counted as a sale-time exchange refund");
    // Post-sale trade-in validation messages unchanged by the shared helper.
    const unit2 = await buySerial(seed.admin1, 50000, 60000);
    const r2 = await sell(seed.admin1, unit2, 60000, { paymentDetails: [cash(60000)] });
    const sale2 = await M.Sale.findOne({ "items.productSerialId": unit2._id }).lean();
    assert.equal(r2.status, 201, r2.message);
    const bad = await call(ctl.createSaleTradeIn, seed.admin1, { params: { id: sid(sale2._id) }, body: { items: [tradeInItem(5000)], settlementDetails: [refund(4000)] } });
    assert.equal(bad.status, 400);
    assert.equal(bad.message, "Refund total (4000) must exactly match the overage amount (5000)");
    // P&L movements: the sale-time refund appears once, as OUT.
    const { movementsFromSaleExchangeRefund } = await imp("services/reports/saleMovements.js");
    const mv = movementsFromSaleExchangeRefund(seed.sales.A.tradeInRefundDetails);
    assert.equal(mv.length, 2);
    assert.ok(mv.every((m) => m.direction === "OUT" && m.source === "SALE_EXCHANGE_REFUND"));
    assert.equal(mv.reduce((n, m) => n + m.amount, 0), 10000);
});

test("7. Replacement unchanged: credit above the sale amount still refused, no settlement fields", async () => {
    // Sell one of our units, then take it back as a Replacement on a new sale.
    const ours = await buySerial(seed.admin1, 30000, 35000);
    const s0 = await sell(seed.admin1, ours, 35000, { paymentDetails: [cash(35000)] });
    assert.equal(s0.status, 201, s0.message);
    const repl = (value) => ({ exchangeKind: "SHOWROOM_UNIT", productId: sid(seed.phone._id), productName: "TEST iPhone", isSerialized: true, serialNumber: ours.serialNumber, purchasePrice: value, sellingPrice: value + 3000, notes: "replacement test" });
    const newUnit = await buySerial(seed.admin1, 50000, 60000);
    const before = await counts();
    const tooMuch = await sell(seed.admin1, newUnit, 60000, { tradeInItems: [repl(70000)] });
    assert.equal(tooMuch.status, 400);
    assert.equal(tooMuch.message, "Exchange value cannot be greater than the sale amount");
    const withRefund = await sell(seed.admin1, newUnit, 60000, { tradeInItems: [repl(20000)], tradeInRefundDetails: [refund(1)] });
    assert.equal(withRefund.status, 400, "a Replacement never takes an exchange refund");
    assert.deepEqual(await counts(), before);
    const good = await sell(seed.admin1, newUnit, 60000, { tradeInItems: [repl(20000)], paymentDetails: [cash(40000)] });
    assert.equal(good.status, 201, good.message);
    const sale = await M.Sale.findOne({ "items.productSerialId": newUnit._id }).lean();
    assert.equal(sale.tradeInSettlementDirection, null);
    assert.equal(sale.tradeInRefundAmount, 0);
    assert.equal(sale.netPayableAmount, 40000);
    assert.equal(sale.paymentStatus, "PAID");
    assert.equal(sale.tradeInItems[0].exchangeKind, "SHOWROOM_UNIT");
    assert.equal((await M.ProductSerial.findById(ours._id).lean()).status, "AVAILABLE", "our unit back in stock");
    assert.equal(await M.SaleShowroomExchange.countDocuments({ newSaleId: sale._id }), 1);
});

test("8. branch isolation: branch from the token, stock and refunds stay at Branch 1", async () => {
    const before2 = await moneyRefunds(seed.b2);
    const unit = await buySerial(seed.admin1, 50000, 60000);
    const custItem = tradeInItem(65000);
    // A Branch 2 id in the body is ignored.
    const r = await sell(seed.admin1, unit, 60000, { tradeInItems: [custItem], tradeInRefundDetails: [refund(5000)], extra: { branchId: seed.b2 } });
    assert.equal(r.status, 201, r.message);
    const sale = await M.Sale.findOne({ "items.productSerialId": unit._id }).lean();
    assert.equal(sid(sale.branchId), seed.b1);
    const inUnit = await M.ProductSerial.findOne({ serialNumber: custItem.serialNumber }).lean();
    assert.equal(sid(inUnit.currentBranchId), seed.b1);
    assert.equal(sid((await M.Purchase.findById(sale.tradeInPurchaseId).lean()).branchId), seed.b1);
    const after2 = await moneyRefunds(seed.b2);
    assert.deepEqual(after2, before2, "Branch 2 refunds unchanged");
    // Branch 2 cannot sell Branch 1's unit, nor add a trade-in to Branch 1's sale.
    const other = await buySerial(seed.admin1, 50000, 60000);
    const cross = await sell(seed.admin2, other, 60000, { tradeInItems: [tradeInItem(70000)], tradeInRefundDetails: [refund(10000)] });
    assert.equal(cross.status, 400);
    assert.match(cross.message, /not available at this branch/);
    const crossTradeIn = await call(ctl.createSaleTradeIn, seed.admin2, { params: { id: sid(sale._id) }, body: { items: [tradeInItem(1000)] } });
    assert.equal(crossTradeIn.status, 403);
});
