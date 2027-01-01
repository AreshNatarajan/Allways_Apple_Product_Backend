// ============================================================
// Regression test: same-bill Replacement chain (SaleExchange).
//
//   npm run test:sale-replacement-chain
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Real controllers against a disposable database. Covers:
//   A -> B -> C -> D on one bill (links, stock, settlements, sale untouched)
//   A -> B -> A -> C (a unit given back is replaceable again)
//   stale / already-replaced units refused, concurrent double requests,
//   branch rules, return after a chain, special pricing along a chain,
//   legacy records (no link fields), ambiguous / corrupt history refused,
//   the one-replacement-per-previous-replacement unique index,
//   and P&L for A->B->C and A->B->A->C (net adjustment, cost, no duplicates),
//   and new-bill Replacement (SaleShowroomExchange) of a unit given by a
//   same-bill replacement chain (current line, history, refusals).
//
// Runs against a NEW, EMPTY local database:  shopping-app-test-rch-<14 digits>
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the database name is exactly shopping-app-test-rch-<14 digits>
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
const DB_NAME = `shopping-app-test-rch-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-rch-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "sale-replacement-chain-regression-test-only";

const mongoose = (await import("mongoose")).default;
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

const GST = 18;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
let M, ctl, seed, PREVIOUS_EXCHANGE_INDEX_NAME;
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
const nextSn = (tag = "RCH") => `${tag}${RUN_ID}${String(++snSeq).padStart(3, "0")}`;
const cash = (amount) => ({ amount, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] });
const settle = (amount) => (amount === 0 ? [] : [{ amount: Math.abs(amount), date: new Date().toISOString(), method: "CASH", notes: "replacement difference", attachments: [] }]);
const selfie = { key: "test/selfie.jpg", url: "https://example.invalid/selfie.jpg" };

const buySerial = async (cost, list, { buyer = seed.admin1, gst = false } = {}) => {
    const serialNumber = nextSn();
    await ok("purchase serial", call(ctl.createPurchase, buyer, { body: {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "replacement chain regression test",
        invoiceFile: null, roundOff: false, paidAmount: cost, paymentStatus: "PAID", paymentDetails: [cash(cost)],
        items: [{ productId: sid(seed.laptop._id), modelNumber: "TEST-RCH", serialNumber, purchasePrice: cost, sellingPrice: list, gstApplicable: gst,
            description: { main: "unit", second: "" }, images: [], notes: "", mdm: false, icloud: false }],
    } }), 201);
    const serial = await M.ProductSerial.findOne({ serialNumber }).lean();
    assert.equal(serial?.status, "AVAILABLE");
    return serial;
};

let tagSeq = 0;
const sell = async (serial, price, { discount = 0, customer = seed.customer, user = seed.admin1 } = {}) => {
    const tag = `rch-${RUN_ID}-${++tagSeq}`;
    await ok("sale", call(ctl.createSale, user, { body: {
        customerId: sid(customer._id), saleDate: new Date().toISOString(), notes: tag, handledByUserId: sid(user._id), selfie,
        paymentDetails: [cash(round2(price - discount))],
        items: [{ productId: sid(seed.laptop._id), isSerialized: true, productSerialId: sid(serial._id), serialNumber: serial.serialNumber, sellingPrice: price, discount }],
    } }), 201);
    return M.Sale.findOne({ notes: tag }).lean();
};

// One replacement through the real controller. `diff` = new - old final.
const replace = (sale, oldSerial, newSerial, price, { discount = 0, diff = 0, user = seed.admin1 } = {}) =>
    call(ctl.createSaleExchange, user, { params: { id: sid(sale._id) }, body: {
        oldProductSerialId: sid(oldSerial._id), newProductSerialId: sid(newSerial._id), newSellingPrice: price, newDiscount: discount,
        ...(diff !== 0 ? { settlementDetails: settle(diff) } : {}),
    } });
const replaceOk = async (label, ...args) => {
    const r = await ok(label, replace(...args), 201);
    return M.SaleExchange.findById(r.data.saleExchange._id).lean();
};

const serialOf = (s) => M.ProductSerial.findById(s._id).lean();
const currentUnits = async (sale) => (await ok("list replacements", call(ctl.getSaleExchanges, seed.admin1, { params: { id: sid(sale._id) } }))).data.currentUnits;
// The Sale fields a replacement must never change.
const saleSnapshot = async (id) => {
    const s = await M.Sale.findById(id).lean();
    const { processStatus, updatedAt, __v, reviewedAt, reviewedBy, ...rest } = s; // eslint-disable-line no-unused-vars
    return J(rest);
};
const exchangeRowsFor = async (saleId) => (await ctl.adjustmentRows({})).filter((r) => sid(r.saleId) === sid(saleId));
const pl = async () => (await ok("P&L", call(ctl.profitLoss, seed.superAdmin, { query: {} }))).data.performanceReconciliation;
const delta = (a, b) => Object.fromEntries(Object.keys(a).filter((k) => typeof a[k] === "number").map((k) => [k, round2(b[k] - a[k])]));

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
    // autoIndex is off in this test on purpose: the indexes the feature
    // relies on are built explicitly, the same way a deployment must have them.
    await M.ProductSerial.createIndexes();
    await M.StockMovement.createIndexes();
    await M.SaleExchange.createIndexes();
    PREVIOUS_EXCHANGE_INDEX_NAME = (await imp("models/SaleExchange.modal.js")).PREVIOUS_EXCHANGE_INDEX_NAME;

    ctl = {
        createPurchase: (await imp("controllers/purchase/createPurchase.controller.js")).createPurchaseController,
        createSale: (await imp("controllers/sale/createSale.controller.js")).createSaleController,
        createSaleExchange: (await imp("controllers/sale/createSaleExchange.controller.js")).createSaleExchangeController,
        getSaleExchanges: (await imp("controllers/sale/getSaleExchanges.controller.js")).getSaleExchangesController,
        createSaleReturn: (await imp("controllers/sale/createSaleReturn.controller.js")).createSaleReturnController,
        updateGstConfig: (await imp("controllers/gstConfig/updateGstConfig.controller.js")).updateGstConfigController,
        setCustomerSpecial: (await imp("controllers/customer/customerSpecialPricing.controller.js")).setCustomerSpecialPricingController,
        profitLoss: (await imp("controllers/reports/getProfitLoss.controller.js")).getProfitLossController,
        adjustmentRows: (await imp("services/reports/plReturnAdjustments.js")).getReturnExchangeAdjustmentRows,
        lookupShowroom: (await imp("controllers/sale/lookupShowroomExchangeUnit.controller.js")).lookupShowroomExchangeUnitController,
    };

    const b1 = new mongoose.Types.ObjectId();
    const b2 = new mongoose.Types.ObjectId();
    const mkUser = async (name, role, branchId) => {
        const doc = await M.User.create({ name, email: `${name.toLowerCase().replace(/\W+/g, "-")}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role, branchId, isActive: true, permissions: {} });
        return { ...doc.toObject(), _id: doc._id, id: String(doc._id), permissions: {} };
    };
    const superAdmin = await mkUser("TEST RCH Super", "SUPER_ADMIN", null);
    const admin1 = await mkUser("TEST RCH Admin 1", "BRANCH_ADMIN", b1);
    const admin2 = await mkUser("TEST RCH Admin 2", "BRANCH_ADMIN", b2);
    await M.Branch.create({ _id: b1, name: "TEST RCH Branch 1", code: "TRCH1", isActive: true, createdBy: admin1._id });
    await M.Branch.create({ _id: b2, name: "TEST RCH Branch 2", code: "TRCH2", isActive: true, createdBy: admin1._id });
    await M.GstConfig.create({ marginSchemeRate: GST, standardRate: GST });
    const vendor = await M.Vendor.create({ name: "TEST Vendor", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const laptop = await M.Product.create({ name: "TEST MacBook RCH", category: "LAPTOP", isSerialized: true, hsnCode: "8471", modelNumber: "TEST-RCH", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const customer = await M.Customer.create({ branchId: b1, name: "TEST RCH Customer", mobile: "9200000001", createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const special = await M.Customer.create({ branchId: b1, name: "TEST RCH Special", mobile: "9200000002", createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    seed = { b1: sid(b1), b2: sid(b2), superAdmin, admin1, admin2, vendor, laptop, customer, special };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

test("0. index readiness: the partial unique index exists and the app does not switch autoIndex off", async () => {
    const idx = (await M.SaleExchange.collection.indexes()).find((i) => i.name === PREVIOUS_EXCHANGE_INDEX_NAME);
    assert.ok(idx, `${PREVIOUS_EXCHANGE_INDEX_NAME} built`);
    assert.equal(idx.unique, true);
    assert.deepEqual(idx.key, { previousExchangeId: 1 });
    assert.deepEqual(idx.partialFilterExpression, { previousExchangeId: { $type: "objectId" } });
    const srcFiles = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith(".js")) srcFiles.push(p); } };
    walk(src);
    const offenders = srcFiles.filter((f) => /autoIndex\s*[:,]\s*false|set\(\s*["']autoIndex["']\s*,\s*false/.test(fs.readFileSync(f, "utf8")));
    assert.deepEqual(offenders, [], "no source file disables Mongoose autoIndex (default: indexes are built at app start)");
});

test("1. A -> B -> C -> D: every step allowed, links + stock + settlements right, the sale itself untouched", async () => {
    const A = await buySerial(50000, 60000);
    const B = await buySerial(52000, 63000);
    const C = await buySerial(48000, 58000);
    const D = await buySerial(55000, 66000);
    const plBefore = await pl();
    const sale = await sell(A, 60000);
    const saleBefore = await saleSnapshot(sale._id);
    const movesBefore = await M.StockMovement.countDocuments({ referenceType: "SaleExchange" });

    const x1 = await replaceOk("A->B", sale, A, B, 63000, { diff: 3000 });
    const x2 = await replaceOk("B->C", sale, B, C, 58000, { diff: -5000 });
    const x3 = await replaceOk("C->D", sale, C, D, 66000, { diff: 8000 });

    assert.deepEqual([x1.previousExchangeId, sid(x2.previousExchangeId), sid(x3.previousExchangeId)], [null, sid(x1._id), sid(x2._id)], "each step links the record it continued");
    for (const x of [x1, x2, x3]) assert.equal(sid(x.originalProductSerialId), sid(A._id), "every step knows the chain started from A");
    assert.deepEqual([x1.settlementType, x2.settlementType, x3.settlementType], ["CUSTOMER_PAYS", "COMPANY_REFUNDS", "CUSTOMER_PAYS"]);
    assert.deepEqual([x1.priceDifference, x2.priceDifference, x3.priceDifference], [3000, -5000, 8000]);
    // The old side of each step is the unit as the customer held it.
    assert.deepEqual([x2.oldItem.finalAmount, x2.oldItem.purchasePrice, sid(x2.oldItem.productSerialId)], [63000, 52000, sid(B._id)]);
    assert.deepEqual([x3.oldItem.finalAmount, x3.oldItem.purchasePrice, sid(x3.oldItem.productSerialId)], [58000, 48000, sid(C._id)]);

    for (const s of [A, B, C]) {
        const now = await serialOf(s);
        assert.deepEqual([now.status, now.saleId], ["AVAILABLE", null], `${s.serialNumber} back in stock`);
    }
    const d = await serialOf(D);
    assert.deepEqual([d.status, sid(d.saleId)], ["SOLD", sid(sale._id)]);
    assert.equal(await M.StockMovement.countDocuments({ referenceType: "SaleExchange" }) - movesBefore, 6, "one RETURN + one SALE movement per step");

    assert.equal(await saleSnapshot(sale._id), saleBefore, "sale items, totals, payments, costs unchanged");
    const units = await currentUnits(sale);
    assert.deepEqual(units.map((u) => [u.productSerialId, u.exchangeId, u.source]), [[sid(D._id), sid(x3._id), "REPLACEMENT"]], "only D is held now");

    // P&L: three EXCHANGE rows, net = D - A, cost = D - A, nothing else added.
    const rows = await exchangeRowsFor(sale._id);
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => r.type === "EXCHANGE" && !r.unverified));
    assert.equal(round2(rows.reduce((t, r) => t + r.salesAdjustment, 0)), 6000, "net sales adjustment = 66,000 - 60,000");
    assert.equal(round2(rows.reduce((t, r) => t + r.costAdjustment, 0)), 5000, "net cost adjustment = 55,000 - 50,000");
    assert.equal(round2(rows.reduce((t, r) => t + r.profitAdjustment, 0)), 1000);
    assert.equal(round2(rows.reduce((t, r) => t + r.exchangeCollected, 0)), 11000, "collected 3,000 + 8,000");
    assert.equal(round2(rows.reduce((t, r) => t + r.refunds, 0)), 5000, "refunded 5,000");
    const dl = delta(plBefore, await pl());
    console.log("P&L delta A->B->C->D:", J(dl));
    assert.equal(dl.saleAmount, 60000, "the original sale counted once - no revenue from the replacements themselves");
    assert.equal(dl.exchangeAdjustment, 6000);
    assert.equal(dl.profitBeforeTax, 11000, "= D price - D cost (66,000 - 55,000)");
    seed.chain = { sale, A, B, C, D, x1, x2, x3 };
});

test("2. stale units are refused: a replaced-out unit (B, C) or the original line (A) can't be replaced again", async () => {
    const { sale, A, B, C } = seed.chain;
    const spare = await buySerial(50000, 60000);
    const before = await M.SaleExchange.countDocuments({});
    for (const [label, unit] of [["A", A], ["B", B], ["C", C]]) {
        const r = await replace(sale, unit, spare, 60000);
        assert.equal(r.status, 400, `${label}: ${r.message}`);
        assert.match(r.message, /already been returned or replaced/);
    }
    const foreign = await buySerial(50000, 60000);
    const r = await replace(sale, foreign, spare, 60000);
    assert.equal(r.status, 400);
    assert.match(r.message, /does not belong to this sale/);
    assert.equal(await M.SaleExchange.countDocuments({}), before, "nothing written");
    assert.equal((await serialOf(spare)).status, "AVAILABLE");
});

test("3. concurrent double requests: exactly one replacement wins (sale line, then mid-chain)", async () => {
    const E = await buySerial(50000, 60000);
    const sale = await sell(E, 60000);
    const [F, G] = [await buySerial(50000, 60000), await buySerial(50000, 60000)];
    const first = await Promise.all([replace(sale, E, F, 60000), replace(sale, E, G, 60000)]);
    assert.equal(first.filter((r) => r.status === 201).length, 1, `one wins: ${first.map((r) => `${r.status} ${r.message}`).join(" | ")}`);
    assert.ok(first.every((r) => [201, 400, 409].includes(r.status)));
    const won = first[0].status === 201 ? F : G;
    const lost = won === F ? G : F;
    assert.equal((await serialOf(won)).status, "SOLD");
    assert.equal((await serialOf(lost)).status, "AVAILABLE");
    assert.equal(await M.SaleExchange.countDocuments({ saleId: sale._id }), 1);

    const [H, I] = [await buySerial(50000, 60000), await buySerial(50000, 60000)];
    const second = await Promise.all([replace(sale, won, H, 60000), replace(sale, won, I, 60000)]);
    console.log("concurrent results:", J([...first, ...second].map((r) => [r.status, r.message])));
    assert.equal(second.filter((r) => r.status === 201).length, 1);
    assert.ok(second.every((r) => [201, 400, 409].includes(r.status)));
    assert.equal(await M.SaleExchange.countDocuments({ saleId: sale._id }), 2);
    const states = [(await serialOf(H)).status, (await serialOf(I)).status].sort();
    assert.deepEqual(states, ["AVAILABLE", "SOLD"]);
    assert.equal((await currentUnits(sale)).length, 1);
});

test("4. branch rules: another branch can't replace; a unit from another branch can't be given", async () => {
    const { sale, D } = seed.chain;
    const local = await buySerial(55000, 66000);
    const other = await call(ctl.createSaleExchange, seed.admin2, { params: { id: sid(sale._id) }, body: { oldProductSerialId: sid(D._id), newProductSerialId: sid(local._id), newSellingPrice: 66000 } });
    assert.equal(other.status, 403);
    const b2Unit = await buySerial(55000, 66000, { buyer: seed.admin2 });
    const r = await replace(sale, D, b2Unit, 66000);
    assert.equal(r.status, 400, r.message);
    assert.equal((await serialOf(D)).status, "SOLD", "D untouched");
    assert.equal((await serialOf(b2Unit)).status, "AVAILABLE");
});

test("5. A -> B -> A -> C: the unit given back is replaceable again, with its new line", async () => {
    const A = await buySerial(50000, 60000);
    const B = await buySerial(52000, 63000);
    const C = await buySerial(49000, 59000);
    const plBefore = await pl();
    const sale = await sell(A, 60000);
    const saleBefore = await saleSnapshot(sale._id);

    const x1 = await replaceOk("A->B", sale, A, B, 63000, { diff: 3000 });
    const x2 = await replaceOk("B->A", sale, B, A, 61000, { diff: -2000 });
    let units = await currentUnits(sale);
    assert.deepEqual(units.map((u) => [u.productSerialId, u.exchangeId]), [[sid(A._id), sid(x2._id)]], "A held again - through the B->A record, not the sale line");
    const x3 = await replaceOk("A->C", sale, A, C, 59000, { diff: -2000 });

    assert.deepEqual([sid(x2.previousExchangeId), sid(x3.previousExchangeId)], [sid(x1._id), sid(x2._id)]);
    assert.equal(sid(x3.originalProductSerialId), sid(A._id));
    assert.equal(x3.oldItem.finalAmount, 61000, "A's current price (61,000 from B->A), not the original 60,000");
    assert.equal(x3.oldItem.purchasePrice, 50000, "A's purchase cost preserved");
    assert.deepEqual([(await serialOf(A)).status, (await serialOf(B)).status, (await serialOf(C)).status], ["AVAILABLE", "AVAILABLE", "SOLD"]);
    units = await currentUnits(sale);
    assert.deepEqual(units.map((u) => [u.productSerialId, u.exchangeId]), [[sid(C._id), sid(x3._id)]]);
    assert.equal(await saleSnapshot(sale._id), saleBefore);

    const spare = await buySerial(50000, 60000);
    for (const unit of [A, B]) assert.equal((await replace(sale, unit, spare, 60000)).status, 400, "stale units refused");

    const rows = await exchangeRowsFor(sale._id);
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => !r.unverified));
    assert.deepEqual(rows.map((r) => r.salesAdjustment).sort((a, b) => a - b), [-2000, -2000, 3000]);
    assert.equal(round2(rows.reduce((t, r) => t + r.salesAdjustment, 0)), -1000, "net = 59,000 - 60,000");
    assert.equal(round2(rows.reduce((t, r) => t + r.costAdjustment, 0)), -1000, "cost = 49,000 - 50,000 (A's cost added back exactly once)");
    assert.equal(round2(rows.reduce((t, r) => t + r.profitAdjustment, 0)), 0);
    const dl = delta(plBefore, await pl());
    console.log("P&L delta A->B->A->C:", J(dl));
    assert.equal(dl.saleAmount, 60000);
    assert.equal(dl.exchangeAdjustment, -1000);
    assert.equal(dl.profitBeforeTax, 10000, "= C price - C cost (59,000 - 49,000)");
    seed.aba = { sale, C };
});

test("6. return after a chain: the current unit (D) is returned at its own price and cost", async () => {
    const { sale, D } = seed.chain;
    const r = await ok("return D", call(ctl.createSaleReturn, seed.admin1, { params: { id: sid(sale._id) }, body: {
        items: [{ productSerialId: sid(D._id) }], reason: "replacement chain regression test", refundDetails: [],
    } }), 201);
    const ret = await M.SaleReturn.findById(r.data.saleReturn._id).lean();
    assert.equal(ret.items[0].lineRefundAmount, 66000);
    assert.equal((await serialOf(D)).status, "AVAILABLE");
    assert.deepEqual(await currentUnits(sale), [], "nothing held after the return");
    const again = await replace(sale, D, await buySerial(50000, 60000), 60000);
    assert.equal(again.status, 400);
    const rows = await exchangeRowsFor(sale._id);
    const retRow = rows.find((x) => x.type === "RETURN");
    assert.deepEqual([retRow.salesAdjustment, retRow.costAdjustment], [-66000, -55000], "return reverses D, not A");
    assert.equal(rows.filter((x) => x.type === "EXCHANGE").length, 3, "exchange rows not duplicated");
});

test("7. special pricing along a chain: each step keeps the unit's own pricing snapshot", async () => {
    await ok("special settings", call(ctl.updateGstConfig, seed.superAdmin, { body: { specialPricing: { enabled: true, defaultMargin: 2000 } } }));
    await ok("special customer", call(ctl.setCustomerSpecial, seed.superAdmin, { params: { customerId: sid(seed.special._id) }, body: { isActive: true, marginOverride: null } }));
    const A = await buySerial(60000, 69000);
    const B = await buySerial(60000, 69000);
    const C = await buySerial(60000, 69000);
    const sale = await sell(A, 69000, { discount: 7000, customer: seed.special });
    assert.equal(sale.items[0].pricing?.marginApplied, 2000);
    const x1 = await replaceOk("A->B", sale, A, B, 69000, { discount: 7000 });
    const x2 = await replaceOk("B->C", sale, B, C, 69000, { discount: 7000 });
    assert.deepEqual([x1.newItem.finalAmount, x2.newItem.finalAmount, x2.priceDifference], [62000, 62000, 0]);
    assert.equal(x2.oldItem.pricing?.marginApplied, 2000, "B's special snapshot carried to the next step");
    assert.equal(x2.oldItem.pricing?.specialDiscount, x1.newItem.pricing?.specialDiscount);
    assert.equal(x2.newItem.pricing?.marginApplied, 2000);
});

test("8. unique index: two replacements can't continue the same record", async () => {
    const { x2 } = seed.chain; // already continued by x3
    const dup = { ...x2, _id: new mongoose.Types.ObjectId(), previousExchangeId: x2._id };
    await assert.rejects(M.SaleExchange.collection.insertOne(dup), (e) => e?.code === 11000, "duplicate previousExchangeId refused by the index");
    const noLink = { ...x2, _id: new mongoose.Types.ObjectId() };
    delete noLink.previousExchangeId;
    await M.SaleExchange.collection.insertOne(noLink); // legacy-shaped records are not limited by it
    await M.SaleExchange.collection.updateOne({ _id: noLink._id }, { $set: { isDeleted: true } });
});

// Turns controller-made records into legacy-shaped ones (no link fields).
const makeLegacy = (x, extra = {}) => M.SaleExchange.collection.updateOne({ _id: x._id }, { $unset: { previousExchangeId: "", originalProductSerialId: "" }, ...(Object.keys(extra).length ? { $set: extra } : {}) });

test("9. legacy records (no link fields): resolved by time, then the chain continues with links", async () => {
    const A = await buySerial(50000, 60000);
    const B = await buySerial(50000, 60000);
    const C = await buySerial(50000, 60000);
    const D = await buySerial(50000, 60000);
    const sale = await sell(A, 60000);
    const x1 = await replaceOk("A->B", sale, A, B, 60000);
    const x2 = await replaceOk("B->C", sale, B, C, 60000);
    await makeLegacy(x1);
    await makeLegacy(x2);
    const units = await currentUnits(sale);
    assert.deepEqual(units.map((u) => [u.productSerialId, u.exchangeId, u.originalProductSerialId]), [[sid(C._id), sid(x2._id), sid(A._id)]], "legacy chain traced back to A");
    const x3 = await replaceOk("C->D (after legacy)", sale, C, D, 60000);
    assert.deepEqual([sid(x3.previousExchangeId), sid(x3.originalProductSerialId)], [sid(x2._id), sid(A._id)], "mixed legacy + linked");
    const rows = await exchangeRowsFor(sale._id);
    assert.equal(rows.length, 3);
    assert.ok(rows.every((r) => !r.unverified && r.salesAdjustment === 0));
});

test("10. ambiguous or corrupt history is refused, never guessed", async () => {
    // Same timestamp on two unlinked records of the same unit (B given and taken back).
    const A = await buySerial(50000, 60000);
    const B = await buySerial(50000, 60000);
    const C = await buySerial(50000, 60000);
    const D = await buySerial(50000, 60000);
    const sale = await sell(A, 60000);
    const x1 = await replaceOk("A->B", sale, A, B, 60000);
    const x2 = await replaceOk("B->C", sale, B, C, 60000);
    const same = new Date();
    await makeLegacy(x1, { exchangedAt: same, createdAt: same });
    await makeLegacy(x2, { exchangedAt: same, createdAt: same });
    const before = await M.SaleExchange.countDocuments({});
    const r = await replace(sale, C, D, 60000);
    assert.equal(r.status, 400);
    assert.match(r.message, /unclear/);
    assert.equal(await M.SaleExchange.countDocuments({}), before);
    assert.deepEqual([(await serialOf(C)).status, (await serialOf(D)).status], ["SOLD", "AVAILABLE"], "nothing moved");
    const units = await currentUnits(sale);
    assert.ok(units.some((u) => u.productSerialId === sid(C._id) && u.ambiguous), "Sale Detail shows it as unclear (no action)");

    // Stock status disagrees with the history (unit given by a replacement but AVAILABLE).
    const P = await buySerial(50000, 60000);
    const Q = await buySerial(50000, 60000);
    const R = await buySerial(50000, 60000);
    const sale2 = await sell(P, 60000);
    await replaceOk("P->Q", sale2, P, Q, 60000);
    await M.ProductSerial.collection.updateOne({ _id: Q._id }, { $set: { status: "AVAILABLE", saleId: null } });
    const r2 = await replace(sale2, Q, R, 60000);
    assert.equal(r2.status, 400);
    assert.match(r2.message, /unclear/);
    assert.equal((await serialOf(R)).status, "AVAILABLE");
});

// ============================================================
// New-bill Replacement (SaleShowroomExchange) after a same-bill chain
// ============================================================
// A new sale that takes back one of our units (tradeInItems SHOWROOM_UNIT).
const newBillReplacement = async (unit, credit, newUnit, price) => {
    const tag = `rch-${RUN_ID}-${++tagSeq}`;
    const r = await call(ctl.createSale, seed.admin1, { body: {
        customerId: sid(seed.customer._id), saleDate: new Date().toISOString(), notes: tag, handledByUserId: sid(seed.admin1._id), selfie,
        paymentDetails: price - credit > 0 ? [cash(price - credit)] : [],
        items: [{ productId: sid(seed.laptop._id), isSerialized: true, productSerialId: sid(newUnit._id), serialNumber: newUnit.serialNumber, sellingPrice: price, discount: 0 }],
        tradeInEnabled: true,
        tradeInItems: [{ exchangeKind: "SHOWROOM_UNIT", productId: sid(seed.laptop._id), productName: "TEST MacBook RCH", isSerialized: true, serialNumber: unit.serialNumber, purchasePrice: credit, sellingPrice: credit + 5000, notes: "new-bill replacement test" }],
    } });
    return { r, sale: r.status === 201 ? await M.Sale.findOne({ notes: tag }).lean() : null };
};
const lookup = (unit) => call(ctl.lookupShowroom, seed.admin1, { params: { serialNumber: unit.serialNumber } });

test("11. A -> B -> A, then A taken back on a new bill: the CURRENT A line (61,000) is used, not the original (60,000)", async () => {
    const A = await buySerial(50000, 60000);
    const B = await buySerial(52000, 63000);
    const sale = await sell(A, 60000);
    const x1 = await replaceOk("A->B", sale, A, B, 63000, { diff: 3000 });
    const x2 = await replaceOk("B->A", sale, B, A, 61000, { diff: -2000 });

    const found = await ok("lookup A", lookup(A));
    assert.deepEqual([found.data.originalFinalAmount, found.data.originalSellingPrice, sid(found.data.originalSaleId)], [61000, 61000, sid(sale._id)], "lookup shows A's current price");

    const movesBefore = await M.StockMovement.countDocuments({});
    const N = await buySerial(55000, 70000);
    const { r, sale: newSale } = await newBillReplacement(A, 58000, N, 70000);
    assert.equal(r.status, 201, r.message);
    const rec = await M.SaleShowroomExchange.findOne({ newSaleId: newSale._id }).lean();
    assert.equal(sid(rec.originalSaleId), sid(sale._id));
    assert.deepEqual([rec.originalSaleLine.finalAmount, rec.originalSaleLine.sellingPrice, rec.originalSaleLine.source, sid(rec.originalSaleLine.saleExchangeId)],
        [61000, 61000, "SALE_EXCHANGE", sid(x2._id)], "the B->A replacement line, not the original sale line");
    assert.equal(rec.originalSaleLine.purchasePrice, 50000, "A's own cost kept");
    const a = await serialOf(A);
    assert.deepEqual([a.status, a.saleId], ["AVAILABLE", null], "A back in stock");
    assert.equal(await M.StockMovement.countDocuments({}) - movesBefore, 3, "purchase of N + new sale of N + A back in: one movement each, no duplicates");
    assert.equal(await M.StockMovement.countDocuments({ serialId: A._id, referenceType: "SaleShowroomExchange" }), 1);
    assert.deepEqual(await currentUnits(sale), [], "the first sale holds nothing now");
    assert.equal((await replace(sale, A, await buySerial(50000, 60000), 60000)).status, 400, "A can't be replaced on the first bill any more");
    assert.equal(sid(x1._id) !== sid(x2._id), true);
});

test("12. new bill after a longer chain (A -> B -> C): C's current line; B (replaced out) and A refused", async () => {
    const A = await buySerial(50000, 60000);
    const B = await buySerial(52000, 63000);
    const C = await buySerial(48000, 58000);
    const sale = await sell(A, 60000);
    await replaceOk("A->B", sale, A, B, 63000, { diff: 3000 });
    const x2 = await replaceOk("B->C", sale, B, C, 58000, { diff: -5000 });
    for (const stale of [A, B]) {
        const r = await lookup(stale);
        assert.equal(r.status, 400, `${stale.serialNumber}: ${r.message}`);
        assert.match(r.message, /already in stock/);
    }
    const N = await buySerial(55000, 70000);
    const { r, sale: newSale } = await newBillReplacement(C, 50000, N, 70000);
    assert.equal(r.status, 201, r.message);
    const rec = await M.SaleShowroomExchange.findOne({ newSaleId: newSale._id }).lean();
    assert.deepEqual([rec.originalSaleLine.finalAmount, rec.originalSaleLine.purchasePrice, sid(rec.originalSaleLine.saleExchangeId)], [58000, 48000, sid(x2._id)]);
    const again = await newBillReplacement(C, 50000, await buySerial(55000, 70000), 70000);
    assert.equal(again.r.status, 400, "a unit can't be taken back twice");
});

test("13. existing new-bill Replacement unchanged: a plain sale line is taken back at its own line", async () => {
    const A = await buySerial(40000, 50000);
    const sale = await sell(A, 50000, { discount: 2000 });
    const found = await ok("lookup", lookup(A));
    assert.deepEqual([found.data.originalFinalAmount, found.data.originalSellingPrice], [48000, 50000]);
    const N = await buySerial(45000, 60000);
    const { r, sale: newSale } = await newBillReplacement(A, 45000, N, 60000);
    assert.equal(r.status, 201, r.message);
    const rec = await M.SaleShowroomExchange.findOne({ newSaleId: newSale._id }).lean();
    assert.deepEqual([rec.originalSaleLine.source, rec.originalSaleLine.saleExchangeId, rec.originalSaleLine.finalAmount, rec.originalSaleLine.discount], ["SALE_ITEM", null, 48000, 2000]);
    assert.equal(sid(rec.originalSaleId), sid(sale._id));
});

test("14. new bill refuses an unclear history and changes nothing", async () => {
    const A = await buySerial(50000, 60000);
    const B = await buySerial(50000, 60000);
    const C = await buySerial(50000, 60000);
    const sale = await sell(A, 60000);
    const x1 = await replaceOk("A->B", sale, A, B, 60000);
    const x2 = await replaceOk("B->C", sale, B, C, 60000);
    const same = new Date();
    await makeLegacy(x1, { exchangedAt: same, createdAt: same });
    await makeLegacy(x2, { exchangedAt: same, createdAt: same });
    const look = await lookup(C);
    assert.equal(look.status, 400);
    assert.match(look.message, /unclear/);
    const N = await buySerial(55000, 70000);
    const before = { sales: await M.Sale.countDocuments({}), showroom: await M.SaleShowroomExchange.countDocuments({}), moves: await M.StockMovement.countDocuments({}) };
    const { r } = await newBillReplacement(C, 50000, N, 70000);
    assert.equal(r.status, 400, r.message);
    assert.match(r.message, /unclear/);
    assert.deepEqual({ sales: await M.Sale.countDocuments({}), showroom: await M.SaleShowroomExchange.countDocuments({}), moves: await M.StockMovement.countDocuments({}) }, before, "nothing written");
    assert.deepEqual([(await serialOf(C)).status, (await serialOf(N)).status], ["SOLD", "AVAILABLE"]);
});
