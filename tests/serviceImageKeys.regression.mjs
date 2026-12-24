// ============================================================
// Regression test: SVC-003 - service ticket photo integrity.
//
//   npm run test:service-image-keys
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Real createService / staging-delete controllers against a disposable
// database. Checks that a ticket only accepts photos in the exact shape
// the service photo upload produces (key under services/staging/, url
// built for that key in this bucket), that one photo can't be attached
// twice or reused from another ticket, and that the staging delete can
// never remove a photo that belongs to a saved ticket.
//
// S3 is never contacted: no upload is made (keys are generated in the
// same format the upload uses) and S3 deletion is disabled in
// deleteObject.js. AWS_S3_BUCKET_NAME is set to a fake test bucket name.
//
// Runs against a NEW, EMPTY local database:  shopping-app-test-svcimg-<14 digits>
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the database name is exactly shopping-app-test-svcimg-<14 digits>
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
const DB_NAME = `shopping-app-test-svcimg-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-svcimg-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "service-image-keys-regression-test-only";
// Fake bucket: the url check is computed from this, and nothing reaches S3.
process.env.AWS_S3_BUCKET_NAME = "svc003-test-bucket";

const mongoose = (await import("mongoose")).default;
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

let M, ctl, keys, seed;
const J = (x) => JSON.stringify(x);
const sid = (v) => (v === null || v === undefined ? null : String(v));
const call = async (ctrl, user, { body = {}, params = {}, query = {} } = {}) => {
    let status = null, json = null;
    const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; }, send(b) { json = b; return this; } };
    await ctrl({ user, body: JSON.parse(J(body)), params, query, headers: {}, ip: "127.0.0.1" }, res);
    return { status, message: json?.message, data: json?.data };
};

// A photo exactly as uploadServiceItemStagingImages.controller.js returns it.
const photo = (ext = "jpg") => {
    const key = `services/staging/${Date.now()}-${crypto.randomBytes(6).toString("hex")}.${ext}`;
    return { key, url: keys.serviceImageUrlFor(key), name: `photo.${ext}` };
};
let snSeq = 0;
const createTicket = (images, { extraRow } = {}) =>
    call(ctl.createService, seed.admin, { body: {
        serviceType: "NEW_CUSTOMER",
        customer: { name: "TEST SVC003 Customer" },
        notes: "svc-003 regression",
        items: [
            { productId: sid(seed.product._id), serialNumberText: `SVC3${RUN_ID}${++snSeq}`, issueDescription: "screen", images },
            ...(extraRow ? [extraRow] : []),
        ],
    } });
const serviceCount = () => M.Service.countDocuments({});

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

    keys = await imp("services/service/serviceImageKeys.js");
    ctl = {
        createService: (await imp("controllers/service/createService.controller.js")).createServiceController,
        deleteStaging: (await imp("controllers/service/deleteServiceItemStagingImage.controller.js")).deleteServiceItemStagingImageController,
    };

    const originId = new mongoose.Types.ObjectId();
    const serviceBranchId = new mongoose.Types.ObjectId();
    const permissions = { "service.create": true };
    const doc = await M.User.create({ name: "TEST SVC003 Admin", email: `svc003-admin-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role: "BRANCH_ADMIN", branchId: originId, isActive: true, permissions });
    const admin = { ...doc.toObject(), _id: doc._id, id: String(doc._id), permissions };
    await M.Branch.create({ _id: originId, name: "TEST SVC003 Origin", code: "TSV3O", isActive: true, createdBy: admin._id });
    await M.Branch.create({ _id: serviceBranchId, name: "TEST SVC003 Service", code: "TSV3S", isActive: true, isServiceBranch: true, createdBy: admin._id });
    const product = await M.Product.create({ name: "TEST SVC003 MacBook", category: "MOBILE", isSerialized: true, hsnCode: "8471", modelNumber: "TEST-SVC3", isActive: true, createdBy: admin._id, createdByRole: "BRANCH_ADMIN" });
    seed = { admin, product };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

test("1. photos from the service upload are saved on the ticket exactly as uploaded", async () => {
    const a = photo("jpg"), b = photo("png");
    const r = await createTicket([a, b]);
    assert.equal(r.status, 200, r.message);
    const svc = await M.Service.findOne({ "items.images.key": a.key }).lean();
    assert.ok(svc, "ticket saved");
    assert.deepEqual(svc.items[0].images.map((i) => [i.key, i.url]), [[a.key, a.url], [b.key, b.url]]);
    seed.savedPhoto = a;
    seed.savedServiceNumber = svc.serviceNumber;
});

test("2. a ticket with no photos still works", async () => {
    const r = await createTicket([]);
    assert.equal(r.status, 200, r.message);
    const r2 = await createTicket(undefined);
    assert.equal(r2.status, 200, r2.message);
});

test("3. keys outside services/staging/ or in the wrong shape are refused, nothing written", async () => {
    const before = await serviceCount();
    const bad = [
        "sales/invoices/1790761559719-e0afbcdff23d.pdf",
        "products/1790761559719-e0afbcdff23d.jpg",
        "services/staging/../sales/invoices/x.jpg",
        "services/staging/abc.jpg",
        "services/staging/1790761559719-e0afbcdff23d.pdf",
        "services/staging/1790761559719-E0AFBCDFF23D.jpg",
        "",
    ];
    for (const key of bad) {
        const r = await createTicket([{ key, url: keys.serviceImageUrlFor(key), name: "x" }]);
        assert.equal(r.status, 400, `key "${key}" must be refused`);
        assert.match(r.message || "", /was not uploaded through the service photo upload/);
    }
    assert.equal(await serviceCount(), before);
});

test("4. a url that doesn't match its key (other bucket, external link) is refused", async () => {
    const before = await serviceCount();
    const p = photo();
    for (const url of [
        `https://another-bucket.s3.ap-southeast-2.amazonaws.com/${p.key}`,
        "https://example.com/evil.jpg",
        keys.serviceImageUrlFor(photo().key),
        "",
    ]) {
        const r = await createTicket([{ key: p.key, url, name: "x" }]);
        assert.equal(r.status, 400, `url "${url}" must be refused`);
        assert.match(r.message || "", /doesn't match its uploaded file/);
    }
    assert.equal(await serviceCount(), before);
});

test("5. the same photo twice - in one item, or on two items - is refused", async () => {
    const before = await serviceCount();
    const p = photo();
    const twiceInRow = await createTicket([p, p]);
    assert.equal(twiceInRow.status, 400);
    assert.match(twiceInRow.message || "", /attached twice/);
    const twoRows = await createTicket([p], { extraRow: { productId: sid(seed.product._id), serialNumberText: `SVC3${RUN_ID}X`, issueDescription: "x", images: [p] } });
    assert.equal(twoRows.status, 400);
    assert.match(twoRows.message || "", /more than one item/);
    assert.equal(await serviceCount(), before);
});

test("6. a photo already saved on another ticket can't be attached to a new one", async () => {
    const before = await serviceCount();
    const r = await createTicket([seed.savedPhoto]);
    assert.equal(r.status, 400);
    assert.match(r.message || "", new RegExp(`already belongs to service ${seed.savedServiceNumber}`));
    assert.equal(await serviceCount(), before);
});

test("7. more than 20 photos on one item, or a non-list, is refused", async () => {
    const tooMany = await createTicket(Array.from({ length: 21 }, () => photo()));
    assert.equal(tooMany.status, 400);
    assert.match(tooMany.message || "", /at most 20 photos/);
    const notList = await createTicket({ key: photo().key });
    assert.equal(notList.status, 400);
    assert.match(notList.message || "", /photos must be a list/);
});

test("8. staging delete: a saved ticket's photo is refused (409), an unsaved staged photo is allowed", async () => {
    const saved = await call(ctl.deleteStaging, seed.admin, { body: { key: seed.savedPhoto.key } });
    assert.equal(saved.status, 409);
    assert.match(saved.message || "", new RegExp(`belongs to saved service ${seed.savedServiceNumber}`));
    const stillThere = await M.Service.findOne({ "items.images.key": seed.savedPhoto.key }).lean();
    assert.ok(stillThere, "saved ticket keeps its photo record");

    const staged = photo();
    const ok = await call(ctl.deleteStaging, seed.admin, { body: { key: staged.key } });
    assert.equal(ok.status, 200, ok.message);
});

test("9. staging delete: keys in any other shape are refused", async () => {
    for (const key of ["sales/invoices/1790761559719-e0afbcdff23d.pdf", "services/staging/../sales/x.jpg", "services/staging/x.jpg", "", 123]) {
        const r = await call(ctl.deleteStaging, seed.admin, { body: { key } });
        assert.equal(r.status, 400, `key ${JSON.stringify(key)} must be refused`);
    }
});
