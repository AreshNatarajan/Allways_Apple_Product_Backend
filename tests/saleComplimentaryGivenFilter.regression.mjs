// ============================================================
// Regression test: Sales List "Complimentary Given" filter
// (GET /sale?complimentaryStatus=GIVEN&complimentaryItem=bag[,hub...]).
//
//   npm run test:complimentary-given
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Runs getAllSalesController against a NEW, EMPTY local database created for
// this run only:  shopping-app-test-given-<YYYYMMDDHHmmss>
// Refuses to run unless the URI is plain mongodb:// on 127.0.0.1/localhost
// with no database name, and the database does not exist yet. The database
// is left in place afterwards; drop it yourself when done.
//
// Sales are inserted straight into the test DB with exactly the stored shapes
// being tested (incl. a legacy line with no `complimentary` field and a
// non-serialized line carrying complimentary flags), since only the list
// filter is under test.
// ============================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

const SERVER_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017";
const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const DB_NAME = `shopping-app-test-given-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-given-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "complimentary-given-filter-test-only";

const mongoose = (await import("mongoose")).default;
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

const { ObjectId } = mongoose.Types;
const NONE = { bag: false, hub: false, msOffice: false, case: false, temperGlass: false, cable: false, adapter: false };
let M, getAllSales, admin, staffA;
const ids = {};

const list = async (user, query = {}) => {
    let status = null, json = null;
    const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; } };
    await getAllSales({ user, query: { page: "1", limit: "50", ...query }, params: {}, body: {}, headers: {} }, res);
    return { status, message: json?.message, data: json?.data };
};
const given = (user, items, extra = {}) => list(user, { complimentaryStatus: "GIVEN", complimentaryItem: items, ...extra });
const nums = (r) => r.data.sales.map((s) => s.saleNumber).sort();
const SN = (n) => `TEST-GIVEN-${RUN_ID}-${n}`;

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
    getAllSales = (await imp("controllers/sale/getAllSales.controller.js")).getAllSalesController;

    const branchA = new ObjectId();
    const branchB = new ObjectId();
    const mkUser = async (role, branchId) => {
        const u = await M.User.create({ name: `TEST ${role}`, email: `${role.toLowerCase()}-given-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role, branchId, isActive: true });
        return { ...u.toObject(), _id: u._id, id: String(u._id) };
    };
    admin = await mkUser("SUPER_ADMIN", null);
    staffA = await mkUser("STAFF", branchA);
    await M.Branch.create({ _id: branchA, name: "TEST Given A", code: "TSTGVA", isActive: true, createdBy: admin._id });
    await M.Branch.create({ _id: branchB, name: "TEST Given B", code: "TSTGVB", isActive: true, createdBy: admin._id });
    const product = await M.Product.create({ name: "TEST MacBook", category: "LAPTOP", isSerialized: true, hsnCode: "8471", modelNumber: "TEST-GV", isActive: true, createdBy: admin._id, createdByRole: "SUPER_ADMIN" });

    const serialLine = (n, complimentary) => {
        const id = new ObjectId();
        ids[n] = id;
        const line = { productId: product._id, productName: "TEST MacBook", isSerialized: true, productSerialId: id, serialNumber: SN(n), quantity: 1, sellingPrice: 50000, finalAmount: 50000, subtotal: 50000 };
        if (complimentary !== undefined) line.complimentary = { ...NONE, ...complimentary };
        return line;
    };
    const nonSerialLine = (complimentary) => ({ productId: product._id, productName: "TEST Charger", isSerialized: false, productSerialId: null, serialNumber: "", quantity: 2, sellingPrice: 1000, finalAmount: 2000, subtotal: 2000, complimentary: { ...NONE, ...complimentary } });
    const sale = (num, branchId, items, extra = {}) => ({
        _id: new ObjectId(), saleNumber: num, branchId, customerId: new ObjectId(), customerSnapshot: { name: "TEST", mobile: "" },
        saleDate: new Date(), items, totalAmount: items.reduce((t, i) => t + i.finalAmount, 0), paidAmount: 0, pendingAmount: 0,
        paymentStatus: "PAID", status: "COMPLETED", isDeleted: false, createdAt: new Date(), updatedAt: new Date(), ...extra,
    });

    const docs = [
        sale("G-01-BAG-TRUE", branchA, [serialLine(1, { bag: true, hub: true })]),
        sale("G-02-BAG-FALSE", branchA, [serialLine(2, { case: true })]),
        sale("G-03-NO-FIELD", branchA, [serialLine(3, undefined)]), // legacy: no complimentary field
        sale("G-04-MULTI", branchA, [serialLine(4, {}), serialLine(5, { bag: true })]), // only 2nd unit has bag
        sale("G-05-NONSERIAL", branchA, [nonSerialLine({ bag: true })]), // flags on a non-serialized line
        sale("G-06-PENDING-ONLY", branchA, [{ ...serialLine(6, {}), complimentaryPending: { ...NONE, bag: true } }]),
        sale("G-07-OTHER-BRANCH", branchB, [serialLine(7, { bag: true })]),
        sale("G-08-RETURNED", branchA, [serialLine(8, { bag: true })]), // unit returned below
        sale("G-09-EXCHANGED", branchA, [serialLine(9, { adapter: true }), serialLine(10, { adapter: true })]), // one unit exchanged
        sale("G-10-CANCELLED", branchA, [serialLine(11, { bag: true })], { status: "CANCELLED" }),
    ];
    await M.Sale.collection.insertMany(docs);
    const saleId = (num) => docs.find((d) => d.saleNumber === num)._id;
    await M.SaleReturn.collection.insertOne({ saleId: saleId("G-08-RETURNED"), isDeleted: false, items: [{ productSerialId: ids[8], serialNumber: SN(8) }], createdAt: new Date() });
    await M.SaleExchange.collection.insertOne({ saleId: saleId("G-09-EXCHANGED"), isDeleted: false, oldItem: { productSerialId: ids[9], serialNumber: SN(9) }, createdAt: new Date() });
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

test("Bag: only sales with a held serialized unit whose complimentary.bag === true", async () => {
    const r = await given(admin, "bag");
    assert.equal(r.status, 200, r.message);
    // true (01), multiple items - only 2nd has it (04, listed once), other branch (07, SUPER_ADMIN all branches), cancelled (10 - status not forced)
    assert.deepEqual(nums(r), ["G-01-BAG-TRUE", "G-04-MULTI", "G-07-OTHER-BRANCH", "G-10-CANCELLED"]);
    assert.equal(r.data.pagination.total, 4);
    assert.equal(r.data.filters.complimentaryStatus, "GIVEN");
    assert.equal(r.data.filters.complimentaryItem, "bag");
});

test("false, missing complimentary field, non-serialized flags and pending-only never match", async () => {
    const r = await given(admin, "bag");
    for (const n of ["G-02-BAG-FALSE", "G-03-NO-FIELD", "G-05-NONSERIAL", "G-06-PENDING-ONLY"]) assert.ok(!nums(r).includes(n), `${n} must not match`);
});

test("returned / exchanged units don't count; a sale still holding another given unit does", async () => {
    assert.ok(!nums(await given(admin, "bag")).includes("G-08-RETURNED"));
    assert.deepEqual(nums(await given(admin, "adapter")), ["G-09-EXCHANGED"], "unit 10 is still held");
});

test("several accessories = OR", async () => {
    assert.deepEqual(nums(await given(admin, "case,hub")), ["G-01-BAG-TRUE", "G-02-BAG-FALSE"]);
    assert.deepEqual(nums(await given(admin, "msOffice,temperGlass")), []);
    assert.equal((await given(admin, "case,hub")).data.filters.complimentaryItem, "case,hub");
});

test("no complimentaryItem = any accessory given", async () => {
    const r = await list(admin, { complimentaryStatus: "GIVEN" });
    assert.deepEqual(nums(r), ["G-01-BAG-TRUE", "G-02-BAG-FALSE", "G-04-MULTI", "G-07-OTHER-BRANCH", "G-09-EXCHANGED", "G-10-CANCELLED"]);
});

test("invalid values rejected", async () => {
    assert.equal((await given(admin, "laptop")).status, 400);
    assert.equal((await given(admin, "bag,laptop")).status, 400);
    assert.equal((await list(admin, { complimentaryStatus: "MAYBE" })).status, 400);
});

test("branch scope, status, search and pagination still apply", async () => {
    assert.deepEqual(nums(await given(staffA, "bag")), ["G-01-BAG-TRUE", "G-04-MULTI", "G-10-CANCELLED"], "STAFF: own branch only");
    assert.deepEqual(nums(await given(admin, "bag", { status: "COMPLETED" })), ["G-01-BAG-TRUE", "G-04-MULTI", "G-07-OTHER-BRANCH"]);
    assert.deepEqual(nums(await given(admin, "bag", { search: SN(5) })), ["G-04-MULTI"]);
    const p1 = await given(admin, "bag", { limit: "3", page: "1" });
    const p2 = await given(admin, "bag", { limit: "3", page: "2" });
    assert.equal(p1.data.pagination.total, 4);
    assert.equal(p1.data.pagination.totalPages, 2);
    assert.equal(p1.data.sales.length + p2.data.sales.length, 4);
});

test("PENDING mode unchanged (backward compatible)", async () => {
    const r = await list(admin, { complimentaryStatus: "PENDING", complimentaryItem: "bag" });
    assert.equal(r.status, 200, r.message);
    assert.deepEqual(nums(r), ["G-06-PENDING-ONLY"]);
    assert.equal(r.data.filters.complimentaryStatus, "PENDING");
});

test("unfiltered list unchanged", async () => {
    const r = await list(admin);
    assert.equal(r.data.pagination.total, 10);
    assert.equal(r.data.filters.complimentaryStatus, "ALL");
});
