// ============================================================
// Regression test: Sale Entry non-serialized batch lookup + sale, branch-safe.
//
//   npm run test:sale-batch-entry
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Setup (real controllers): Branch 1 buys 4 x Keyboard (batch K) and
// 2 x Mouse (batch M, given an older-style printed barcode that differs from
// its batch number); 1 Keyboard is transferred to Branch 2 and received.
// Covers: barcode scan, manual batch-number entry, a wrong batch number then
// the corrected one, branch isolation (own row first; other branches get the
// existing message), and a two-item sale that only touches Branch 1's rows.
//
// Runs against a NEW, EMPTY local database:  shopping-app-test-sbe-<14 digits>
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the database name is exactly shopping-app-test-sbe-<14 digits>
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
const DB_NAME = `shopping-app-test-sbe-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-sbe-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "sale-batch-entry-regression-test-only";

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
const scan = (user, value) => call(ctl.scanner, user, { params: { barcodeValue: value } });

const buy = async (user, product, quantity, price) => {
    const r = await ok("purchase", call(ctl.createPurchase, user, { body: {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "sale batch entry regression test",
        invoiceFile: null, roundOff: false, paidAmount: quantity * price, paymentStatus: "PAID",
        paymentDetails: [{ amount: quantity * price, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] }],
        items: [{ productId: sid(product._id), quantity, purchasePrice: price, sellingPrice: price + 500, purchaseGstPercent: 0 }],
    } }), 201);
    const row = await M.BatchStock.findOne({ purchaseId: r.data.purchase._id, branchId: user.branchId }).lean();
    assert.ok(row, "batch row created");
    return row;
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
    await M.BatchStock.createIndexes();

    ctl = {
        createPurchase: (await imp("controllers/purchase/createPurchase.controller.js")).createPurchaseController,
        createTransfer: (await imp("controllers/transfer/createTransfer.controller.js")).createTransferController,
        updateTransferStatus: (await imp("controllers/transfer/updateTransferStatus.controller.js")).updateTransferStatusController,
        receiveTransfer: (await imp("controllers/transfer/receiveTransfer.controller.js")).receiveTransferController,
        scanner: (await imp("controllers/sale/getScannerBarcodeByAvailableProductController.js")).getScannerBarcodeByAvailableProductController,
        createSale: (await imp("controllers/sale/createSale.controller.js")).createSaleController,
    };

    // Branch 2 first => lower _id => first in the {barcode, branchId} index.
    const b2 = new mongoose.Types.ObjectId();
    const b1 = new mongoose.Types.ObjectId();
    const b3 = new mongoose.Types.ObjectId();
    const mkUser = async (name, branchId) => {
        const permissions = { "transfer.create": true, "transfer.dispatch": true, "transfer.receive": true };
        const doc = await M.User.create({ name, email: `${name.toLowerCase().replace(/\W+/g, "-")}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role: "BRANCH_ADMIN", branchId, isActive: true, permissions });
        return { ...doc.toObject(), _id: doc._id, id: String(doc._id), permissions };
    };
    const admin1 = await mkUser("TEST SBE Admin 1", b1);
    const admin2 = await mkUser("TEST SBE Admin 2", b2);
    const admin3 = await mkUser("TEST SBE Admin 3", b3);
    await M.Branch.create({ _id: b2, name: "TEST SBE Branch 2", code: "TSBE2", isActive: true, createdBy: admin1._id });
    await M.Branch.create({ _id: b1, name: "TEST SBE Branch 1", code: "TSBE1", isActive: true, createdBy: admin1._id });
    await M.Branch.create({ _id: b3, name: "TEST SBE Branch 3", code: "TSBE3", isActive: true, createdBy: admin1._id });
    const vendor = await M.Vendor.create({ name: "TEST Vendor", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const keyboard = await M.Product.create({ name: "TEST Magic Keyboard", category: "ACCESSORY", isSerialized: false, hsnCode: "8471", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const mouse = await M.Product.create({ name: "TEST Magic Mouse", category: "ACCESSORY", isSerialized: false, hsnCode: "8471", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const customer = await M.Customer.create({ branchId: b1, name: "TEST Customer", mobile: "9000000002", createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    seed = { b1: sid(b1), b2: sid(b2), admin1, admin2, admin3, vendor, keyboard, mouse, customer };

    // Branch 1: 4 keyboards, 2 mice; the mouse batch gets an older-style barcode.
    seed.kb1 = await buy(admin1, keyboard, 4, 1000);
    seed.ms1 = await buy(admin1, mouse, 2, 800);
    seed.legacyBarcode = `LEGACY${RUN_ID}`;
    await M.BatchStock.updateOne({ _id: seed.ms1._id }, { $set: { barcode: seed.legacyBarcode } });

    // 1 keyboard Branch 1 -> Branch 2.
    const t = await ok("create transfer", call(ctl.createTransfer, admin1, { body: {
        destinationBranchId: seed.b2, notes: "test",
        items: [{ productId: sid(keyboard._id), sourceBatches: [{ batchStockId: sid(seed.kb1._id), quantity: 1 }] }],
    } }));
    const transferId = sid(t.data.transfer._id);
    await ok("pack", call(ctl.updateTransferStatus, admin1, { params: { id: transferId }, body: { action: "MARK_PACKED" } }));
    await ok("dispatch", call(ctl.updateTransferStatus, admin1, { params: { id: transferId }, body: { action: "DISPATCH" } }));
    await ok("receive", call(ctl.receiveTransfer, admin2, { params: { id: transferId }, body: {} }));
    seed.kb2 = await M.BatchStock.findOne({ batchId: seed.kb1.batchId, branchId: seed.b2 }).lean();
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

test("setup: one keyboard batch on two branch rows (3 + 1), same barcode", async () => {
    assert.equal((await M.BatchStock.findById(seed.kb1._id).lean()).availableQuantity, 3);
    assert.equal(seed.kb2.availableQuantity, 1);
    assert.equal(seed.kb2.barcode, seed.kb1.barcode);
});

test("scanner selection: each branch gets its own row for the same barcode", async () => {
    const s1 = await ok("Branch 1 scan", scan(seed.admin1, seed.kb1.barcode));
    assert.equal(s1.data.batchAvailableQuantity, 3);
    assert.equal(sid(s1.data.batchId), sid(seed.kb1.batchId));
    const s2 = await ok("Branch 2 scan", scan(seed.admin2, seed.kb1.barcode));
    assert.equal(s2.data.batchAvailableQuantity, 1);
});

test("manual entry: the typed batch number finds the batch even when its barcode differs", async () => {
    assert.notEqual(seed.legacyBarcode, seed.ms1.batchNumber);
    const byNumber = await ok("typed batch number", scan(seed.admin1, seed.ms1.batchNumber));
    assert.equal(sid(byNumber.data.batchId), sid(seed.ms1.batchId));
    assert.equal(byNumber.data.batchAvailableQuantity, 2);
    const lower = await ok("typed in lower case", scan(seed.admin1, seed.ms1.batchNumber.toLowerCase()));
    assert.equal(sid(lower.data.batchId), sid(seed.ms1.batchId));
    const byBarcode = await ok("printed barcode", scan(seed.admin1, seed.legacyBarcode));
    assert.equal(sid(byBarcode.data.batchId), sid(seed.ms1.batchId));
});

test("editing a wrong batch number: the wrong one is refused, the corrected one resolves", async () => {
    const wrong = await scan(seed.admin1, `${seed.kb1.batchNumber}X`);
    assert.equal(wrong.status, 404);
    assert.match(wrong.message || "", /No available product found/);
    const fixed = await ok("corrected batch number", scan(seed.admin1, seed.kb1.batchNumber));
    assert.equal(fixed.data.batchAvailableQuantity, 3);
});

test("branch isolation: other branches never get Branch 1's row", async () => {
    const mouseAtB2 = await scan(seed.admin2, seed.ms1.batchNumber);
    assert.equal(mouseAtB2.status, 404);
    assert.match(mouseAtB2.message || "", /belongs to a different branch/);
    const kbAtB3 = await scan(seed.admin3, seed.kb1.barcode);
    assert.equal(kbAtB3.status, 404);
    assert.match(kbAtB3.message || "", /belongs to a different branch/);
});

test("adding multiple items: a two-line sale at Branch 1 decrements only Branch 1's rows", async () => {
    const rowsBefore = await M.BatchStock.countDocuments({});
    const sale = await call(ctl.createSale, seed.admin1, { body: {
        customerId: sid(seed.customer._id), saleDate: new Date().toISOString(), notes: "regression test",
        handledByUserId: sid(seed.admin1._id), selfie: { key: "test/selfie.jpg", url: "https://example.invalid/selfie.jpg" },
        paymentDetails: [],
        items: [
            { productId: sid(seed.keyboard._id), isSerialized: false, quantity: 2, sellingPrice: 1500, discount: 0,
              batches: [{ batchId: sid(seed.kb1.batchId), batchNumber: seed.kb1.batchNumber, quantity: 2 }] },
            { productId: sid(seed.mouse._id), isSerialized: false, quantity: 1, sellingPrice: 1300, discount: 0,
              batches: [{ batchId: sid(seed.ms1.batchId), batchNumber: seed.ms1.batchNumber, quantity: 1 }] },
        ],
    } });
    assert.equal(sale.status, 201, sale.message);
    assert.equal((await M.BatchStock.findById(seed.kb1._id).lean()).availableQuantity, 1, "Branch 1 keyboards 3 -> 1");
    assert.equal((await M.BatchStock.findById(seed.ms1._id).lean()).availableQuantity, 1, "Branch 1 mice 2 -> 1");
    assert.equal((await M.BatchStock.findById(seed.kb2._id).lean()).availableQuantity, 1, "Branch 2's row untouched");
    assert.equal(await M.BatchStock.countDocuments({}), rowsBefore, "no batch rows added or changed in shape");
    const after = await ok("Branch 1 rescan after sale", scan(seed.admin1, seed.kb1.barcode));
    assert.equal(after.data.batchAvailableQuantity, 1);
});
