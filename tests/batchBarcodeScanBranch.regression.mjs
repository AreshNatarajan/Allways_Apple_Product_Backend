// ============================================================
// Regression test: sale scanner picks the SCANNING branch's own batch row.
//
//   npm run test:batch-barcode-scan
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Real-world case: 4 units of one non-serialized product bought at Branch 1
// (one batch, one barcode), 1 unit transferred to Branch 2 and received.
// The transfer receive copies the batch barcode onto Branch 2's new
// BatchStock row, so the barcode is on two rows (unique per branch). The
// scanner used findOne({ barcode }) and could return the other branch's row
// - "belongs to a different branch" even though the branch had stock.
//
// Runs the real controllers against a NEW, EMPTY local database created for
// this run only:  shopping-app-test-scan-<YYYYMMDDHHmmss>
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the target database name is exactly shopping-app-test-scan-<14 digits>
//   - that database does not exist yet, and the server is a replica set
// The database is left in place after the run; drop it yourself when done.
//
// Branch 2's _id is created BEFORE Branch 1's, so Branch 2's row sorts first
// in the {barcode, branchId} index - exactly the order that made Branch 1's
// scan return Branch 2's row.
// ============================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

const SERVER_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017";
const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const DB_NAME = `shopping-app-test-scan-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-scan-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "batch-barcode-scan-regression-test-only";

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
    // BatchStock's indexes as in production - including the unique
    // {barcode, branchId} index the old lookup walked.
    await M.BatchStock.createIndexes();

    ctl = {
        createPurchase: (await imp("controllers/purchase/createPurchase.controller.js")).createPurchaseController,
        createTransfer: (await imp("controllers/transfer/createTransfer.controller.js")).createTransferController,
        updateTransferStatus: (await imp("controllers/transfer/updateTransferStatus.controller.js")).updateTransferStatusController,
        receiveTransfer: (await imp("controllers/transfer/receiveTransfer.controller.js")).receiveTransferController,
        scanner: (await imp("controllers/sale/getScannerBarcodeByAvailableProductController.js")).getScannerBarcodeByAvailableProductController,
    };

    // Branch 2 first => lower _id => first in the {barcode, branchId} index.
    const branch2Id = new mongoose.Types.ObjectId();
    const branch1Id = new mongoose.Types.ObjectId();
    const branch3Id = new mongoose.Types.ObjectId();
    const mkUser = async (name, branchId) => {
        const permissions = { "transfer.create": true, "transfer.dispatch": true, "transfer.receive": true };
        const doc = await M.User.create({ name, email: `${name.toLowerCase().replace(/\W+/g, "-")}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role: "BRANCH_ADMIN", branchId, isActive: true, permissions });
        return { ...doc.toObject(), _id: doc._id, id: String(doc._id), permissions };
    };
    const admin1 = await mkUser("TEST Branch1 Admin", branch1Id);
    const admin2 = await mkUser("TEST Branch2 Admin", branch2Id);
    const admin3 = await mkUser("TEST Branch3 Admin", branch3Id);
    await M.Branch.create({ _id: branch2Id, name: "TEST Branch 2", code: "TESTSC2", isActive: true, createdBy: admin1._id });
    await M.Branch.create({ _id: branch1Id, name: "TEST Branch 1", code: "TESTSC1", isActive: true, createdBy: admin1._id });
    await M.Branch.create({ _id: branch3Id, name: "TEST Branch 3", code: "TESTSC3", isActive: true, createdBy: admin1._id });
    const vendor = await M.Vendor.create({ name: "TEST Vendor", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const product = await M.Product.create({ name: "TEST Magic Keyboard", category: "ACCESSORY", isSerialized: false, hsnCode: "8471", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    seed = { branch1Id: sid(branch1Id), branch2Id: sid(branch2Id), admin1, admin2, admin3, vendor, product };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

test("4 bought at Branch 1, 1 transferred to Branch 2: each branch's scan finds its own batch row", async () => {
    // 1-2. Purchase 4 units at Branch 1 - one batch, one barcode.
    const price = 1000;
    const purchase = await ok("purchase", call(ctl.createPurchase, seed.admin1, { body: {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "batch barcode scan regression test",
        invoiceFile: null, roundOff: false, paidAmount: 4 * price, paymentStatus: "PAID",
        paymentDetails: [{ amount: 4 * price, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] }],
        items: [{ productId: sid(seed.product._id), quantity: 4, purchasePrice: price, sellingPrice: 1500, purchaseGstPercent: 0 }],
    } }), 201);
    const source = await M.BatchStock.findOne({ purchaseId: purchase.data.purchase._id, branchId: seed.branch1Id }).lean();
    assert.ok(source, "Branch 1 batch row created");
    assert.equal(source.availableQuantity, 4);
    const barcode = source.barcode;
    assert.ok(barcode, "batch has a barcode");

    // 3. Transfer 1 unit Branch 1 -> Branch 2 (dispatch takes it off Branch 1's row).
    const created = await ok("create transfer", call(ctl.createTransfer, seed.admin1, { body: {
        destinationBranchId: seed.branch2Id, notes: "test",
        items: [{ productId: sid(seed.product._id), sourceBatches: [{ batchStockId: sid(source._id), quantity: 1 }] }],
    } }));
    const transferId = sid(created.data.transfer?._id || created.data._id);
    assert.ok(transferId, "transfer id returned");
    assert.equal((await M.BatchStock.findById(source._id).lean()).availableQuantity, 3, "Branch 1 row decremented at transfer creation");
    await ok("pack", call(ctl.updateTransferStatus, seed.admin1, { params: { id: transferId }, body: { action: "MARK_PACKED" } }));
    await ok("dispatch", call(ctl.updateTransferStatus, seed.admin1, { params: { id: transferId }, body: { action: "DISPATCH" } }));

    // 4. Branch 2 receives it (all GOOD).
    await ok("receive", call(ctl.receiveTransfer, seed.admin2, { params: { id: transferId }, body: {} }));

    // 5. Two rows, same barcode, 3 + 1.
    const rows = await M.BatchStock.find({ barcode }).lean();
    assert.equal(rows.length, 2, "the barcode is on one row per branch");
    const byBranch = new Map(rows.map((r) => [sid(r.branchId), r]));
    assert.equal(byBranch.get(seed.branch1Id)?.availableQuantity, 3);
    assert.equal(byBranch.get(seed.branch2Id)?.availableQuantity, 1);
    assert.equal(sid(byBranch.get(seed.branch1Id).batchId), sid(byBranch.get(seed.branch2Id).batchId), "same batch");
    // The old lookup's first hit is Branch 2's row - the bug condition holds.
    const firstHit = await M.BatchStock.findOne({ barcode }).hint({ barcode: 1, branchId: 1 }).lean();
    assert.equal(sid(firstHit.branchId), seed.branch2Id, "precondition: a bare barcode lookup returns Branch 2's row first");

    // 6-7. Branch 1 scans: its own row, 3 available.
    const scan1 = await ok("Branch 1 scan", call(ctl.scanner, seed.admin1, { params: { barcodeValue: barcode } }));
    assert.equal(scan1.data.batchAvailableQuantity, 3);
    assert.equal(scan1.data.currentStock, 3);
    assert.equal(scan1.data.barcode, barcode);

    // Branch 2 scans the same barcode: its own row, 1 available.
    const scan2 = await ok("Branch 2 scan", call(ctl.scanner, seed.admin2, { params: { barcodeValue: barcode } }));
    assert.equal(scan2.data.batchAvailableQuantity, 1);
    assert.equal(scan2.data.currentStock, 1);

    // Lower-case input still matches (scanner upper-cases).
    const scanLower = await ok("Branch 1 lower-case scan", call(ctl.scanner, seed.admin1, { params: { barcodeValue: barcode.toLowerCase() } }));
    assert.equal(scanLower.data.batchAvailableQuantity, 3);

    // A branch with no row for this barcode still gets the clear message.
    const scan3 = await call(ctl.scanner, seed.admin3, { params: { barcodeValue: barcode } });
    assert.equal(scan3.status, 404);
    assert.match(scan3.message || "", /belongs to a different branch/);
});
