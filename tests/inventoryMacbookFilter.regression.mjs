// ============================================================
// Regression test: Inventory List "MacBook Air / MacBook Pro" filter.
//
//   npm run test:inventory-macbook-filter
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Runs getSerializedInventoryController against a NEW, EMPTY local database
// created for this run only:  shopping-app-test-macbook-<YYYYMMDDHHmmss>
// Refuses to run unless the URI is plain mongodb:// on 127.0.0.1/localhost
// with no database name, and the database does not exist yet. The database
// is left in place afterwards; drop it yourself when done.
//
// Units are inserted straight into the test DB (no purchase flow needed -
// only ProductSerial / Product are read by this controller's filter).
// ============================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

const SERVER_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017";
const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const DB_NAME = `shopping-app-test-macbook-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-macbook-\d{14}$/;
const FORBIDDEN_DB_PARTS = ["profit-analysis", "dev-copy", "development", "production", "prod"];

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, "..", "src");
const imp = (rel) => import(pathToFileURL(path.join(src, rel)).href);

(() => {
    if (!SERVER_URI.startsWith("mongodb://")) throw new Error("Refusing: only plain mongodb:// local URIs are allowed");
    const u = new URL(SERVER_URI);
    if (!["127.0.0.1", "localhost"].includes(u.hostname)) throw new Error(`Refusing: host must be 127.0.0.1 or localhost (got ${u.hostname})`);
    if (u.username || u.password) throw new Error("Refusing: credentials in TEST_MONGO_URI are not expected");
    if (u.pathname && u.pathname !== "/") throw new Error("Refusing: TEST_MONGO_URI must not name a database");
    if (!DB_NAME_RULE.test(DB_NAME) || FORBIDDEN_DB_PARTS.some((p) => DB_NAME.includes(p))) throw new Error(`Refusing: unexpected database name ${DB_NAME}`);
})();

process.env.MONGO_URI = `${SERVER_URI.replace(/\/$/, "")}/${DB_NAME}`;
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "inventory-macbook-filter-test-only";

const mongoose = (await import("mongoose")).default;
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

let M, getSerialized, admin, staff;
const call = async (user, query = {}) => {
    let status = null, json = null;
    const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; } };
    await getSerialized({ user, query: { page: "1", limit: "50", ...query }, params: {}, body: {}, headers: {} }, res);
    return { status, message: json?.message, data: json?.data };
};
const serials = (r) => r.data.inventory.map((i) => i.serialNumber).sort();

before(async () => {
    await mongoose.connect(SERVER_URI, { dbName: DB_NAME, serverSelectionTimeoutMS: 5000 });
    const conn = mongoose.connection;
    assert.equal(conn.db.databaseName, DB_NAME);
    assert.ok(["127.0.0.1", "localhost"].includes(conn.host));
    const { databases } = await conn.db.admin().command({ listDatabases: 1, nameOnly: true });
    assert.ok(!databases.some((d) => d.name === DB_NAME), `${DB_NAME} already exists - refusing to reuse it`);

    for (const f of fs.readdirSync(path.join(src, "models")).filter((f) => f.endsWith(".js"))) await imp(`models/${f}`);
    M = mongoose.models;
    for (const m of Object.values(M)) await m.createCollection().catch((e) => { if (e?.code !== 48) throw e; });
    getSerialized = (await imp("controllers/inventory/getSerializedInventory.controller.js")).getSerializedInventoryController;

    const branchA = new mongoose.Types.ObjectId();
    const branchB = new mongoose.Types.ObjectId();
    const mkUser = async (role, branchId) => {
        const u = await M.User.create({ name: `TEST ${role}`, email: `${role.toLowerCase()}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role, branchId, isActive: true });
        return { ...u.toObject(), _id: u._id, id: String(u._id) };
    };
    admin = await mkUser("SUPER_ADMIN", null);
    staff = await mkUser("STAFF", branchA);
    await M.Branch.create({ _id: branchA, name: "TEST Branch A", code: "TSTMBA", isActive: true, createdBy: admin._id });
    await M.Branch.create({ _id: branchB, name: "TEST Branch B", code: "TSTMBB", isActive: true, createdBy: admin._id });
    // Product names deliberately say the OPPOSITE of the description, to
    // prove the filter reads the unit's Main Description, not the name.
    const laptop = await M.Product.create({ name: "TEST MacBook Pro product", category: "LAPTOP", isSerialized: true, hsnCode: "8471", modelNumber: "TEST-MB", isActive: true, createdBy: admin._id, createdByRole: "SUPER_ADMIN" });
    const phone = await M.Product.create({ name: "TEST iPhone", category: "MOBILE", isSerialized: true, hsnCode: "8517", modelNumber: "TEST-IP", isActive: true, createdBy: admin._id, createdByRole: "SUPER_ADMIN" });

    const units = [
        ["MB-AIR-1", laptop, "Macbook Air M1/8GB/256GB 13\"", branchA, 60000],
        ["MB-AIR-2", laptop, "MACBOOK AIR M2 16/512", branchB, 80000],
        ["MB-AIR-3", laptop, "Mac Book Air 2017", branchA, 30000],
        ["MB-PRO-1", laptop, "MacBook Pro i9/32GB/1TB", branchA, 150000],
        ["MB-PRO-2", laptop, "mac-book pro 14 M3", branchB, 170000],
        ["MB-NONE", laptop, "", branchA, 50000],
        ["PH-PRO", phone, "iPhone 15 Pro 256GB", branchA, 90000],
        ["PH-AIR", phone, "iPad Air like new", branchA, 40000],
    ];
    await M.ProductSerial.collection.insertMany(units.map(([sn, product, main, branch, price], i) => ({
        productId: product._id, serialNumber: `${sn}-${RUN_ID}`, status: "AVAILABLE", currentBranchId: branch,
        description: { main, second: "" }, sellingPrice: price, purchasePrice: price - 10000, isDeleted: false, isCurrentRecord: true,
        createdAt: new Date(Date.now() - i * 60000), updatedAt: new Date(),
    })));
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

const SN = (s) => `${s}-${RUN_ID}`;

test("All (no macbookType / ALL) returns every unit", async () => {
    assert.equal((await call(admin)).data.pagination.total, 8);
    const r = await call(admin, { macbookType: "ALL" });
    assert.equal(r.status, 200, r.message);
    assert.equal(r.data.pagination.total, 8);
    assert.equal(r.data.filters.macbookType, "ALL");
});

test("AIR matches only units whose Main Description says MacBook Air (any case / spacing)", async () => {
    const r = await call(admin, { macbookType: "AIR" });
    assert.equal(r.status, 200, r.message);
    assert.deepEqual(serials(r), [SN("MB-AIR-1"), SN("MB-AIR-2"), SN("MB-AIR-3")].sort());
    assert.equal(r.data.filters.macbookType, "AIR");
});

test("PRO matches only MacBook Pro descriptions - not iPhone Pro, not the product name", async () => {
    const r = await call(admin, { macbookType: "PRO" });
    assert.deepEqual(serials(r), [SN("MB-PRO-1"), SN("MB-PRO-2")].sort());
});

test("lowercase value accepted, invalid value rejected", async () => {
    assert.equal((await call(admin, { macbookType: "air" })).data.pagination.total, 3);
    assert.equal((await call(admin, { macbookType: "MAX" })).status, 400);
});

test("pagination and other filters still apply", async () => {
    const p1 = await call(admin, { macbookType: "AIR", limit: "2", page: "1" });
    const p2 = await call(admin, { macbookType: "AIR", limit: "2", page: "2" });
    assert.equal(p1.data.pagination.total, 3);
    assert.equal(p1.data.pagination.totalPages, 2);
    assert.equal(p1.data.inventory.length, 2);
    assert.equal(p2.data.inventory.length, 1);
    assert.equal((await call(admin, { macbookType: "AIR", maxPrice: "60000" })).data.pagination.total, 2);
    assert.equal((await call(admin, { macbookType: "PRO", search: "PRO-2" })).data.pagination.total, 1);
    assert.equal((await call(admin, { macbookType: "AIR", sortBy: "sellingPrice", sortOrder: "asc" })).data.inventory[0].serialNumber, SN("MB-AIR-3"));
    assert.equal((await call(admin, { macbookType: "AIR", sortBy: "productName", sortOrder: "asc" })).data.pagination.total, 3, "in-memory sort path");
});

test("branch scoping is preserved", async () => {
    const r = await call(staff, { macbookType: "AIR" });
    assert.equal(r.status, 200, r.message);
    assert.deepEqual(serials(r), [SN("MB-AIR-1"), SN("MB-AIR-3")].sort(), "STAFF sees only branch A by default");
});
