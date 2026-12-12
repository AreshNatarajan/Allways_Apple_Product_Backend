// ============================================================
// Regression test: complimentary items marked PENDING (owed, not yet given).
//
//   npm run test:complimentary-pending
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Runs the real controllers against a NEW, EMPTY local database created for
// this run only:  shopping-app-test-comp-<YYYYMMDDHHmmss>
//
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the target database name is exactly shopping-app-test-comp-<14 digits>
//   - that database does not exist yet, and the server is a replica set
// The database is left in place after the run; drop it yourself when done.
//
// Covers: createSale storing complimentaryPending (explicit true only, given
// wins), GET /sale complimentaryStatus / complimentaryItem filter + response
// + stats, unchecked / legacy / cancelled / returned units never pending,
// branch scoping, PATCH /sale/:id/complimentary transitions, validation,
// SaleEditHistory, and that amounts / payment / stock / review status are
// untouched.
// ============================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

const SERVER_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017";
const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const DB_NAME = `shopping-app-test-comp-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-comp-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "complimentary-pending-regression-test-only";

const mongoose = (await import("mongoose")).default;
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

let M, ctl, seed;
const J = (x) => JSON.stringify(x);
const sid = (v) => (v === null || v === undefined ? null : String(v));
const NONE = { bag: false, hub: false, msOffice: false, case: false, temperGlass: false, cable: false, adapter: false };

const call = async (ctrl, user, { body = {}, params = {}, query = {} } = {}) => {
    let status = null, json = null;
    const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; }, send(b) { json = b; return this; } };
    await ctrl({ user, body: JSON.parse(J(body)), params, query, headers: {}, ip: "127.0.0.1" }, res);
    return { status, message: json?.message, data: json?.data };
};
const list = (user, query = {}) => call(ctl.getAllSales, user, { query: { page: "1", limit: "50", ...query } });
const patch = (user, saleId, body) => call(ctl.updateComplimentary, user, { params: { id: sid(saleId) }, body });
const rawSale = (id) => mongoose.connection.db.collection("sales").findOne({ _id: new mongoose.Types.ObjectId(sid(id)) });
const lineOf = async (saleId, serialId) => (await rawSale(saleId)).items.find((i) => sid(i.productSerialId) === sid(serialId));
const moneySnapshot = (s) => J({ totalAmount: s.totalAmount, paidAmount: s.paidAmount, pendingAmount: s.pendingAmount, paymentStatus: s.paymentStatus,
    paymentDetails: s.paymentDetails?.length, totalProfit: s.totalProfit, processStatus: s.processStatus, status: s.status,
    items: s.items.map((i) => [i.finalAmount, i.sellingPrice, i.purchasePrice, i.profit]) });

const SN = (n) => `TEST-COMP-${RUN_ID}-${n}`;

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
        getAllSales: (await imp("controllers/sale/getAllSales.controller.js")).getAllSalesController,
        updateComplimentary: (await imp("controllers/sale/updateSaleComplimentary.controller.js")).updateSaleComplimentaryController,
    };

    const branchId = new mongoose.Types.ObjectId();
    const otherBranchId = new mongoose.Types.ObjectId();
    const mkUser = async (name, role, bId) => {
        const u = await M.User.create({ name, email: `${name.replace(/\W/g, "").toLowerCase()}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role, branchId: bId, isActive: true });
        const o = u.toObject();
        return { ...o, _id: u._id, id: String(u._id) };
    };
    const user = await mkUser("TEST Comp Admin", "BRANCH_ADMIN", branchId);
    const otherUser = await mkUser("TEST Other Staff", "STAFF", otherBranchId);
    await M.Branch.create({ _id: branchId, name: "TEST Comp Branch", code: "TESTCMP", isActive: true, createdBy: user._id });
    await M.Branch.create({ _id: otherBranchId, name: "TEST Other Branch", code: "TESTOTH", isActive: true, createdBy: user._id });
    const vendor = await M.Vendor.create({ name: "TEST Comp Vendor", isActive: true, createdBy: user._id, createdByRole: "BRANCH_ADMIN" });
    const product = await M.Product.create({ name: "TEST MacBook", category: "LAPTOP", isSerialized: true, hsnCode: "8471", modelNumber: "TEST-CMP", isActive: true, createdBy: user._id, createdByRole: "BRANCH_ADMIN" });
    const customer = await M.Customer.create({ branchId, name: "TEST Comp Customer", mobile: "9000000999", createdBy: user._id, createdByRole: "BRANCH_ADMIN" });

    const serialNumbers = [1, 2, 3, 4].map(SN);
    const pr = await call(ctl.createPurchase, user, { body: {
        vendorId: sid(vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "complimentary pending regression test",
        invoiceFile: null, roundOff: false, paidAmount: 4 * 50000, paymentStatus: "PAID",
        paymentDetails: [{ amount: 4 * 50000, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] }],
        items: serialNumbers.map((serialNumber) => ({ productId: sid(product._id), modelNumber: "TEST-CMP", serialNumber, purchasePrice: 50000, sellingPrice: 60000,
            gstApplicable: false, description: { main: "test unit", second: "" }, images: [], notes: "", mdm: false, icloud: false })),
    } });
    assert.equal(pr.status, 201, `purchase setup failed: ${pr.message}`);
    const units = await M.ProductSerial.find({ serialNumber: { $in: serialNumbers } }).lean();
    const unitBySn = Object.fromEntries(units.map((u) => [u.serialNumber, u]));
    seed = { user, otherUser, customer, product, unit: (n) => unitBySn[SN(n)], sales: {} };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

const saleBody = (lines) => ({
    customerId: sid(seed.customer._id),
    saleDate: new Date().toISOString(),
    handledByUserId: sid(seed.user._id),
    selfie: { key: "test/selfie.jpg", url: "https://example.invalid/selfie.jpg" },
    // small part-payment: never more than the payable, whatever GST rule applies
    paymentDetails: [{ amount: 1000, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "" }],
    items: lines.map(({ n, complimentary, complimentaryPending }) => ({
        productId: sid(seed.product._id), productSerialId: sid(seed.unit(n)._id), serialNumber: seed.unit(n).serialNumber,
        sellingPrice: 60000, discount: 0, quantity: 1,
        ...(complimentary ? { complimentary } : {}),
        ...(complimentaryPending ? { complimentaryPending } : {}),
    })),
});
const createSale = async (lines) => {
    const r = await call(ctl.createSale, seed.user, { body: saleBody(lines) });
    assert.equal(r.status, 201, `createSale failed: ${r.message}`);
    const sale = await M.Sale.findOne({ "items.productSerialId": seed.unit(lines[0].n)._id }).lean();
    assert.ok(sale, "created sale not found");
    return sale;
};

test("createSale stores complimentaryPending: explicit true only, given wins, stock/amounts as before", async () => {
    // Sale A: unit 1 has Bag given, Hub + Bag + Case(string) requested as pending; unit 2 has nothing pending.
    const saleA = await createSale([
        { n: 1, complimentary: { bag: true }, complimentaryPending: { hub: true, bag: true, case: "true" } },
        { n: 2, complimentary: { cable: true } },
    ]);
    // Sale B: unit 3, every given box unchecked and no pending sent.
    const saleB = await createSale([{ n: 3 }]);
    seed.sales = { A: saleA._id, B: saleB._id };

    const l1 = await lineOf(saleA._id, seed.unit(1)._id);
    assert.deepEqual(l1.complimentary, { ...NONE, bag: true });
    assert.deepEqual(l1.complimentaryPending, { ...NONE, hub: true }, "bag is given (not pending); string 'true' is ignored");
    assert.deepEqual((await lineOf(saleA._id, seed.unit(2)._id)).complimentaryPending, NONE);
    assert.deepEqual((await lineOf(saleB._id, seed.unit(3)._id)).complimentaryPending, NONE);

    assert.ok(saleA.totalAmount >= 120000, "sale total computed as usual");
    assert.equal(saleA.paidAmount, 1000);
    assert.equal(saleA.paymentStatus, "PARTIAL");
    for (const n of [1, 2, 3]) assert.equal((await M.ProductSerial.findById(seed.unit(n)._id).lean()).status, "SOLD");
});

test("GET /sale complimentaryStatus=PENDING returns only explicitly pending, not-given accessories", async () => {
    const r = await list(seed.user, { complimentaryStatus: "PENDING" });
    assert.equal(r.status, 200, r.message);
    assert.deepEqual(r.data.sales.map((s) => sid(s._id)), [sid(seed.sales.A)]);
    assert.equal(r.data.pagination.total, 1);
    assert.equal(r.data.stats.complimentary.pendingSales, 1);
    assert.equal(r.data.filters.complimentaryStatus, "PENDING");
    const pc = r.data.sales[0].pendingComplimentary;
    assert.equal(pc.length, 1);
    assert.equal(pc[0].productSerialId, sid(seed.unit(1)._id));
    assert.equal(pc[0].serialNumber, SN(1));
    assert.deepEqual(pc[0].pendingItems, ["hub"]);
    assert.deepEqual(pc[0].pendingLabels, ["Hub"]);
});

test("complimentaryItem narrows the filter; invalid values are rejected", async () => {
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", complimentaryItem: "hub" })).data.pagination.total, 1);
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", complimentaryItem: "case" })).data.pagination.total, 0);
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", complimentaryItem: "bag" })).data.pagination.total, 0, "bag was given");
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", complimentaryItem: "case,hub" })).data.pagination.total, 1, "OR: hub matches");
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", complimentaryItem: "case,adapter" })).data.pagination.total, 0);
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", complimentaryItem: "case,hub" })).data.filters.complimentaryItem, "case,hub");
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", complimentaryItem: "laptop" })).status, 400);
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", complimentaryItem: "bag,laptop" })).status, 400);
    // GIVEN became a valid complimentaryStatus (Complimentary Given filter) -
    // an unknown status is still rejected, and so are unknown accessories in GIVEN mode.
    assert.equal((await list(seed.user, { complimentaryStatus: "MAYBE" })).status, 400);
    assert.equal((await list(seed.user, { complimentaryStatus: "GIVEN", complimentaryItem: "laptop" })).status, 400);
    assert.equal((await list(seed.user, { complimentaryStatus: "GIVEN", complimentaryItem: "bag,laptop" })).status, 400);
});

test("unfiltered list keeps working and reports pendingComplimentary per sale", async () => {
    const r = await list(seed.user);
    assert.equal(r.status, 200, r.message);
    assert.equal(r.data.pagination.total, 2);
    const byId = Object.fromEntries(r.data.sales.map((s) => [sid(s._id), s]));
    assert.deepEqual(byId[sid(seed.sales.A)].pendingComplimentary.map((p) => p.pendingItems), [["hub"]]);
    assert.deepEqual(byId[sid(seed.sales.B)].pendingComplimentary, []);
    assert.equal(r.data.stats.complimentary.pendingSales, 1);
    // list items carry the raw flags for the hover preview (serialized lines only)
    const item1 = byId[sid(seed.sales.A)].items.find((i) => sid(i.productSerialId?._id) === sid(seed.unit(1)._id));
    assert.deepEqual(item1.complimentary, { ...NONE, bag: true });
    assert.deepEqual(item1.complimentaryPending, { ...NONE, hub: true });
    // an accessory filter decides which sales match, but pendingComplimentary still lists everything pending
    const narrowed = await list(seed.user, { complimentaryStatus: "PENDING", complimentaryItem: "hub,case" });
    assert.deepEqual(narrowed.data.sales[0].pendingComplimentary.map((p) => p.pendingItems), [["hub"]]);
    // other filters still compose with the new one
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", search: SN(3) })).data.pagination.total, 0);
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", search: SN(1) })).data.pagination.total, 1);
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING", paymentStatus: "UNPAID" })).data.pagination.total, 0);
});

test("other branch never sees this branch's pending sales", async () => {
    const r = await list(seed.otherUser, { complimentaryStatus: "PENDING" });
    assert.equal(r.status, 200, r.message);
    assert.equal(r.data.pagination.total, 0);
});

test("legacy line without the field and an unchecked line are never pending", async () => {
    await mongoose.connection.db.collection("sales").updateOne({ _id: seed.sales.B }, { $unset: { "items.$[].complimentaryPending": "" } });
    assert.equal((await lineOf(seed.sales.B, seed.unit(3)._id)).complimentaryPending, undefined);
    const r = await list(seed.user, { complimentaryStatus: "PENDING" });
    assert.deepEqual(r.data.sales.map((s) => sid(s._id)), [sid(seed.sales.A)]);
});

test("PATCH validation: bad body, unknown unit, wrong sale", async () => {
    assert.equal((await patch(seed.user, seed.sales.A, { productSerialId: sid(seed.unit(1)._id) })).status, 400);
    assert.equal((await patch(seed.user, seed.sales.A, { productSerialId: sid(seed.unit(1)._id), given: ["hub"], pending: ["hub"] })).status, 400);
    assert.equal((await patch(seed.user, seed.sales.A, { productSerialId: sid(seed.unit(1)._id), given: ["laptop"] })).status, 400);
    assert.equal((await patch(seed.user, seed.sales.A, { productSerialId: "nope", given: ["hub"] })).status, 400);
    assert.equal((await patch(seed.user, seed.sales.A, { productSerialId: sid(seed.unit(3)._id), given: ["hub"] })).status, 404, "unit 3 belongs to sale B");
    assert.equal((await patch(seed.user, new mongoose.Types.ObjectId(), { productSerialId: sid(seed.unit(1)._id), given: ["hub"] })).status, 404);
});

test("PATCH given clears pending, logs history, touches nothing else", async () => {
    const before = await rawSale(seed.sales.A);
    const r = await patch(seed.user, seed.sales.A, { productSerialId: sid(seed.unit(1)._id), given: ["hub"] });
    assert.equal(r.status, 200, r.message);
    assert.deepEqual(r.data.pendingItems, []);
    assert.deepEqual(r.data.complimentary, { ...NONE, bag: true, hub: true });
    const after = await rawSale(seed.sales.A);
    assert.equal(moneySnapshot(after), moneySnapshot(before), "amounts / payment / profit / review status unchanged");
    assert.deepEqual((await lineOf(seed.sales.A, seed.unit(2)._id)).complimentary, { ...NONE, cable: true }, "other line untouched");
    const hist = await M.SaleEditHistory.find({ saleId: seed.sales.A }).lean();
    assert.equal(hist.length, 1);
    assert.equal(hist[0].changes[0].oldValue, "Given: Bag · Pending: Hub");
    assert.equal(hist[0].changes[0].newValue, "Given: Bag, Hub");
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING" })).data.pagination.total, 0);

    // same request again = no change, no extra history
    const again = await patch(seed.user, seed.sales.A, { productSerialId: sid(seed.unit(1)._id), given: ["hub"] });
    assert.equal(again.status, 200);
    assert.equal(again.data.changed, false);
    assert.equal(await M.SaleEditHistory.countDocuments({ saleId: seed.sales.A }), 1);
});

test("PATCH pending marks an accessory owed (e.g. on an older sale); notApplicable clears it", async () => {
    let r = await patch(seed.user, seed.sales.A, { productSerialId: sid(seed.unit(2)._id), pending: ["case", "adapter"] });
    assert.equal(r.status, 200, r.message);
    assert.deepEqual(r.data.pendingItems, ["case", "adapter"]);
    const l = await list(seed.user, { complimentaryStatus: "PENDING" });
    assert.deepEqual(l.data.sales[0].pendingComplimentary.map((p) => [p.serialNumber, p.pendingItems]), [[SN(2), ["case", "adapter"]]]);

    r = await patch(seed.user, seed.sales.A, { productSerialId: sid(seed.unit(2)._id), notApplicable: ["adapter"] });
    assert.deepEqual(r.data.pendingItems, ["case"]);
    assert.deepEqual(r.data.complimentary, { ...NONE, cable: true });
});

test("a returned / exchanged unit's pending accessories drop out and can no longer be changed", async () => {
    // Minimal SaleReturn record for unit 2 (written straight to the test DB -
    // only the fields the pending lookup reads).
    await mongoose.connection.db.collection("salereturns").insertOne({
        saleId: seed.sales.A, isDeleted: false, items: [{ productSerialId: seed.unit(2)._id, serialNumber: SN(2) }], createdAt: new Date(),
    });
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING" })).data.pagination.total, 0);
    const listed = (await list(seed.user)).data.sales.find((s) => sid(s._id) === sid(seed.sales.A));
    assert.deepEqual(listed.pendingComplimentary, []);
    assert.equal((await list(seed.user)).data.stats.complimentary.pendingSales, 0);
    const r = await patch(seed.user, seed.sales.A, { productSerialId: sid(seed.unit(2)._id), given: ["case"] });
    assert.equal(r.status, 400);
    assert.match(r.message, /returned or exchanged/);
});

test("a cancelled sale is never pending and cannot be updated", async () => {
    const saleC = await createSale([{ n: 4, complimentaryPending: { msOffice: true } }]);
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING" })).data.pagination.total, 1);
    await mongoose.connection.db.collection("sales").updateOne({ _id: saleC._id }, { $set: { status: "CANCELLED" } });
    assert.equal((await list(seed.user, { complimentaryStatus: "PENDING" })).data.pagination.total, 0);
    const r = await patch(seed.user, saleC._id, { productSerialId: sid(seed.unit(4)._id), given: ["msOffice"] });
    assert.equal(r.status, 400);
});
