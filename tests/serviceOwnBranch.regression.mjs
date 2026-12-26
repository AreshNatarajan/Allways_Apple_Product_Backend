// ============================================================
// Regression test: Own Branch Service ("Send to Own Service").
//
//   npm run test:service-own-branch
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Real createService / updateServiceStatus / list / detail controllers
// against a disposable database. Covers:
//   1  new ticket (central branch configured) waits as PENDING, central pre-assigned
//   2  a ticket created AT the central branch starts PENDING and the same-branch
//      cascade sets SERVICE_BRANCH in the same transaction (workflow unchanged)
//   3  Own Service INVENTORY lifecycle, REPAIRED: origin branch runs every step,
//      shipping steps automatic, unit held then released at the origin, no Transfer
//   4  Own Service INVENTORY, UNABLE + Keep Unavailable -> DAMAGED (SVC-001 rule)
//   5  Own Service customer ticket completes with Customer Received, no stock touched
//   6  the central branch can't list, open, read the timeline of, or act on an Own Service ticket
//   7  no switching: own -> central, central -> own, twice, manual shipping steps
//   8  permissions: no service.manage, other branch -> 403; STAFF may choose Own Service
//   9  no central branch configured: create works, Own Service works, Send to Service
//      Branch is refused with nothing changed, and works once a central branch exists
//  10  cancel: PENDING (no central) and Own Service at Received both release the hold
//  11  a ticket saved before routes existed (no serviceRoute) still runs the central flow
//  12  Service list Route filter (All / Pending / Service Branch / Own Service) + stats
//
// Runs against a NEW, EMPTY local database:  shopping-app-test-svcown-<14 digits>
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the database name is exactly shopping-app-test-svcown-<14 digits>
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
const DB_NAME = `shopping-app-test-svcown-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-svcown-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "service-own-branch-regression-test-only";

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
const unit = (id) => M.ProductSerial.findById(id).lean();
const ticket = (id) => M.Service.findById(id).lean();
const history = (serviceId) => M.ServiceHistory.find({ serviceId }).sort({ _id: 1 }).lean();
const act = (user, serviceId, body) => call(ctl.updateServiceStatus, user, { params: { id: serviceId }, body });
const ok = async (user, serviceId, body) => {
    const r = await act(user, serviceId, body);
    assert.equal(r.status, 200, `${body.action}: ${r.message}`);
    return r;
};
const refused = async (user, serviceId, body, status, pattern) => {
    const before = await ticket(serviceId);
    const beforeHistory = (await history(serviceId)).length;
    const r = await act(user, serviceId, body);
    assert.equal(r.status, status, `${body.action} must be refused with ${status} (got ${r.status}: ${r.message})`);
    if (pattern) assert.match(r.message || "", pattern);
    const after = await ticket(serviceId);
    assert.equal(after.status, before.status, "status unchanged");
    assert.equal(after.serviceRoute, before.serviceRoute, "route unchanged");
    assert.equal(sid(after.serviceBranchId), sid(before.serviceBranchId), "service branch unchanged");
    assert.equal((await history(serviceId)).length, beforeHistory, "no history written");
    return r;
};
const setCentral = (on) => M.Branch.updateOne({ _id: seed.centralBranchId }, { $set: { isServiceBranch: on } });

const SN_BASE = `TEST-OWN-${RUN_ID}`;
let seq = 0;
const nextSn = () => `${SN_BASE}-${++seq}`;

const buy = async (buyer, price = 30000) => {
    const sn = nextSn();
    const body = {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "own branch service regression test",
        invoiceFile: null, roundOff: false, paidAmount: price, paymentStatus: "PAID",
        paymentDetails: [{ amount: price, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] }],
        items: [{ productId: sid(seed.product._id), modelNumber: "TEST-OWN", serialNumber: sn, purchasePrice: price, sellingPrice: price + 5000, gstApplicable: false,
            description: { main: "test unit", second: "" }, images: [], notes: "", mdm: false, icloud: false }],
    };
    const r = await call(ctl.createPurchase, buyer, { body });
    assert.equal(r.status, 201, r.message);
    const s = await M.ProductSerial.findOne({ serialNumber: sn, purchaseId: r.data.purchase._id }).lean();
    assert.equal(s?.status, "AVAILABLE");
    return { id: sid(s._id), sn };
};
const createInventoryTicket = async (creator, u) => {
    const r = await call(ctl.createService, creator, {
        body: { serviceType: "INVENTORY", items: [{ productId: sid(seed.product._id), productSerialId: u.id, issueDescription: "regression test: no display" }] },
    });
    assert.equal(r.status, 200, r.message);
    assert.equal((await unit(u.id)).status, "IN_SERVICE");
    return sid(r.data.service._id);
};
let custSeq = 0;
const createCustomerTicket = async (creator) => {
    const r = await call(ctl.createService, creator, {
        body: {
            serviceType: "NEW_CUSTOMER", customer: { name: `TEST Own Customer ${++custSeq}` },
            items: [{ productId: sid(seed.product._id), serialNumberText: `${SN_BASE}-C${custSeq}`, issueDescription: "battery" }],
        },
    });
    assert.equal(r.status, 200, r.message);
    return sid(r.data.service._id);
};
const listIds = async (user, query = {}) => {
    const r = await call(ctl.getAllServices, user, { query: { page: 1, limit: 500, ...query } });
    assert.equal(r.status, 200, r.message);
    return { ids: new Set(r.data.services.map((s) => sid(s._id))), data: r.data };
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
    await M.ProductSerial.createIndexes();

    ctl = {
        createPurchase: (await imp("controllers/purchase/createPurchase.controller.js")).createPurchaseController,
        createService: (await imp("controllers/service/createService.controller.js")).createServiceController,
        updateServiceStatus: (await imp("controllers/service/updateServiceStatus.controller.js")).updateServiceStatusController,
        getServiceById: (await imp("controllers/service/getServiceById.controller.js")).getServiceByIdController,
        getServiceHistory: (await imp("controllers/service/getServiceHistoryById.controller.js")).getServiceHistoryByIdController,
        getAllServices: (await imp("controllers/service/getAllServices.controller.js")).getAllServicesController,
    };

    const originBranchId = new mongoose.Types.ObjectId();
    const otherBranchId = new mongoose.Types.ObjectId();
    const centralBranchId = new mongoose.Types.ObjectId();
    const mkUser = async (name, role, branchId, permissions) => {
        const doc = await M.User.create({ name, email: `${name.toLowerCase().replace(/\W+/g, "-")}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role, branchId, isActive: true, permissions });
        return { ...doc.toObject(), _id: doc._id, id: String(doc._id), permissions };
    };
    const originAdmin = await mkUser("TEST Own Origin Admin", "BRANCH_ADMIN", originBranchId, { "service.create": true, "service.manage": true });
    const originStaff = await mkUser("TEST Own Origin Staff", "STAFF", originBranchId, { "service.create": true, "service.manage": true });
    const originNoManage = await mkUser("TEST Own Origin NoManage", "STAFF", originBranchId, { "service.create": true });
    const otherAdmin = await mkUser("TEST Own Other Admin", "BRANCH_ADMIN", otherBranchId, { "service.create": true, "service.manage": true });
    const centralAdmin = await mkUser("TEST Own Central Admin", "BRANCH_ADMIN", centralBranchId, { "service.create": true, "service.manage": true });
    const superAdmin = { _id: new mongoose.Types.ObjectId(), name: "TEST Own Super Admin", role: "SUPER_ADMIN", branchId: null, permissions: {} };

    await M.Branch.create({ _id: originBranchId, name: "TEST Own Origin Branch", code: "TOWNO", isActive: true, createdBy: originAdmin._id });
    await M.Branch.create({ _id: otherBranchId, name: "TEST Own Other Branch", code: "TOWNX", isActive: true, createdBy: originAdmin._id });
    await M.Branch.create({ _id: centralBranchId, name: "TEST Own Central Branch", code: "TOWNC", isActive: true, isServiceBranch: true, createdBy: originAdmin._id });
    const vendor = await M.Vendor.create({ name: "TEST Own Vendor", isActive: true, createdBy: originAdmin._id, createdByRole: "BRANCH_ADMIN" });
    const serviceVendor = await M.ServiceVendor.create({ name: `TEST Own Service Vendor ${RUN_ID}`, isActive: true, createdBy: originAdmin._id, createdByRole: "BRANCH_ADMIN" });
    const product = await M.Product.create({ name: "TEST Own MacBook", category: "MOBILE", isSerialized: true, hsnCode: "8471", modelNumber: "TEST-OWN", isActive: true, createdBy: originAdmin._id, createdByRole: "BRANCH_ADMIN" });

    seed = {
        originBranchId: sid(originBranchId), centralBranchId: sid(centralBranchId), originBranchName: "TEST Own Origin Branch",
        originAdmin, originStaff, originNoManage, otherAdmin, centralAdmin, superAdmin, vendor, serviceVendor, product, ids: {},
    };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

test("1. a new ticket (central branch configured) waits as PENDING with the central branch pre-assigned", async () => {
    const id = await createCustomerTicket(seed.originAdmin);
    const t = await ticket(id);
    assert.equal(t.status, "CUSTOMER_RECEIVED");
    assert.equal(t.serviceRoute, "PENDING");
    assert.equal(sid(t.serviceBranchId), seed.centralBranchId, "central branch pre-assigned as before");
    assert.equal(t.serviceRouteSetBy, null);
    seed.ids.pendingCentral = id;
});

test("2. a ticket created AT the central branch: PENDING -> SERVICE_BRANCH by the cascade, straight to Service Branch Received", async () => {
    const id = await createCustomerTicket(seed.centralAdmin);
    const t = await ticket(id);
    assert.equal(t.serviceRoute, "SERVICE_BRANCH", "route resolved by the same-branch cascade");
    assert.equal(sid(t.serviceRouteSetBy), sid(seed.centralAdmin._id), "route set by the creator");
    assert.equal(t.serviceRouteSetByName, seed.centralAdmin.name);
    assert.ok(t.serviceRouteSetAt, "route set time recorded");
    assert.equal(t.status, "SERVICE_BRANCH_RECEIVED");
    assert.equal(sid(t.serviceBranchId), seed.centralBranchId);
    const h = await history(id);
    assert.deepEqual(h.map((x) => x.action), ["CREATED", "SENT_TO_SERVICE_BRANCH", "SERVICE_BRANCH_RECEIVED"]);
    assert.equal(h[0].toStatus, "CUSTOMER_RECEIVED", "created at CUSTOMER_RECEIVED like every ticket");
    assert.match(h[1].notes, /route set to Service Branch automatically/, "route selection recorded in the history");
    assert.match(h[2].notes, /^Origin branch is the Service branch - received automatically/);
    // No choice is offered or possible afterwards.
    await refused(seed.centralAdmin, id, { action: "SEND_TO_OWN_SERVICE" }, 400);
    await refused(seed.centralAdmin, id, { action: "SEND_TO_SERVICE_BRANCH" }, 400);
    seed.ids.centralOrigin = id;
});

test("3. Own Service INVENTORY, REPAIRED: the origin branch runs the whole vendor workflow, nothing is shipped", async () => {
    const transfersBefore = await M.Transfer.countDocuments({});
    const u = await buy(seed.originAdmin);
    const id = await createInventoryTicket(seed.originAdmin, u);
    assert.equal((await ticket(id)).serviceRoute, "PENDING");

    await ok(seed.originStaff, id, { action: "SEND_TO_OWN_SERVICE", notes: "bench repair here" });
    let t = await ticket(id);
    assert.equal(t.serviceRoute, "OWN_BRANCH");
    assert.equal(t.status, "SERVICE_BRANCH_RECEIVED", "receive step completed automatically");
    assert.equal(sid(t.serviceBranchId), seed.originBranchId);
    assert.equal(t.serviceBranchName, seed.originBranchName);
    assert.equal(sid(t.serviceRouteSetBy), sid(seed.originStaff._id));
    assert.ok(t.serviceRouteSetAt);
    const h = await history(id);
    assert.deepEqual(h.map((x) => x.action), ["CREATED", "SENT_TO_SERVICE_BRANCH", "SERVICE_BRANCH_RECEIVED"]);
    assert.match(h[1].notes, /Own Service selected by .* - stays at TEST Own Origin Branch, nothing shipped \| bench repair here/);
    assert.match(h[2].notes, /^Own Service - handled at TEST Own Origin Branch/);
    assert.equal((await unit(u.id)).status, "IN_SERVICE");

    await ok(seed.originStaff, id, { action: "ALLOCATE_VENDOR", serviceVendorId: sid(seed.serviceVendor._id) });
    await ok(seed.originStaff, id, { action: "START_PROCESSING" });
    await ok(seed.originAdmin, id, { action: "VENDOR_RETURN", repairOutcome: "REPAIRED" });
    assert.equal((await unit(u.id)).status, "IN_SERVICE", "still held until it is back at the origin");
    await ok(seed.originAdmin, id, { action: "MARK_FINISHED" });

    t = await ticket(id);
    assert.equal(t.status, "ORIGINAL_BRANCH_RECEIVED", "return steps completed automatically - terminal for INVENTORY");
    const tail = (await history(id)).slice(-2);
    assert.match(tail[0].notes, /^Own Service - already at the origin branch, sent back automatically/);
    assert.match(tail[1].notes, /^Own Service - received back at the origin branch automatically/);
    const after = await unit(u.id);
    assert.equal(after.status, "AVAILABLE");
    assert.equal(sid(after.currentBranchId), seed.originBranchId);
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1", "SERVICE_RELEASE:1"]);
    assert.equal(await M.Transfer.countDocuments({}), transfersBefore, "no Transfer document");
    seed.ids.ownInventoryDone = id;
});

test("4. Own Service INVENTORY, UNABLE + Keep Unavailable: DAMAGED at the origin, no release movement", async () => {
    const u = await buy(seed.originAdmin);
    const id = await createInventoryTicket(seed.originAdmin, u);
    await ok(seed.originAdmin, id, { action: "SEND_TO_OWN_SERVICE" });
    await ok(seed.originAdmin, id, { action: "ALLOCATE_VENDOR", serviceVendorId: sid(seed.serviceVendor._id) });
    await ok(seed.originAdmin, id, { action: "START_PROCESSING" });
    await ok(seed.originAdmin, id, { action: "VENDOR_RETURN", repairOutcome: "UNABLE_TO_REPAIR", notes: "no parts", unrepairedStockDecision: "KEEP_UNAVAILABLE" });
    await ok(seed.originAdmin, id, { action: "MARK_FINISHED" });
    assert.equal((await ticket(id)).status, "ORIGINAL_BRANCH_RECEIVED");
    const after = await unit(u.id);
    assert.equal(after.status, "DAMAGED");
    assert.equal(sid(after.currentBranchId), seed.originBranchId);
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1"]);
});

test("5. Own Service customer ticket completes with Customer Received; no stock movement", async () => {
    const id = await createCustomerTicket(seed.originAdmin);
    const movesBefore = await M.StockMovement.countDocuments({});
    await ok(seed.originAdmin, id, { action: "SEND_TO_OWN_SERVICE" });
    await ok(seed.originAdmin, id, { action: "ALLOCATE_VENDOR", serviceVendorId: sid(seed.serviceVendor._id) });
    await ok(seed.originAdmin, id, { action: "START_PROCESSING" });
    await ok(seed.originAdmin, id, { action: "VENDOR_RETURN", repairOutcome: "REPAIRED" });
    await ok(seed.originAdmin, id, { action: "MARK_FINISHED" });
    assert.equal((await ticket(id)).status, "ORIGINAL_BRANCH_RECEIVED");
    await ok(seed.originAdmin, id, { action: "CUSTOMER_RECEIVE" });
    assert.equal((await ticket(id)).status, "SERVICE_COMPLETED");
    assert.equal(await M.StockMovement.countDocuments({}), movesBefore);
    seed.ids.ownCustomerDone = id;
});

test("6. the central branch can't list, open, read the timeline of, or act on an Own Service ticket", async () => {
    const id = await createCustomerTicket(seed.originAdmin);
    await ok(seed.originAdmin, id, { action: "SEND_TO_OWN_SERVICE" });
    seed.ids.ownOpen = id;

    const { ids } = await listIds(seed.centralAdmin);
    assert.ok(!ids.has(id) && !ids.has(seed.ids.ownInventoryDone), "not in the central branch's list");
    const detail = await call(ctl.getServiceById, seed.centralAdmin, { params: { id } });
    assert.equal(detail.status, 403);
    const timeline = await call(ctl.getServiceHistory, seed.centralAdmin, { params: { id } });
    assert.equal(timeline.status, 403);
    await refused(seed.centralAdmin, id, { action: "ALLOCATE_VENDOR", serviceVendorId: sid(seed.serviceVendor._id) }, 403, /Only the Service branch/);
    await refused(seed.centralAdmin, id, { action: "CANCEL", notes: "x" }, 403);

    const mine = await listIds(seed.originAdmin);
    assert.ok(mine.ids.has(id), "the origin branch sees it");
    const own = await call(ctl.getServiceById, seed.originAdmin, { params: { id } });
    assert.equal(own.status, 200, own.message);
});

test("7. the workflow can't be switched once chosen, and Own Service shipping steps can't be run by hand", async () => {
    const ownId = seed.ids.ownOpen;
    await refused(seed.originAdmin, ownId, { action: "SEND_TO_SERVICE_BRANCH" }, 400);
    await refused(seed.originAdmin, ownId, { action: "SEND_TO_OWN_SERVICE" }, 400);
    await refused(seed.originAdmin, ownId, { action: "SERVICE_BRANCH_RECEIVE" }, 400, /Own Service tickets stay at the origin branch/);
    await refused(seed.originAdmin, ownId, { action: "SEND_TO_ORIGINAL_BRANCH" }, 400, /Own Service tickets stay at the origin branch/);
    await refused(seed.originAdmin, ownId, { action: "ORIGINAL_BRANCH_RECEIVE" }, 400, /Own Service tickets stay at the origin branch/);

    const centralId = await createCustomerTicket(seed.originAdmin);
    await ok(seed.originAdmin, centralId, { action: "SEND_TO_SERVICE_BRANCH" });
    const t = await ticket(centralId);
    assert.equal(t.serviceRoute, "SERVICE_BRANCH");
    assert.equal(t.status, "SENT_TO_SERVICE_BRANCH");
    assert.equal(sid(t.serviceBranchId), seed.centralBranchId);
    await refused(seed.originAdmin, centralId, { action: "SEND_TO_OWN_SERVICE" }, 400);

    // A route already set while still at CUSTOMER_RECEIVED (data written outside the UI) is respected too.
    const oddId = await createCustomerTicket(seed.originAdmin);
    await M.Service.updateOne({ _id: oddId }, { $set: { serviceRoute: "SERVICE_BRANCH" } });
    await refused(seed.originAdmin, oddId, { action: "SEND_TO_OWN_SERVICE" }, 400, /can't be switched/);
});

test("8. permissions: no service.manage or another branch -> 403; STAFF may choose Own Service", async () => {
    const id = await createCustomerTicket(seed.originAdmin);
    await refused(seed.originNoManage, id, { action: "SEND_TO_OWN_SERVICE" }, 403);
    await refused(seed.otherAdmin, id, { action: "SEND_TO_OWN_SERVICE" }, 403, /Only the origin branch/);
    await refused(seed.centralAdmin, id, { action: "SEND_TO_OWN_SERVICE" }, 403, /Only the origin branch/);
    await ok(seed.originStaff, id, { action: "SEND_TO_OWN_SERVICE" });
    assert.equal((await ticket(id)).serviceRoute, "OWN_BRANCH");
});

test("9. no central Service branch: create works, Own Service works, Send to Service Branch waits for a central branch", async () => {
    await setCentral(false);
    try {
        const u = await buy(seed.originAdmin);
        const id = await createInventoryTicket(seed.originAdmin, u);
        let t = await ticket(id);
        assert.equal(t.serviceRoute, "PENDING");
        assert.equal(t.serviceBranchId, null);
        assert.equal(t.serviceBranchName, "");
        assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1"]);
        const seen = await call(ctl.getServiceById, seed.originAdmin, { params: { id } });
        assert.equal(seen.status, 200, seen.message);
        const tl = await call(ctl.getServiceHistory, seed.originAdmin, { params: { id } });
        assert.equal(tl.status, 200, tl.message);
        const centralView = await call(ctl.getServiceById, seed.centralAdmin, { params: { id } });
        assert.equal(centralView.status, 403);

        await refused(seed.originAdmin, id, { action: "SEND_TO_SERVICE_BRANCH" }, 400, /No central Service branch is configured/);
        assert.equal((await unit(u.id)).status, "IN_SERVICE", "hold intact");

        await ok(seed.originAdmin, id, { action: "SEND_TO_OWN_SERVICE" });
        t = await ticket(id);
        assert.equal(t.status, "SERVICE_BRANCH_RECEIVED");
        assert.equal(sid(t.serviceBranchId), seed.originBranchId);
        await ok(seed.originAdmin, id, { action: "ALLOCATE_VENDOR", serviceVendorId: sid(seed.serviceVendor._id) });
        assert.equal((await ticket(id)).status, "VENDOR_ALLOCATED", "vendor workflow works with no central branch");

        seed.ids.laterCentral = await createCustomerTicket(seed.originAdmin);
        assert.equal((await ticket(seed.ids.laterCentral)).serviceBranchId, null);
    } finally {
        await setCentral(true);
    }
    const id2 = seed.ids.laterCentral;
    await ok(seed.originAdmin, id2, { action: "SEND_TO_SERVICE_BRANCH" });
    const t2 = await ticket(id2);
    assert.equal(t2.serviceRoute, "SERVICE_BRANCH");
    assert.equal(t2.status, "SENT_TO_SERVICE_BRANCH");
    assert.equal(sid(t2.serviceBranchId), seed.centralBranchId, "central branch assigned when chosen");
    assert.equal(t2.serviceBranchName, "TEST Own Central Branch");
    await ok(seed.centralAdmin, id2, { action: "SERVICE_BRANCH_RECEIVE" });
});

test("10. cancel releases the hold: PENDING without a central branch, and Own Service at Received", async () => {
    await setCentral(false);
    let pendingId, u1;
    try {
        u1 = await buy(seed.originAdmin);
        pendingId = await createInventoryTicket(seed.originAdmin, u1);
        await ok(seed.originAdmin, pendingId, { action: "CANCEL", notes: "customer changed mind" });
    } finally {
        await setCentral(true);
    }
    assert.equal((await ticket(pendingId)).status, "CANCELLED");
    assert.equal((await unit(u1.id)).status, "AVAILABLE");
    assert.deepEqual(await moves(u1.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1", "SERVICE_RELEASE:1"]);

    const u2 = await buy(seed.originAdmin);
    const ownId = await createInventoryTicket(seed.originAdmin, u2);
    await ok(seed.originAdmin, ownId, { action: "SEND_TO_OWN_SERVICE" });
    await ok(seed.originAdmin, ownId, { action: "CANCEL", notes: "will send to the central branch instead" });
    assert.equal((await ticket(ownId)).status, "CANCELLED");
    assert.equal((await unit(u2.id)).status, "AVAILABLE");

    const afterVendor = await createCustomerTicket(seed.originAdmin);
    await ok(seed.originAdmin, afterVendor, { action: "SEND_TO_OWN_SERVICE" });
    await ok(seed.originAdmin, afterVendor, { action: "ALLOCATE_VENDOR", serviceVendorId: sid(seed.serviceVendor._id) });
    await refused(seed.originAdmin, afterVendor, { action: "CANCEL", notes: "too late" }, 400);
});

test("11. a ticket saved before routes existed (no serviceRoute) still runs the central workflow", async () => {
    const id = await createCustomerTicket(seed.originAdmin);
    await M.Service.collection.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $unset: { serviceRoute: "", serviceRouteSetBy: "", serviceRouteSetByName: "", serviceRouteSetAt: "" } });
    const raw = await M.Service.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
    assert.ok(!("serviceRoute" in raw), "legacy shape: no serviceRoute field");
    const hydrated = await M.Service.findById(id);
    assert.equal(hydrated.serviceRoute, undefined, "no schema default fills it in");

    await ok(seed.originAdmin, id, { action: "SEND_TO_SERVICE_BRANCH" });
    await ok(seed.centralAdmin, id, { action: "SERVICE_BRANCH_RECEIVE" });
    await ok(seed.centralAdmin, id, { action: "ALLOCATE_VENDOR", serviceVendorId: sid(seed.serviceVendor._id) });
    await ok(seed.centralAdmin, id, { action: "START_PROCESSING" });
    await ok(seed.centralAdmin, id, { action: "VENDOR_RETURN", repairOutcome: "REPAIRED" });
    await ok(seed.centralAdmin, id, { action: "MARK_FINISHED" });
    await ok(seed.centralAdmin, id, { action: "SEND_TO_ORIGINAL_BRANCH" });
    await ok(seed.originAdmin, id, { action: "ORIGINAL_BRANCH_RECEIVE" });
    await ok(seed.originAdmin, id, { action: "CUSTOMER_RECEIVE" });
    const t = await ticket(id);
    assert.equal(t.status, "SERVICE_COMPLETED");
    assert.equal(t.serviceRoute, "SERVICE_BRANCH");

    // A legacy ticket mid-flow (no serviceRoute) is listed under Service Branch.
    const legacyMid = await createCustomerTicket(seed.originAdmin);
    await ok(seed.originAdmin, legacyMid, { action: "SEND_TO_SERVICE_BRANCH" });
    await M.Service.collection.updateOne({ _id: new mongoose.Types.ObjectId(legacyMid) }, { $unset: { serviceRoute: "" } });
    seed.ids.legacyMid = legacyMid;
    const { ids } = await listIds(seed.superAdmin, { serviceRoute: "SERVICE_BRANCH" });
    assert.ok(ids.has(legacyMid));
});

test("12. Service list Route filter: All / Pending / Service Branch / Own Service, and the stats follow it", async () => {
    const all = await M.Service.find({ isDeleted: false }).select("serviceRoute").lean();
    const expect = {
        PENDING: all.filter((s) => s.serviceRoute === "PENDING").map((s) => sid(s._id)),
        OWN_BRANCH: all.filter((s) => s.serviceRoute === "OWN_BRANCH").map((s) => sid(s._id)),
        SERVICE_BRANCH: all.filter((s) => !s.serviceRoute || s.serviceRoute === "SERVICE_BRANCH").map((s) => sid(s._id)),
    };
    assert.ok(expect.PENDING.length && expect.OWN_BRANCH.length && expect.SERVICE_BRANCH.length, "test data has every route");
    for (const [route, idsExpected] of Object.entries(expect)) {
        const { ids, data } = await listIds(seed.superAdmin, { serviceRoute: route });
        assert.deepEqual([...ids].sort(), [...idsExpected].sort(), `${route} filter`);
        assert.equal(data.pagination.total, idsExpected.length);
        assert.equal(data.stats.total, idsExpected.length, `${route} stats follow the filter`);
    }
    const everything = await listIds(seed.superAdmin, { serviceRoute: "ALL" });
    assert.equal(everything.data.pagination.total, all.length);
    assert.equal(expect.PENDING.length + expect.OWN_BRANCH.length + expect.SERVICE_BRANCH.length, all.length, "the three routes partition All");

    // Branch scope still applies: the origin branch's Own Service list holds only its own tickets.
    const originOwn = await listIds(seed.originAdmin, { serviceRoute: "OWN_BRANCH" });
    assert.deepEqual([...originOwn.ids].sort(), [...expect.OWN_BRANCH].sort());
    const centralOwn = await listIds(seed.centralAdmin, { serviceRoute: "OWN_BRANCH" });
    assert.equal(centralOwn.ids.size, 0);
});
