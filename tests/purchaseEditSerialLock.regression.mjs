// ============================================================
// Regression test: Purchase Edit serial lock (SVC-002).
//
//   npm run test:purchase-edit-lock
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Runs the real controllers against a NEW, EMPTY local database created for
// this run only:  shopping-app-test-pedit-<YYYYMMDDHHmmss>
//
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the target database name is exactly shopping-app-test-pedit-<14 digits>
//     (dev-copy / development / production names can never match)
//   - that database does not exist yet, and the server is a replica set
//     (Purchase Edit and Service create use transactions)
// The database is left in place after the run (nothing is deleted); drop it
// yourself when no longer needed.
//
// Covers (numbering = the SVC-002 plan):
//   1-3  AVAILABLE units: serial number / product / price corrections still work
//   4-7  IN_SERVICE units: product / serial number / purchase price / sale price
//        corrections are refused, and nothing at all is written
//   8    one request mixing an AVAILABLE and an IN_SERVICE correction is refused
//        as a whole (the AVAILABLE one alone is then accepted)
//   9    unrelated purchase edits still work while a unit is IN_SERVICE
//   10   description / photos stay editable on an IN_SERVICE unit
//   11   RETURNED_TO_VENDOR refuses a product correction
//   12   a real createService INVENTORY ticket: its held unit can't be
//        corrected, and the ticket and its SERVICE_HOLD movement stay intact
// Cases 4-11 set the status directly in the test database, so they test the
// Purchase Edit rule on its own; case 12 goes through the real Service flow.
// ============================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

const SERVER_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017";
const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const DB_NAME = `shopping-app-test-pedit-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-pedit-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "purchase-edit-lock-regression-test-only";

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
const moves = async (serialId) => (await M.StockMovement.find({ serialId }).sort({ createdAt: 1, _id: 1 }).lean()).map((m) => `${m.type}:${m.quantityDelta}`);

// Everything a refused correction must leave untouched.
const snapshot = async (purchaseId, serialIds) => J({
    purchase: await M.Purchase.findById(purchaseId).lean(),
    serials: await M.ProductSerial.find({ _id: { $in: serialIds } }).sort({ _id: 1 }).lean(),
    editHistory: await M.PurchaseEditHistory.find({ purchaseId }).sort({ _id: 1 }).lean(),
    movements: await M.StockMovement.find({ serialId: { $in: serialIds } }).sort({ _id: 1 }).lean(),
});

const SN_BASE = `TEST-PEL-${RUN_ID}`;
let unitSeq = 0;

const purchaseBody = (units) => {
    const total = units.reduce((sum, u) => sum + u.price, 0);
    return {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "purchase edit lock regression test",
        invoiceFile: null, roundOff: false, paidAmount: total, paymentStatus: "PAID",
        paymentDetails: [{ amount: total, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] }],
        items: units.map((u) => ({ productId: sid(seed.productA._id), modelNumber: "TEST-PEL-A", serialNumber: u.sn, purchasePrice: u.price, sellingPrice: u.price + 8000, gstApplicable: false,
            description: { main: "test unit", second: "" }, images: [], notes: "", mdm: false, icloud: false })),
    };
};

// Buys fresh AVAILABLE units on one new purchase: { purchaseId, units: [{ id, sn }] }.
const buy = async (prices) => {
    const units = prices.map((price) => ({ sn: `${SN_BASE}-${++unitSeq}`, price }));
    const r = await call(ctl.createPurchase, seed.user, { body: purchaseBody(units) });
    assert.equal(r.status, 201, r.message);
    const purchaseId = sid(r.data.purchase._id);
    const out = [];
    for (const u of units) {
        const s = await M.ProductSerial.findOne({ serialNumber: u.sn, purchaseId }).lean();
        assert.equal(s?.status, "AVAILABLE", `fresh unit ${u.sn} must be AVAILABLE`);
        out.push({ id: sid(s._id), sn: u.sn });
    }
    return { purchaseId, units: out };
};

// Puts a unit straight into a status - in the TEST database only (cases 4-11).
const setStatus = async (serialId, status) => {
    const r = await M.ProductSerial.updateOne({ _id: serialId }, { $set: { status } });
    assert.equal(r.modifiedCount, 1, `could not set ${serialId} to ${status}`);
};

const correct = (purchaseId, serialized) =>
    call(ctl.updatePurchase, seed.user, { params: { id: purchaseId }, body: { itemUpdates: { serialized, nonSerialized: [] } } });
const editPurchase = (purchaseId, body) => call(ctl.updatePurchase, seed.user, { params: { id: purchaseId }, body });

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
    // ProductSerial, as in serialRepurchase.regression.mjs (Customer's mobile
    // index can't be built on MongoDB: its partial filter uses $ne).
    for (const f of fs.readdirSync(path.join(src, "models")).filter((f) => f.endsWith(".js"))) await imp(`models/${f}`);
    M = mongoose.models;
    for (const m of Object.values(M)) await m.createCollection().catch((e) => { if (e?.code !== 48) throw e; });
    await M.ProductSerial.createIndexes();

    ctl = {
        createPurchase: (await imp("controllers/purchase/createPurchase.controller.js")).createPurchaseController,
        updatePurchase: (await imp("controllers/purchase/updatePurchase.controller.js")).updatePurchaseController,
        createService: (await imp("controllers/service/createService.controller.js")).createServiceController,
    };

    const branchId = new mongoose.Types.ObjectId();
    const userDoc = await M.User.create({ name: "TEST Branch Admin", email: `test-pel-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role: "BRANCH_ADMIN", branchId, isActive: true });
    const branch = await M.Branch.create({ _id: branchId, name: "TEST Branch", code: "TESTPEL", isActive: true, createdBy: userDoc._id });
    const serviceBranch = await M.Branch.create({ name: "TEST Service Branch", code: "TESTSVC", isActive: true, isServiceBranch: true, createdBy: userDoc._id });
    const vendor = await M.Vendor.create({ name: "TEST Vendor", isActive: true, createdBy: userDoc._id, createdByRole: "BRANCH_ADMIN" });
    const productA = await M.Product.create({ name: "TEST iPhone", category: "MOBILE", isSerialized: true, hsnCode: "8517", modelNumber: "TEST-PEL-A", isActive: true, createdBy: userDoc._id, createdByRole: "BRANCH_ADMIN" });
    const productB = await M.Product.create({ name: "TEST iPhone Pro", category: "MOBILE", isSerialized: true, hsnCode: "8517", modelNumber: "TEST-PEL-B", isActive: true, createdBy: userDoc._id, createdByRole: "BRANCH_ADMIN" });
    const o = userDoc.toObject();
    const user = { ...o, _id: userDoc._id, id: String(userDoc._id) };
    seed = {
        branch, serviceBranch, vendor, productA, productB, user,
        // createService (non-SUPER_ADMIN) checks this permission key on the user itself.
        serviceUser: { ...user, permissions: { "service.create": true } },
    };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

// ---------- 1-3: AVAILABLE corrections keep working ----------
test("1. AVAILABLE unit: serial number correction still works", async () => {
    const { purchaseId, units: [u] } = await buy([45000]);
    const historyBefore = await M.PurchaseEditHistory.countDocuments({ purchaseId });
    const fixed = `${u.sn}-FIX`;
    const r = await correct(purchaseId, [{ productSerialId: u.id, serialNumber: fixed }]);
    assert.equal(r.status, 200, r.message);
    const unit = await M.ProductSerial.findById(u.id).lean();
    assert.equal(unit.serialNumber, fixed);
    assert.equal(unit.status, "AVAILABLE");
    const purchase = await M.Purchase.findById(purchaseId).lean();
    assert.equal(purchase.items[0].serialNumbers[0].serialNumber, fixed);
    assert.equal(await M.PurchaseEditHistory.countDocuments({ purchaseId }), historyBefore + 1);
});

test("2. AVAILABLE unit: product correction still works", async () => {
    const { purchaseId, units: [u] } = await buy([45000]);
    const r = await correct(purchaseId, [{ productSerialId: u.id, productId: sid(seed.productB._id) }]);
    assert.equal(r.status, 200, r.message);
    assert.equal(sid((await M.ProductSerial.findById(u.id).lean()).productId), sid(seed.productB._id));
    assert.equal(sid((await M.Purchase.findById(purchaseId).lean()).items[0].productId), sid(seed.productB._id));
});

test("3. AVAILABLE unit: purchase and sale price correction still works and moves the total", async () => {
    const { purchaseId, units: [u] } = await buy([45000]);
    const totalBefore = (await M.Purchase.findById(purchaseId).lean()).totalAmount;
    const r = await correct(purchaseId, [{ productSerialId: u.id, purchasePrice: 46000, sellingPrice: 54000 }]);
    assert.equal(r.status, 200, r.message);
    const unit = await M.ProductSerial.findById(u.id).lean();
    assert.equal(unit.purchasePrice, 46000);
    assert.equal(unit.sellingPrice, 54000);
    const purchase = await M.Purchase.findById(purchaseId).lean();
    assert.equal(purchase.items[0].purchasePrice, 46000);
    assert.equal(purchase.items[0].sellingPrice, 54000);
    assert.equal(purchase.totalAmount, totalBefore + 1000);
});

// ---------- 4-7: IN_SERVICE refuses each correction, nothing written ----------
const IN_SERVICE_CORRECTIONS = [
    ["product", (u) => ({ productSerialId: u.id, productId: sid(seed.productB._id) })],
    ["serial number", (u) => ({ productSerialId: u.id, serialNumber: `${u.sn}-FIX` })],
    ["purchase price", (u) => ({ productSerialId: u.id, purchasePrice: 44000 })],
    ["sale price", (u) => ({ productSerialId: u.id, sellingPrice: 60000 })],
];
IN_SERVICE_CORRECTIONS.forEach(([what, build], i) => {
    test(`${4 + i}. IN_SERVICE unit: ${what} correction is refused and nothing is written`, async () => {
        const { purchaseId, units: [u] } = await buy([45000]);
        await setStatus(u.id, "IN_SERVICE");
        const before = await snapshot(purchaseId, [u.id]);
        const r = await correct(purchaseId, [build(u)]);
        assert.equal(r.status, 400, r.message);
        assert.match(r.message || "", /\(status: IN_SERVICE\)/);
        assert.match(r.message || "", /held by an open service ticket/);
        assert.equal(await snapshot(purchaseId, [u.id]), before, "purchase, unit, edit history and stock movements unchanged");
    });
});

// ---------- 8: a mixed request is refused as a whole ----------
test("8. one request with an AVAILABLE and an IN_SERVICE correction is refused as a whole", async () => {
    const { purchaseId, units: [available, held] } = await buy([45000, 30000]);
    await setStatus(held.id, "IN_SERVICE");
    const before = await snapshot(purchaseId, [available.id, held.id]);
    const r = await correct(purchaseId, [
        { productSerialId: available.id, purchasePrice: 46000, sellingPrice: 54000 }, // valid on its own, processed first
        { productSerialId: held.id, purchasePrice: 31000, sellingPrice: 39000 },
    ]);
    assert.equal(r.status, 400, r.message);
    assert.match(r.message || "", /\(status: IN_SERVICE\)/);
    assert.equal(await snapshot(purchaseId, [available.id, held.id]), before, "the AVAILABLE unit's correction was rolled back too");

    // The same AVAILABLE correction on its own is accepted, on a purchase that
    // still has a unit in service (what the Purchase Edit page actually sends).
    const ok = await correct(purchaseId, [{ productSerialId: available.id, purchasePrice: 46000, sellingPrice: 54000 }]);
    assert.equal(ok.status, 200, ok.message);
    assert.equal((await M.ProductSerial.findById(available.id).lean()).purchasePrice, 46000);
    assert.equal((await M.ProductSerial.findById(held.id).lean()).status, "IN_SERVICE");
});

// ---------- 9: unrelated purchase edits keep working ----------
test("9. purchase notes can still be edited while one of its units is IN_SERVICE", async () => {
    const { purchaseId, units: [u] } = await buy([45000]);
    await setStatus(u.id, "IN_SERVICE");
    const unitBefore = J(await M.ProductSerial.findById(u.id).lean());
    const r = await editPurchase(purchaseId, { notes: "edited while a unit is in service" });
    assert.equal(r.status, 200, r.message);
    assert.equal((await M.Purchase.findById(purchaseId).lean()).notes, "edited while a unit is in service");
    assert.equal(J(await M.ProductSerial.findById(u.id).lean()), unitBefore, "unit untouched");
});

// ---------- 10: description / photos stay editable ----------
test("10. description and photos stay editable on an IN_SERVICE unit", async () => {
    const { purchaseId, units: [u] } = await buy([45000]);
    await setStatus(u.id, "IN_SERVICE");
    const before = await M.ProductSerial.findById(u.id).lean();
    const image = { url: "https://example.invalid/purchase-edit-lock.jpg", key: `products/test-pel-${RUN_ID}.jpg`, name: "test.jpg", position: 1 };
    const r = await editPurchase(purchaseId, { items: [{ productSerialId: u.id, description: { main: "updated while in service", second: "" }, images: [image] }] });
    assert.equal(r.status, 200, r.message);
    const after = await M.ProductSerial.findById(u.id).lean();
    assert.equal(after.description.main, "updated while in service");
    assert.deepEqual(after.images.map((img) => img.key), [image.key]);
    assert.equal(after.status, "IN_SERVICE");
    assert.deepEqual(
        [sid(after.productId), after.serialNumber, after.purchasePrice, after.sellingPrice],
        [sid(before.productId), before.serialNumber, before.purchasePrice, before.sellingPrice],
        "product, serial number and prices unchanged"
    );
});

// ---------- 11: RETURNED_TO_VENDOR refuses a product correction ----------
test("11. RETURNED_TO_VENDOR unit: product correction is refused and nothing is written", async () => {
    const { purchaseId, units: [u] } = await buy([45000]);
    await setStatus(u.id, "RETURNED_TO_VENDOR");
    const before = await snapshot(purchaseId, [u.id]);
    const r = await correct(purchaseId, [{ productSerialId: u.id, productId: sid(seed.productB._id) }]);
    assert.equal(r.status, 400, r.message);
    assert.match(r.message || "", /\(status: RETURNED_TO_VENDOR\)/);
    assert.match(r.message || "", /was returned to the vendor/);
    assert.equal(await snapshot(purchaseId, [u.id]), before, "purchase, unit, edit history and stock movements unchanged");
});

// ---------- 12: real Service ticket, end to end ----------
test("12. real createService INVENTORY ticket: the held unit can't be corrected and the ticket stays intact", async () => {
    const { purchaseId, units: [u] } = await buy([45000]);

    const sv = await call(ctl.createService, seed.serviceUser, {
        body: {
            serviceType: "INVENTORY",
            items: [{ productId: sid(seed.productA._id), productSerialId: u.id, issueDescription: "regression test: screen flicker" }],
            notes: "purchase edit lock regression test",
        },
    });
    assert.equal(sv.status, 200, sv.message);
    const serviceId = sid(sv.data.service._id);

    const held = await M.ProductSerial.findById(u.id).lean();
    assert.equal(held.status, "IN_SERVICE");
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1"]);
    const ticket = await M.Service.findById(serviceId).lean();
    assert.equal(ticket.status, "CUSTOMER_RECEIVED");
    assert.equal(sid(ticket.items[0].productSerialId), u.id);
    assert.equal(sid(ticket.serviceBranchId), sid(seed.serviceBranch._id));

    const before = await snapshot(purchaseId, [u.id]);
    const r = await correct(purchaseId, [{ productSerialId: u.id, purchasePrice: 46000, sellingPrice: 54000 }]);
    assert.equal(r.status, 400, r.message);
    assert.match(r.message || "", /\(status: IN_SERVICE\)/);
    assert.equal(await snapshot(purchaseId, [u.id]), before, "purchase, unit, edit history and stock movements unchanged");
    assert.equal(J(await M.Service.findById(serviceId).lean()), J(ticket), "service ticket unchanged");
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1"]);
});
