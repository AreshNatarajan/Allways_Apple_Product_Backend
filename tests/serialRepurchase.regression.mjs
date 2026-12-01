// ============================================================
// Regression test: vendor-returned serial -> same-serial repurchase.
//
//   npm run test:serial-repurchase
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Runs the real controllers against a NEW, EMPTY local database created for
// this run only:  shopping-app-test-serial-<YYYYMMDDHHmmss>
//
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the target database name is exactly shopping-app-test-serial-<14 digits>
//     (shopping-app-profit-analysis, dev / development / production names
//     can never match)
//   - that database does not exist yet, and the server is a replica set
//     (the purchase / return flows use transactions)
// The database is left in place after the run (nothing is deleted); drop it
// yourself when no longer needed.
//
// Covers: purchase -> full-refund vendor return -> same-serial repurchase,
// history preservation, exactly one current record, the unique index,
// rollback when the new serial insert fails, AVAILABLE / SOLD blocking and
// Purchase Edit protection of the returned (historical) record.
// ============================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

const SERVER_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017";
const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const DB_NAME = `shopping-app-test-serial-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-serial-\d{14}$/;
const FORBIDDEN_DB_PARTS = ["profit-analysis", "dev-copy", "development", "production", "prod"];

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "..", "src");
const imp = (rel) => import(pathToFileURL(path.join(src, rel)).href);

// ---------- safety checks that need no connection ----------
const assertSafeTarget = () => {
    if (!SERVER_URI.startsWith("mongodb://")) throw new Error(`Refusing: only plain mongodb:// local URIs are allowed (got ${SERVER_URI.split("://")[0]}://)`);
    const u = new URL(SERVER_URI);
    if (!["127.0.0.1", "localhost"].includes(u.hostname)) throw new Error(`Refusing: host must be 127.0.0.1 or localhost (got ${u.hostname})`);
    if (u.username || u.password) throw new Error("Refusing: credentials in TEST_MONGO_URI are not expected for a local test server");
    if (u.pathname && u.pathname !== "/") throw new Error("Refusing: TEST_MONGO_URI must not name a database - the test creates its own");
    if (!DB_NAME_RULE.test(DB_NAME) || FORBIDDEN_DB_PARTS.some((p) => DB_NAME.includes(p))) throw new Error(`Refusing: unexpected database name ${DB_NAME}`);
};
assertSafeTarget();

// Anything that reads the environment sees only the test database.
process.env.MONGO_URI = `${SERVER_URI.replace(/\/$/, "")}/${DB_NAME}`;
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "serial-repurchase-regression-test-only";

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
const counts = async () => {
    const out = {};
    for (const c of await mongoose.connection.db.listCollections({}, { nameOnly: true }).toArray()) out[c.name] = await mongoose.connection.db.collection(c.name).countDocuments();
    return out;
};
const serials = (sn) => M.ProductSerial.find({ serialNumber: sn }).sort({ createdAt: 1, _id: 1 }).lean();
const moves = async (serialId) => (await M.StockMovement.find({ serialId }).sort({ createdAt: 1, _id: 1 }).lean()).map((m) => `${m.type}:${m.quantityDelta}`);
const withoutSupersedeFields = (d) => { const x = JSON.parse(J(d)); for (const k of ["isCurrentRecord", "supersededAt", "supersededByPurchaseId", "updatedAt"]) delete x[k]; return J(x); };
const purchaseBody = (vendorId, serialNumber, price) => ({
    vendorId: sid(vendorId), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "serial repurchase regression test",
    invoiceFile: null, roundOff: false, paidAmount: price, paymentStatus: "PAID",
    paymentDetails: [{ amount: price, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] }],
    items: [{ productId: sid(seed.product._id), modelNumber: "TEST-RPS", serialNumber, purchasePrice: price, sellingPrice: price + 8000, gstApplicable: false,
        description: { main: "test unit", second: "" }, images: [], notes: "", mdm: false, icloud: false }],
});
const editSerial = (purchaseId, productSerialId, serialNumber, purchasePrice, sellingPrice) =>
    call(ctl.updatePurchase, seed.user, { params: { id: sid(purchaseId) }, body: { itemUpdates: { serialized: [{ productSerialId: sid(productSerialId), productId: sid(seed.product._id), serialNumber, purchasePrice, sellingPrice }], nonSerialized: [] } } });

before(async () => {
    await mongoose.connect(SERVER_URI, { dbName: DB_NAME, serverSelectionTimeoutMS: 5000 });
    const conn = mongoose.connection;
    assert.equal(conn.db.databaseName, DB_NAME, "connected database must be the new test database");
    assert.ok(["127.0.0.1", "localhost"].includes(conn.host), `connected host must be local (got ${conn.host})`);
    const { databases } = await conn.db.admin().command({ listDatabases: 1, nameOnly: true });
    assert.ok(!databases.some((d) => d.name === DB_NAME), `${DB_NAME} already exists - refusing to reuse it`);
    const hello = await conn.db.admin().command({ hello: 1 });
    assert.ok(hello.setName, "MongoDB must be a replica set (transactions) - nothing was written");

    // Collections for every model, in the new DB only. Indexes only for
    // ProductSerial (the model under test) - other models' indexes are not
    // needed by these tests (and Customer's mobile index can't be built on
    // MongoDB: its partial filter uses $ne).
    for (const f of fs.readdirSync(path.join(src, "models")).filter((f) => f.endsWith(".js"))) await imp(`models/${f}`);
    M = mongoose.models;
    for (const m of Object.values(M)) await m.createCollection().catch((e) => { if (e?.code !== 48) throw e; });
    await M.ProductSerial.createIndexes();
    const idx = await conn.db.collection("productserials").indexes();
    const current = idx.find((i) => i.name === "serialNumber_current_unique");
    assert.ok(current && current.unique && J(current.partialFilterExpression) === J({ isDeleted: false, isCurrentRecord: true }), "serialNumber_current_unique must exist as declared");
    assert.ok(!idx.some((i) => i.name === "serialNumber_1"), "obsolete serialNumber_1 must not be declared by the schema");

    ctl = {
        createPurchase: (await imp("controllers/purchase/createPurchase.controller.js")).createPurchaseController,
        createPurchaseReturn: (await imp("controllers/purchase/createPurchaseReturn.controller.js")).createPurchaseReturnController,
        updatePurchase: (await imp("controllers/purchase/updatePurchase.controller.js")).updatePurchaseController,
        checkSerial: (await imp("controllers/purchase/checkSerialNumberExist.controller.js")).checkSerialNumberController,
    };

    const branchId = new mongoose.Types.ObjectId();
    const userDoc = await M.User.create({ name: "TEST Branch Admin", email: `test-ba-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role: "BRANCH_ADMIN", branchId, isActive: true });
    const branch = await M.Branch.create({ _id: branchId, name: "TEST Branch", code: "TESTRPS", isActive: true, createdBy: userDoc._id });
    const vendorA = await M.Vendor.create({ name: "TEST Vendor A", isActive: true, createdBy: userDoc._id, createdByRole: "BRANCH_ADMIN" });
    const vendorB = await M.Vendor.create({ name: "TEST Vendor B", isActive: true, createdBy: userDoc._id, createdByRole: "BRANCH_ADMIN" });
    const product = await M.Product.create({ name: "TEST iPhone", category: "MOBILE", isSerialized: true, hsnCode: "8517", modelNumber: "TEST-RPS", isActive: true, createdBy: userDoc._id, createdByRole: "BRANCH_ADMIN" });
    const o = userDoc.toObject();
    seed = { branch, vendorA, vendorB, product, user: { ...o, _id: userDoc._id, id: String(userDoc._id) }, state: {} };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

const SN = `TEST-RPS-${RUN_ID}`;

// Tests 3-8 build on the returned serial created by test 1. If test 1 did not
// pass they are skipped with this reason instead of failing on missing data.
let test1Passed = false;
const skipUnlessTest1Passed = (t) => {
    if (test1Passed) return false;
    t.skip("test 1 (purchase + full vendor return) did not pass - there is no returned serial to test");
    return true;
};

test("purchase, then full-refund vendor return marks the serial RETURNED_TO_VENDOR (still current)", async () => {
    const r = await call(ctl.createPurchase, seed.user, { body: purchaseBody(seed.vendorA._id, SN, 45000) });
    assert.equal(r.status, 201, r.message);
    const purchase1Id = sid(r.data.purchase._id);
    const [first] = await serials(SN);
    assert.equal(first.status, "AVAILABLE");
    assert.equal(first.isCurrentRecord, true);

    const ret = await call(ctl.createPurchaseReturn, seed.user, { params: { id: purchase1Id },
        body: { branchId: sid(seed.branch._id), items: [{ productSerialId: sid(first._id) }], reason: "test defect", settlementType: "REFUND", refundDetails: [{ amount: 45000, refundMethod: "CASH" }] } });
    assert.equal(ret.status, 201, ret.message);
    const returned = await M.ProductSerial.findById(first._id).lean();
    const returnDoc = await M.PurchaseReturn.findOne({ purchaseId: purchase1Id }).lean();
    assert.equal(returned.status, "RETURNED_TO_VENDOR");
    assert.equal(returned.isCurrentRecord, true);
    assert.equal(sid(returned.purchaseReturnId), sid(returnDoc._id));
    assert.equal(returnDoc.refundAmount, 45000);
    assert.deepEqual(await moves(first._id), ["PURCHASE_RECEIVE_DIRECT:1", "PURCHASE_RETURN:-1"]);

    seed.state = { purchase1Id, oldId: sid(first._id), returnId: sid(returnDoc._id), oldSnapshot: returned,
        purchase1Snapshot: await M.Purchase.findById(purchase1Id).lean(), returnSnapshot: returnDoc };
    test1Passed = true;
});

test("serial check allows repurchase of the returned serial (case-insensitive)", async () => {
    const r = await call(ctl.checkSerial, seed.user, { body: { serialNumber: ` ${SN.toLowerCase()} `, productId: sid(seed.product._id) } });
    assert.equal(r.data?.exists, false);
    assert.equal(r.data?.previousStatus, "RETURNED_TO_VENDOR");
});

test("repurchase rolls back completely when the new serial insert fails", async (t) => {
    if (skipUnlessTest1Passed(t)) return;
    const before = await counts();
    const original = M.ProductSerial.insertMany;
    M.ProductSerial.insertMany = async () => { throw new Error("TEST-INJECTED: new serial insert failed"); };
    let r;
    try { r = await call(ctl.createPurchase, seed.user, { body: purchaseBody(seed.vendorB._id, SN, 42000) }); }
    finally { M.ProductSerial.insertMany = original; }
    assert.ok(!(r.status >= 200 && r.status < 300), "the failed repurchase must not report success");
    assert.deepEqual(await counts(), before, "no purchase / serial / movement / counter change may remain");
    const old = await M.ProductSerial.findById(seed.state.oldId).lean();
    assert.equal(J(old), J(seed.state.oldSnapshot), "the returned record must be untouched (still current)");
});

test("same-serial repurchase creates a new current record and preserves the old history", async (t) => {
    if (skipUnlessTest1Passed(t)) return;
    const r = await call(ctl.createPurchase, seed.user, { body: purchaseBody(seed.vendorB._id, SN.toLowerCase(), 42000) });
    assert.equal(r.status, 201, r.message);
    const purchase2Id = sid(r.data.purchase._id);
    seed.state.purchase2Id = purchase2Id;

    const all = await serials(SN);
    assert.equal(all.length, 2, "exactly two records for the serial");
    const old = all.find((s) => sid(s._id) === seed.state.oldId);
    const fresh = all.find((s) => sid(s._id) !== seed.state.oldId);
    seed.state.newId = sid(fresh._id);

    // old record: history unchanged, now non-current
    assert.equal(withoutSupersedeFields(old), withoutSupersedeFields(seed.state.oldSnapshot), "old record history fields must not change");
    assert.equal(old.status, "RETURNED_TO_VENDOR");
    assert.equal(old.isCurrentRecord, false);
    assert.equal(sid(old.purchaseId), seed.state.purchase1Id);
    assert.equal(sid(old.purchaseReturnId), seed.state.returnId);
    assert.equal(sid(old.supersededByPurchaseId), purchase2Id);
    assert.ok(old.supersededAt);
    assert.equal(J(await M.Purchase.findById(seed.state.purchase1Id).lean()), J(seed.state.purchase1Snapshot), "first purchase document unchanged");
    assert.equal(J(await M.PurchaseReturn.findById(seed.state.returnId).lean()), J(seed.state.returnSnapshot), "vendor return document unchanged");

    // new record: current, linked to the repurchase
    assert.equal(fresh.serialNumber, SN);
    assert.equal(fresh.status, "AVAILABLE");
    assert.equal(fresh.isCurrentRecord, true);
    assert.equal(sid(fresh.purchaseId), purchase2Id);
    assert.equal(fresh.purchasePrice, 42000);
    assert.equal(all.filter((s) => s.isCurrentRecord !== false).length, 1, "exactly one current record");
    assert.equal(sid((await M.Purchase.findById(purchase2Id).lean()).vendorId), sid(seed.vendorB._id));

    assert.deepEqual(await moves(old._id), ["PURCHASE_RECEIVE_DIRECT:1", "PURCHASE_RETURN:-1"]);
    assert.deepEqual(await moves(fresh._id), ["PURCHASE_RECEIVE_DIRECT:1"]);
});

test("the unique index refuses a second current record for the same serial", async (t) => {
    if (skipUnlessTest1Passed(t)) return;
    const session = await mongoose.startSession();
    let error = null;
    try {
        session.startTransaction();
        await M.ProductSerial.create([{ productId: seed.product._id, purchaseId: seed.state.purchase2Id, serialNumber: SN, purchasePrice: 1, sellingPrice: 1, status: "AVAILABLE", isCurrentRecord: true }], { session });
    } catch (e) { error = e; }
    finally { if (session.inTransaction()) await session.abortTransaction().catch(() => {}); session.endSession(); }
    assert.equal(error?.code, 11000, "MongoDB must reject a second current record (E11000)");
    assert.equal((await serials(SN)).length, 2, "nothing saved by the rejected insert");
});

test("an AVAILABLE serial can not be purchased again", async (t) => {
    if (skipUnlessTest1Passed(t)) return;
    const before = await counts();
    const r = await call(ctl.createPurchase, seed.user, { body: purchaseBody(seed.vendorA._id, SN, 40000) });
    assert.equal(r.status, 400);
    assert.equal(r.message, `Serial number already exists: ${SN}`);
    assert.deepEqual(await counts(), before);
    const chk = await call(ctl.checkSerial, seed.user, { body: { serialNumber: SN, productId: sid(seed.product._id) } });
    assert.equal(chk.data?.exists, true);
});

test("a SOLD serial can not be purchased again", async (t) => {
    if (skipUnlessTest1Passed(t)) return;
    const soldSn = `TEST-SOLD-${RUN_ID}`;
    await M.ProductSerial.create({ productId: seed.product._id, purchaseId: seed.state.purchase1Id, serialNumber: soldSn, purchasePrice: 30000, sellingPrice: 35000, status: "SOLD", currentBranchId: seed.branch._id });
    const before = await counts();
    const r = await call(ctl.createPurchase, seed.user, { body: purchaseBody(seed.vendorA._id, soldSn.toLowerCase(), 30000) });
    assert.equal(r.status, 400);
    assert.equal(r.message, `Serial number already exists: ${soldSn}`);
    assert.deepEqual(await counts(), before);
});

test("Purchase Edit can not change the returned (historical) record", async (t) => {
    if (skipUnlessTest1Passed(t)) return;
    const before = J(await M.ProductSerial.findById(seed.state.oldId).lean());
    let r = await editSerial(seed.state.purchase1Id, seed.state.oldId, `${SN}-CHANGED`, 45000, 53000);
    assert.equal(r.status, 400);
    assert.match(r.message || "", /RETURNED_TO_VENDOR/);
    r = await editSerial(seed.state.purchase1Id, seed.state.oldId, SN, 40000, 53000);
    assert.equal(r.status, 400);
    assert.equal(J(await M.ProductSerial.findById(seed.state.oldId).lean()), before, "historical record unchanged");
});
