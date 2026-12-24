// ============================================================
// Regression test: SVC-001 - what happens to an INVENTORY unit that the
// Service Vendor could not repair (UNABLE_TO_REPAIR).
//
//   npm run test:service-unrepaired-release
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Runs the real controllers against a NEW, EMPTY local database created for
// this run only:  shopping-app-test-svcrel-<YYYYMMDDHHmmss>
//
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the target database name is exactly shopping-app-test-svcrel-<14 digits>
//     (dev-copy / development / production names can never match)
//   - that database does not exist yet, and the server is a replica set
//     (purchase, service and sale flows use transactions)
// The database is left in place after the run (nothing is deleted); drop it
// yourself when no longer needed.
//
// Covers:
//   1  REPAIRED: unit back to AVAILABLE + SERVICE_RELEASE; a stray decision is ignored
//   2  UNABLE + Keep Unavailable: DAMAGED at the origin branch, no release movement,
//      decision / reason / user / time recorded, origin sees it before receiving
//   3  UNABLE with no decision sent: Keep Unavailable is the default
//   4  Make Available is refused without the explicit confirmation (and bad values)
//   5  Make Available confirmed by STAFF (every role may choose it): back to AVAILABLE
//   6  same-branch ticket: the MARK_FINISHED cascade applies the default (DAMAGED)
//   7  same-branch ticket: the cascade applies a confirmed Make Available
//   8  cancellation: before the vendor it still releases to AVAILABLE; after the
//      vendor return it is refused, so it can't bypass the decision
//   9  a pending ticket marked UNABLE before the decision existed defaults to
//      Keep Unavailable at origin receive, and that default is recorded
//   10 customer ticket: decision fields ignored, no stock touched, flow unchanged
//   11 a kept-unavailable (DAMAGED) unit can't be sold, scanned for sale,
//      shown on the storefront, transferred or put on a new service ticket
// ============================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

const SERVER_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017";
const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const DB_NAME = `shopping-app-test-svcrel-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-svcrel-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "service-unrepaired-release-regression-test-only";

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
const historyEntry = (serviceId, action) => M.ServiceHistory.findOne({ serviceId, action }).sort({ _id: -1 }).lean();

const SN_BASE = `TEST-SVR-${RUN_ID}`;
let seq = 0;
const nextSn = () => `${SN_BASE}-${++seq}`;

// Buys one fresh AVAILABLE unit at the buyer's own branch: { purchaseId, id, sn }.
const buy = async (buyer, price = 45000) => {
    const sn = nextSn();
    const body = {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "service unrepaired release regression test",
        invoiceFile: null, roundOff: false, paidAmount: price, paymentStatus: "PAID",
        paymentDetails: [{ amount: price, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] }],
        items: [{ productId: sid(seed.product._id), modelNumber: "TEST-SVR", serialNumber: sn, purchasePrice: price, sellingPrice: price + 8000, gstApplicable: false,
            description: { main: "test unit", second: "" }, images: [], notes: "", mdm: false, icloud: false }],
    };
    const r = await call(ctl.createPurchase, buyer, { body });
    assert.equal(r.status, 201, r.message);
    const purchaseId = sid(r.data.purchase._id);
    const s = await M.ProductSerial.findOne({ serialNumber: sn, purchaseId }).lean();
    assert.equal(s?.status, "AVAILABLE", `fresh unit ${sn} must be AVAILABLE`);
    return { purchaseId, id: sid(s._id), sn };
};

const createInventoryTicket = async (creator, u) => {
    const r = await call(ctl.createService, creator, {
        body: { serviceType: "INVENTORY", items: [{ productId: sid(seed.product._id), productSerialId: u.id, issueDescription: "regression test: no power" }] },
    });
    assert.equal(r.status, 200, r.message);
    assert.equal((await unit(u.id)).status, "IN_SERVICE");
    return sid(r.data.service._id);
};

const act = (user, serviceId, body) => call(ctl.updateServiceStatus, user, { params: { id: serviceId }, body });
const ok = async (user, serviceId, body) => {
    const r = await act(user, serviceId, body);
    assert.equal(r.status, 200, `${body.action}: ${r.message}`);
    return r;
};

// Origin ticket -> VENDOR_PROCESSING (sameBranch: the intake cascade already
// put it on SERVICE_BRANCH_RECEIVED).
const toVendorProcessing = async (serviceId, { sameBranch = false } = {}) => {
    if (!sameBranch) {
        await ok(seed.originAdmin, serviceId, { action: "SEND_TO_SERVICE_BRANCH" });
        await ok(seed.serviceAdmin, serviceId, { action: "SERVICE_BRANCH_RECEIVE" });
    }
    await ok(seed.serviceAdmin, serviceId, { action: "ALLOCATE_VENDOR", serviceVendorId: sid(seed.serviceVendor._id) });
    await ok(seed.serviceAdmin, serviceId, { action: "START_PROCESSING" });
    assert.equal((await ticket(serviceId)).status, "VENDOR_PROCESSING");
};

// VENDOR_RETURNED -> ORIGINAL_BRANCH_RECEIVED (sameBranch: by the cascade).
const finishAndSendBack = async (serviceId, { sameBranch = false } = {}) => {
    await ok(seed.serviceAdmin, serviceId, { action: "MARK_FINISHED" });
    if (!sameBranch) await ok(seed.serviceAdmin, serviceId, { action: "SEND_TO_ORIGINAL_BRANCH" });
};
const receiveAtOrigin = (serviceId) => ok(seed.originAdmin, serviceId, { action: "ORIGINAL_BRANCH_RECEIVE" });

const UNABLE = (extra = {}) => ({ action: "VENDOR_RETURN", repairOutcome: "UNABLE_TO_REPAIR", notes: "Board failure - vendor has no parts", ...extra });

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
        createService: (await imp("controllers/service/createService.controller.js")).createServiceController,
        updateServiceStatus: (await imp("controllers/service/updateServiceStatus.controller.js")).updateServiceStatusController,
        getServiceById: (await imp("controllers/service/getServiceById.controller.js")).getServiceByIdController,
        createSale: (await imp("controllers/sale/createSale.controller.js")).createSaleController,
        scanner: (await imp("controllers/sale/getScannerBarcodeByAvailableProductController.js")).getScannerBarcodeByAvailableProductController,
        storefrontProduct: (await imp("controllers/storefront/getPublicStorefrontProductById.controller.js")).getPublicStorefrontProductByIdController,
        createTransfer: (await imp("controllers/transfer/createTransfer.controller.js")).createTransferController,
    };

    const originBranchId = new mongoose.Types.ObjectId();
    const serviceBranchId = new mongoose.Types.ObjectId();
    const mkUser = async (name, role, branchId, permissions) => {
        const doc = await M.User.create({ name, email: `${name.toLowerCase().replace(/\W+/g, "-")}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role, branchId, isActive: true, permissions });
        const o = doc.toObject();
        return { ...o, _id: doc._id, id: String(doc._id), permissions };
    };
    const originAdmin = await mkUser("TEST Origin Admin", "BRANCH_ADMIN", originBranchId, { "service.create": true, "service.manage": true, "transfer.create": true });
    const serviceAdmin = await mkUser("TEST Service Admin", "BRANCH_ADMIN", serviceBranchId, { "service.create": true, "service.manage": true });
    const serviceStaff = await mkUser("TEST Service Staff", "STAFF", serviceBranchId, { "service.manage": true });

    await M.Branch.create({ _id: originBranchId, name: "TEST Origin Branch", code: "TESTORG", isActive: true, createdBy: originAdmin._id });
    await M.Branch.create({ _id: serviceBranchId, name: "TEST Service Branch", code: "TESTSVB", isActive: true, isServiceBranch: true, createdBy: originAdmin._id });
    const vendor = await M.Vendor.create({ name: "TEST Vendor", isActive: true, createdBy: originAdmin._id, createdByRole: "BRANCH_ADMIN" });
    const serviceVendor = await M.ServiceVendor.create({ name: `TEST Service Vendor ${RUN_ID}`, isActive: true, createdBy: originAdmin._id, createdByRole: "BRANCH_ADMIN" });
    const product = await M.Product.create({ name: "TEST iPhone", category: "MOBILE", isSerialized: true, hsnCode: "8517", modelNumber: "TEST-SVR", isActive: true, createdBy: originAdmin._id, createdByRole: "BRANCH_ADMIN" });
    const customer = await M.Customer.create({ branchId: originBranchId, name: "TEST Customer", mobile: "9000000001", createdBy: originAdmin._id, createdByRole: "BRANCH_ADMIN" });

    seed = { originBranchId: sid(originBranchId), serviceBranchId: sid(serviceBranchId), originAdmin, serviceAdmin, serviceStaff, vendor, serviceVendor, product, customer };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

// ---------- 1: REPAIRED unchanged ----------
test("1. REPAIRED: unit back to AVAILABLE with SERVICE_RELEASE; a stray decision is ignored", async () => {
    const u = await buy(seed.originAdmin);
    const serviceId = await createInventoryTicket(seed.originAdmin, u);
    await toVendorProcessing(serviceId);
    await ok(seed.serviceAdmin, serviceId, { action: "VENDOR_RETURN", repairOutcome: "REPAIRED", unrepairedStockDecision: "KEEP_UNAVAILABLE" });
    const t = await ticket(serviceId);
    assert.equal(t.repairOutcome, "REPAIRED");
    assert.equal(t.unrepairedStockDecision, null, "no decision is stored for REPAIRED");
    assert.equal((await historyEntry(serviceId, "VENDOR_RETURNED")).stockDecision, null);

    await finishAndSendBack(serviceId);
    await receiveAtOrigin(serviceId);
    const after = await unit(u.id);
    assert.equal(after.status, "AVAILABLE");
    assert.equal(sid(after.currentBranchId), seed.originBranchId);
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1", "SERVICE_RELEASE:1"]);
    assert.equal((await historyEntry(serviceId, "ORIGINAL_BRANCH_RECEIVED")).stockDecision, null);
});

// ---------- 2: Keep Unavailable ----------
test("2. UNABLE + Keep Unavailable: DAMAGED at the origin branch, no release movement, decision recorded and shown to the origin", async () => {
    const u = await buy(seed.originAdmin);
    const serviceId = await createInventoryTicket(seed.originAdmin, u);
    await toVendorProcessing(serviceId);
    await ok(seed.serviceAdmin, serviceId, UNABLE({ unrepairedStockDecision: "KEEP_UNAVAILABLE" }));

    const t = await ticket(serviceId);
    assert.equal(t.repairOutcome, "UNABLE_TO_REPAIR");
    assert.equal(t.unrepairedStockDecision, "KEEP_UNAVAILABLE");
    assert.equal(sid(t.unrepairedStockDecisionBy), sid(seed.serviceAdmin._id));
    assert.equal(t.unrepairedStockDecisionByName, seed.serviceAdmin.name);
    assert.ok(t.unrepairedStockDecisionAt, "decision time recorded");
    assert.equal(t.unrepairedStockDecisionConfirmed, false);

    const h = await historyEntry(serviceId, "VENDOR_RETURNED");
    assert.equal(h.stockDecision, "KEEP_UNAVAILABLE");
    assert.match(h.notes, /Board failure - vendor has no parts/, "reason in the history");
    assert.match(h.notes, /Keep Unavailable/);
    assert.equal(sid(h.performedBy), sid(seed.serviceAdmin._id));
    assert.ok(h.performedAt, "history time recorded");
    assert.equal((await unit(u.id)).status, "IN_SERVICE", "nothing happens to the unit until origin receive");

    await finishAndSendBack(serviceId);
    // The origin branch sees the decision before receiving the device.
    const seen = await call(ctl.getServiceById, seed.originAdmin, { params: { id: serviceId } });
    assert.equal(seen.status, 200, seen.message);
    assert.equal(seen.data.service.status, "SENT_TO_ORIGINAL_BRANCH");
    assert.equal(seen.data.service.unrepairedStockDecision, "KEEP_UNAVAILABLE");

    await receiveAtOrigin(serviceId);
    const after = await unit(u.id);
    assert.equal(after.status, "DAMAGED");
    assert.equal(sid(after.currentBranchId), seed.originBranchId);
    assert.match(after.remarks, new RegExp(`Could not be repaired - service ${t.serviceNumber}`));
    assert.equal(sid(after.conditionUpdatedBy), sid(seed.originAdmin._id));
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1"], "no SERVICE_RELEASE and no second deduction");
    const received = await historyEntry(serviceId, "ORIGINAL_BRANCH_RECEIVED");
    assert.equal(received.stockDecision, "KEEP_UNAVAILABLE");
    assert.match(received.notes, /marked DAMAGED, kept unavailable \(as decided at vendor return\)/);
    assert.equal((await ticket(serviceId)).status, "ORIGINAL_BRANCH_RECEIVED");
});

// ---------- 3: default ----------
test("3. UNABLE with no decision sent: Keep Unavailable is the default", async () => {
    const u = await buy(seed.originAdmin);
    const serviceId = await createInventoryTicket(seed.originAdmin, u);
    await toVendorProcessing(serviceId);
    await ok(seed.serviceAdmin, serviceId, UNABLE());
    assert.equal((await ticket(serviceId)).unrepairedStockDecision, "KEEP_UNAVAILABLE");
    assert.equal((await historyEntry(serviceId, "VENDOR_RETURNED")).stockDecision, "KEEP_UNAVAILABLE");

    await finishAndSendBack(serviceId);
    await receiveAtOrigin(serviceId);
    assert.equal((await unit(u.id)).status, "DAMAGED");
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1"]);
});

// ---------- 4: confirmation validation ----------
test("4. Make Available is refused without the explicit confirmation, and a bad decision value is refused", async () => {
    const u = await buy(seed.originAdmin);
    const serviceId = await createInventoryTicket(seed.originAdmin, u);
    await toVendorProcessing(serviceId);
    const before = J(await ticket(serviceId));

    for (const extra of [
        { unrepairedStockDecision: "MAKE_AVAILABLE" },
        { unrepairedStockDecision: "MAKE_AVAILABLE", confirmMakeAvailable: false },
        { unrepairedStockDecision: "MAKE_AVAILABLE", confirmMakeAvailable: "true" },
    ]) {
        const r = await act(seed.serviceStaff, serviceId, UNABLE(extra));
        assert.equal(r.status, 400, J(extra));
        assert.match(r.message || "", /inspected and is safe and suitable for sale/);
    }
    const bad = await act(seed.serviceStaff, serviceId, UNABLE({ unrepairedStockDecision: "SELL" }));
    assert.equal(bad.status, 400);
    assert.match(bad.message || "", /KEEP_UNAVAILABLE or MAKE_AVAILABLE/);

    assert.equal(J(await ticket(serviceId)), before, "ticket unchanged");
    assert.equal((await unit(u.id)).status, "IN_SERVICE");
    assert.equal(await historyEntry(serviceId, "VENDOR_RETURNED"), null, "no history entry written");
});

// ---------- 5: Make Available by STAFF ----------
test("5. UNABLE + Make Available confirmed by STAFF: allowed for every role, unit back to AVAILABLE", async () => {
    const u = await buy(seed.originAdmin);
    const serviceId = await createInventoryTicket(seed.originAdmin, u);
    await toVendorProcessing(serviceId);
    await ok(seed.serviceStaff, serviceId, UNABLE({ unrepairedStockDecision: "MAKE_AVAILABLE", confirmMakeAvailable: true }));

    const t = await ticket(serviceId);
    assert.equal(t.unrepairedStockDecision, "MAKE_AVAILABLE");
    assert.equal(sid(t.unrepairedStockDecisionBy), sid(seed.serviceStaff._id));
    assert.equal(t.unrepairedStockDecisionConfirmed, true);
    const h = await historyEntry(serviceId, "VENDOR_RETURNED");
    assert.equal(h.stockDecision, "MAKE_AVAILABLE");
    assert.match(h.notes, /inspected and is safe and suitable for sale/);

    await finishAndSendBack(serviceId);
    await receiveAtOrigin(serviceId);
    const after = await unit(u.id);
    assert.equal(after.status, "AVAILABLE");
    assert.equal(sid(after.currentBranchId), seed.originBranchId);
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1", "SERVICE_RELEASE:1"]);
    assert.equal((await historyEntry(serviceId, "ORIGINAL_BRANCH_RECEIVED")).stockDecision, "MAKE_AVAILABLE");
});

// ---------- 6-7: same-branch cascade ----------
test("6. same-branch ticket: the MARK_FINISHED cascade applies the default (DAMAGED)", async () => {
    const u = await buy(seed.serviceAdmin);
    const serviceId = await createInventoryTicket(seed.serviceAdmin, u);
    assert.equal((await ticket(serviceId)).status, "SERVICE_BRANCH_RECEIVED", "intake cascade");
    await toVendorProcessing(serviceId, { sameBranch: true });
    await ok(seed.serviceAdmin, serviceId, UNABLE());
    await finishAndSendBack(serviceId, { sameBranch: true });

    assert.equal((await ticket(serviceId)).status, "ORIGINAL_BRANCH_RECEIVED", "return cascade");
    const after = await unit(u.id);
    assert.equal(after.status, "DAMAGED");
    assert.equal(sid(after.currentBranchId), seed.serviceBranchId);
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1"]);
    const received = await historyEntry(serviceId, "ORIGINAL_BRANCH_RECEIVED");
    assert.equal(received.stockDecision, "KEEP_UNAVAILABLE");
    assert.match(received.notes, /received automatically/);
    assert.match(received.notes, /marked DAMAGED/);
});

test("7. same-branch ticket: the cascade applies a confirmed Make Available", async () => {
    const u = await buy(seed.serviceAdmin);
    const serviceId = await createInventoryTicket(seed.serviceAdmin, u);
    await toVendorProcessing(serviceId, { sameBranch: true });
    await ok(seed.serviceAdmin, serviceId, UNABLE({ unrepairedStockDecision: "MAKE_AVAILABLE", confirmMakeAvailable: true }));
    await finishAndSendBack(serviceId, { sameBranch: true });

    assert.equal((await ticket(serviceId)).status, "ORIGINAL_BRANCH_RECEIVED");
    assert.equal((await unit(u.id)).status, "AVAILABLE");
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1", "SERVICE_RELEASE:1"]);
    assert.equal((await historyEntry(serviceId, "ORIGINAL_BRANCH_RECEIVED")).stockDecision, "MAKE_AVAILABLE");
});

// ---------- 8: cancellation ----------
test("8. cancellation: before the vendor it releases to AVAILABLE; after the vendor return it is refused", async () => {
    // Origin cancel at CUSTOMER_RECEIVED - unchanged behaviour.
    const a = await buy(seed.originAdmin);
    const ticketA = await createInventoryTicket(seed.originAdmin, a);
    await ok(seed.originAdmin, ticketA, { action: "CANCEL", notes: "created by mistake" });
    assert.equal((await unit(a.id)).status, "AVAILABLE");
    assert.deepEqual(await moves(a.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1", "SERVICE_RELEASE:1"]);

    // Same-branch cancel at SERVICE_BRANCH_RECEIVED - unchanged behaviour.
    const b = await buy(seed.serviceAdmin);
    const ticketB = await createInventoryTicket(seed.serviceAdmin, b);
    await ok(seed.serviceAdmin, ticketB, { action: "CANCEL", notes: "created by mistake" });
    assert.equal((await unit(b.id)).status, "AVAILABLE");

    // After an UNABLE_TO_REPAIR vendor return, cancel can't be used to put the unit back on sale.
    const c = await buy(seed.originAdmin);
    const ticketC = await createInventoryTicket(seed.originAdmin, c);
    await toVendorProcessing(ticketC);
    await ok(seed.serviceAdmin, ticketC, UNABLE());
    const refused = await act(seed.originAdmin, ticketC, { action: "CANCEL", notes: "try to bypass" });
    assert.equal(refused.status, 400);
    assert.equal((await ticket(ticketC)).status, "VENDOR_RETURNED");
    assert.equal((await unit(c.id)).status, "IN_SERVICE");
    assert.deepEqual(await moves(c.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1"]);
});

// ---------- 9: pending ticket from before the decision existed ----------
test("9. a ticket marked UNABLE before the decision existed defaults to Keep Unavailable at origin receive", async () => {
    const u = await buy(seed.originAdmin);
    const serviceId = await createInventoryTicket(seed.originAdmin, u);
    await toVendorProcessing(serviceId);
    await ok(seed.serviceAdmin, serviceId, UNABLE());
    // Make it look like a ticket marked before this change: no decision on it (TEST database only).
    await M.Service.updateOne({ _id: serviceId }, { $set: {
        unrepairedStockDecision: null, unrepairedStockDecisionBy: null, unrepairedStockDecisionByName: "", unrepairedStockDecisionAt: null, unrepairedStockDecisionConfirmed: false,
    } });
    await finishAndSendBack(serviceId);
    assert.equal((await ticket(serviceId)).unrepairedStockDecision, null, "still no decision when it reaches the origin branch");

    await receiveAtOrigin(serviceId);
    const after = await unit(u.id);
    assert.equal(after.status, "DAMAGED");
    assert.deepEqual(await moves(u.id), ["PURCHASE_RECEIVE_DIRECT:1", "SERVICE_HOLD:-1"]);
    const t = await ticket(serviceId);
    assert.equal(t.unrepairedStockDecision, "KEEP_UNAVAILABLE", "the default is recorded on the ticket");
    assert.equal(t.unrepairedStockDecisionBy, null);
    assert.match(t.unrepairedStockDecisionByName, /Default/);
    assert.ok(t.unrepairedStockDecisionAt);
    const received = await historyEntry(serviceId, "ORIGINAL_BRANCH_RECEIVED");
    assert.equal(received.stockDecision, "KEEP_UNAVAILABLE");
    assert.match(received.notes, /default - no decision was recorded/);
});

// ---------- 10: customer ticket unchanged ----------
test("10. customer ticket: decision fields are ignored, no stock is touched, the flow is unchanged", async () => {
    const r = await call(ctl.createService, seed.originAdmin, {
        body: { serviceType: "OUT_CUSTOMER", customerId: sid(seed.customer._id),
            items: [{ productId: sid(seed.product._id), serialNumberText: `CUST-${RUN_ID}`, issueDescription: "regression test: battery" }] },
    });
    assert.equal(r.status, 200, r.message);
    const serviceId = sid(r.data.service._id);
    await toVendorProcessing(serviceId);
    // MAKE_AVAILABLE without confirmation would be refused on an INVENTORY ticket - here it is simply ignored.
    await ok(seed.serviceAdmin, serviceId, UNABLE({ unrepairedStockDecision: "MAKE_AVAILABLE" }));
    assert.equal((await ticket(serviceId)).unrepairedStockDecision, null);
    assert.equal((await historyEntry(serviceId, "VENDOR_RETURNED")).stockDecision, null);

    await finishAndSendBack(serviceId);
    await receiveAtOrigin(serviceId);
    await ok(seed.originAdmin, serviceId, { action: "CUSTOMER_RECEIVE" });
    assert.equal((await ticket(serviceId)).status, "SERVICE_COMPLETED");
    assert.equal(await M.StockMovement.countDocuments({ referenceType: "Service", referenceId: serviceId }), 0);
});

// ---------- 11: a kept-unavailable unit stays out of every sale path ----------
test("11. a kept-unavailable (DAMAGED) unit can't be sold, scanned, shown on the storefront, transferred or re-serviced", async () => {
    const u = await buy(seed.originAdmin);
    const serviceId = await createInventoryTicket(seed.originAdmin, u);
    await toVendorProcessing(serviceId);
    await ok(seed.serviceAdmin, serviceId, UNABLE());
    await finishAndSendBack(serviceId);
    await receiveAtOrigin(serviceId);
    const damaged = J(await unit(u.id));
    assert.equal(JSON.parse(damaged).status, "DAMAGED");
    const movesBefore = await moves(u.id);

    const sale = await call(ctl.createSale, seed.originAdmin, {
        body: {
            customerId: sid(seed.customer._id), saleDate: new Date().toISOString(),
            items: [{ productId: sid(seed.product._id), productSerialId: u.id, serialNumber: u.sn, sellingPrice: 53000, discount: 0 }],
            paymentDetails: [], notes: "regression test: must be refused",
            handledByUserId: sid(seed.originAdmin._id), selfie: { key: "test/selfie.jpg", url: "https://example.invalid/selfie.jpg" },
        },
    });
    assert.equal(sale.status, 400, sale.message);
    assert.match(sale.message || "", /not available at this branch/);

    const scan = await call(ctl.scanner, seed.originAdmin, { params: { barcodeValue: u.sn } });
    assert.ok(scan.status >= 400, `scanner must refuse (got ${scan.status})`);
    assert.match(scan.message || "", /marked as damaged and cannot be sold/);

    const shop = await call(ctl.storefrontProduct, null, { params: { id: u.id } });
    assert.equal(shop.status, 404);

    const transfer = await call(ctl.createTransfer, seed.originAdmin, {
        body: { destinationBranchId: seed.serviceBranchId, items: [{ productId: sid(seed.product._id), serialIds: [u.id] }], notes: "regression test: must be refused" },
    });
    assert.equal(transfer.status, 400, transfer.message);
    assert.match(transfer.message || "", /is not available at/);

    const again = await call(ctl.createService, seed.originAdmin, {
        body: { serviceType: "INVENTORY", items: [{ productId: sid(seed.product._id), productSerialId: u.id, issueDescription: "try again" }] },
    });
    assert.equal(again.status, 400, again.message);
    assert.match(again.message || "", /not AVAILABLE/);

    assert.equal(J(await unit(u.id)), damaged, "unit untouched by every refused attempt");
    assert.deepEqual(await moves(u.id), movesBefore);
    assert.equal(await M.Sale.countDocuments({}), 0, "no sale was created");
});
