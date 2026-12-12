// ============================================================
// Regression test: Sales List "Complimentary Not Given" filter
// (GET /sale?complimentaryStatus=NOT_GIVEN&complimentaryItem=bag[,hub...]).
//
//   npm run test:complimentary-not-given
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Runs getAllSalesController against a NEW, EMPTY local database created for
// this run only:  shopping-app-test-notgiven-<YYYYMMDDHHmmss>
// Refuses to run unless the URI is plain mongodb:// on 127.0.0.1/localhost
// with no database name, and the database does not exist yet. The database
// is left in place afterwards; drop it yourself when done.
//
// Rule under test: an accessory is NOT GIVEN only when items[].complimentary
// stores an explicit `false` on a serialized unit still held by the sale.
// Missing values (legacy sales / accessories added later) are unknown and
// never match. complimentaryPending is never used.
// ============================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

const SERVER_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017";
const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const DB_NAME = `shopping-app-test-notgiven-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-notgiven-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "complimentary-not-given-filter-test-only";

const mongoose = (await import("mongoose")).default;
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

const { ObjectId } = mongoose.Types;
const NONE = { bag: false, hub: false, msOffice: false, case: false, temperGlass: false, cable: false, adapter: false };
const ALL = Object.fromEntries(Object.keys(NONE).map((k) => [k, true]));
let M, getAllSales, admin, staffA;
const ids = {};

const list = async (user, query = {}) => {
    let status = null, json = null;
    const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; } };
    await getAllSales({ user, query: { page: "1", limit: "50", ...query }, params: {}, body: {}, headers: {} }, res);
    return { status, message: json?.message, data: json?.data };
};
const notGiven = (user, items, extra = {}) => list(user, { complimentaryStatus: "NOT_GIVEN", ...(items ? { complimentaryItem: items } : {}), ...extra });
const nums = (r) => r.data.sales.map((s) => s.saleNumber).sort();
const SN = (n) => `TEST-NG-${RUN_ID}-${n}`;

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
        const u = await M.User.create({ name: `TEST ${role}`, email: `${role.toLowerCase()}-ng-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role, branchId, isActive: true });
        return { ...u.toObject(), _id: u._id, id: String(u._id) };
    };
    admin = await mkUser("SUPER_ADMIN", null);
    staffA = await mkUser("STAFF", branchA);
    await M.Branch.create({ _id: branchA, name: "TEST NG A", code: "TSTNGA", isActive: true, createdBy: admin._id });
    await M.Branch.create({ _id: branchB, name: "TEST NG B", code: "TSTNGB", isActive: true, createdBy: admin._id });
    const product = await M.Product.create({ name: "TEST MacBook", category: "LAPTOP", isSerialized: true, hsnCode: "8471", modelNumber: "TEST-NG", isActive: true, createdBy: admin._id, createdByRole: "SUPER_ADMIN" });

    // complimentary: object stored as-is (undefined = field absent)
    const serialLine = (n, complimentary, extra = {}) => {
        const id = new ObjectId();
        ids[n] = id;
        const line = { productId: product._id, productName: "TEST MacBook", isSerialized: true, productSerialId: id, serialNumber: SN(n), quantity: 1, sellingPrice: 50000, finalAmount: 50000, subtotal: 50000, ...extra };
        if (complimentary !== undefined) line.complimentary = complimentary;
        return line;
    };
    const nonSerialLine = (complimentary) => ({ productId: product._id, productName: "TEST Charger", isSerialized: false, productSerialId: null, serialNumber: "", quantity: 2, sellingPrice: 1000, finalAmount: 2000, subtotal: 2000, complimentary });
    const sale = (num, branchId, items, extra = {}) => ({
        _id: new ObjectId(), saleNumber: num, branchId, customerId: new ObjectId(), customerSnapshot: { name: "TEST", mobile: "" },
        saleDate: new Date(), items, totalAmount: items.reduce((t, i) => t + i.finalAmount, 0), paidAmount: 0, pendingAmount: 0,
        paymentStatus: "PAID", status: "COMPLETED", isDeleted: false, createdAt: new Date(), updatedAt: new Date(), ...extra,
    });

    const docs = [
        sale("N-01-NONE-GIVEN", branchA, [serialLine(1, { ...NONE })]),
        sale("N-02-BAG-ONLY", branchA, [serialLine(2, { ...NONE, bag: true })]),
        sale("N-03-BAG-HUB", branchA, [serialLine(3, { ...NONE, bag: true, hub: true })]),
        sale("N-04-NO-FIELD", branchA, [serialLine(4, undefined)]), // before complimentary tracking
        sale("N-05-4-KEYS", branchA, [serialLine(5, { bag: true, hub: true, msOffice: false, case: false })]), // before the 3 later keys
        sale("N-06-MULTI", branchA, [serialLine(6, { ...ALL }), serialLine(7, { ...NONE })]), // only the 2nd unit lacks bag
        sale("N-07-NONSERIAL", branchA, [nonSerialLine({ ...NONE })]),
        sale("N-08-RETURNED", branchA, [serialLine(8, { ...NONE })]), // unit returned below
        sale("N-09-EXCHANGED", branchA, [serialLine(9, { ...NONE }), serialLine(10, { ...NONE, bag: true })]), // unit 9 exchanged
        sale("N-10-OTHER-BRANCH", branchB, [serialLine(11, { ...NONE })]),
        sale("N-11-PENDING-FLAG", branchA, [serialLine(12, { ...ALL }, { complimentaryPending: { ...NONE, bag: true } })]),
    ];
    await M.Sale.collection.insertMany(docs);
    const saleId = (num) => docs.find((d) => d.saleNumber === num)._id;
    await M.SaleReturn.collection.insertOne({ saleId: saleId("N-08-RETURNED"), isDeleted: false, items: [{ productSerialId: ids[8], serialNumber: SN(8) }], createdAt: new Date() });
    await M.SaleExchange.collection.insertOne({ saleId: saleId("N-09-EXCHANGED"), isDeleted: false, oldItem: { productSerialId: ids[9], serialNumber: SN(9) }, createdAt: new Date() });
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

test("Bag NOT GIVEN: held serialized units with complimentary.bag === false", async () => {
    const r = await notGiven(admin, "bag");
    assert.equal(r.status, 200, r.message);
    assert.deepEqual(nums(r), ["N-01-NONE-GIVEN", "N-06-MULTI", "N-10-OTHER-BRANCH"]);
    assert.equal(r.data.pagination.total, 3);
    assert.equal(r.data.filters.complimentaryStatus, "NOT_GIVEN");
    assert.equal(r.data.filters.complimentaryItem, "bag");
});

test("Hub NOT GIVEN", async () => {
    // N-09: exchanged unit 9 ignored, unit 10 (bag given, hub false) still held
    assert.deepEqual(nums(await notGiven(admin, "hub")), ["N-01-NONE-GIVEN", "N-02-BAG-ONLY", "N-06-MULTI", "N-09-EXCHANGED", "N-10-OTHER-BRANCH"]);
});

test("Bag + Hub = OR (at least one selected accessory not given)", async () => {
    const r = await notGiven(admin, "bag,hub");
    assert.deepEqual(nums(r), ["N-01-NONE-GIVEN", "N-02-BAG-ONLY", "N-06-MULTI", "N-09-EXCHANGED", "N-10-OTHER-BRANCH"]);
    assert.equal(r.data.filters.complimentaryItem, "bag,hub");
});

test("given, missing field, non-serialized, returned/exchanged and pending-flag-only never match Bag", async () => {
    const r = nums(await notGiven(admin, "bag"));
    for (const n of ["N-02-BAG-ONLY", "N-03-BAG-HUB", "N-04-NO-FIELD", "N-05-4-KEYS", "N-07-NONSERIAL", "N-08-RETURNED", "N-09-EXCHANGED", "N-11-PENDING-FLAG"]) {
        assert.ok(!r.includes(n), `${n} must not match`);
    }
});

test("legacy missing values are unknown, not 'not given'", async () => {
    // N-05 has only the original 4 keys: adapter/cable/temperGlass missing -> never NOT GIVEN for those
    assert.ok(!nums(await notGiven(admin, "adapter")).includes("N-05-4-KEYS"));
    assert.ok(!nums(await notGiven(admin, "cable,temperGlass")).includes("N-05-4-KEYS"));
    // ...but its explicitly stored false keys do count
    assert.ok(nums(await notGiven(admin, "msOffice")).includes("N-05-4-KEYS"));
    // N-04 has no complimentary at all -> never matches any accessory
    assert.ok(!nums(await notGiven(admin)).includes("N-04-NO-FIELD"));
});

test("no accessory = any accessory not given; no filter = normal list", async () => {
    assert.deepEqual(nums(await notGiven(admin)), ["N-01-NONE-GIVEN", "N-02-BAG-ONLY", "N-03-BAG-HUB", "N-05-4-KEYS", "N-06-MULTI", "N-09-EXCHANGED", "N-10-OTHER-BRANCH"]);
    const plain = await list(admin);
    assert.equal(plain.data.pagination.total, 11);
    assert.equal(plain.data.filters.complimentaryStatus, "ALL");
});

test("branch scope, status, search and pagination still apply", async () => {
    assert.deepEqual(nums(await notGiven(staffA, "bag")), ["N-01-NONE-GIVEN", "N-06-MULTI"], "STAFF: own branch only");
    assert.deepEqual(nums(await notGiven(admin, "bag", { search: SN(7) })), ["N-06-MULTI"]);
    assert.deepEqual(nums(await notGiven(admin, "bag", { status: "CANCELLED" })), []);
    const p1 = await notGiven(admin, "hub", { limit: "2", page: "1" });
    const p3 = await notGiven(admin, "hub", { limit: "2", page: "3" });
    assert.equal(p1.data.pagination.total, 5);
    assert.equal(p1.data.pagination.totalPages, 3);
    assert.equal(p3.data.sales.length, 1);
});

test("invalid accessory rejected; GIVEN and PENDING modes unchanged", async () => {
    assert.equal((await notGiven(admin, "laptop")).status, 400);
    assert.equal((await notGiven(admin, "bag,laptop")).status, 400);
    assert.deepEqual(nums(await list(admin, { complimentaryStatus: "GIVEN", complimentaryItem: "bag" })),
        ["N-02-BAG-ONLY", "N-03-BAG-HUB", "N-05-4-KEYS", "N-06-MULTI", "N-09-EXCHANGED", "N-11-PENDING-FLAG"]);
    assert.deepEqual(nums(await list(admin, { complimentaryStatus: "PENDING", complimentaryItem: "bag" })), []);
});
