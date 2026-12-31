// ============================================================
// Regression test: Global Invoice Terms & Conditions.
//
//   npm run test:invoice-terms
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Real controllers (Global Settings get/update, Purchase, Sale, the sale
// invoice-file endpoint) against a disposable database:
//   - Super Admin saves / reloads multiline, numbered text (normalized)
//   - every role can read it (needed to generate invoices); only Super
//     Admin can change it; other settings are never touched by it
//   - a new version only when the text really changes; clearing = ""
//   - length limit and bad input refused
//   - the invoice-file endpoint stores invoiceTermsVersion exactly as sent
//     with the PDF (first invoice and regenerate), null when absent,
//     replaced on every regenerate, invalid values refused
//   - no Terms copy is stored on the sale; sale money fields untouched
//
// Runs against a NEW, EMPTY local database:  shopping-app-test-terms-<14 digits>
// Same safety rules as the other regression tests (local plain mongodb://
// only, fresh database, replica set). The database is left in place.
// ============================================================
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { fileURLToPath, pathToFileURL } from "url";

const SERVER_URI = process.env.TEST_MONGO_URI || "mongodb://127.0.0.1:27017";
const RUN_ID = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const DB_NAME = `shopping-app-test-terms-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-terms-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "invoice-terms-regression-test-only";
process.env.EMAIL_SENDING_ENABLED = "false";

const mongoose = (await import("mongoose")).default;
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

const sid = (v) => (v === null || v === undefined ? null : String(v));
let M, ctl, seed;
const call = async (ctrl, user, { body = {}, params = {}, query = {} } = {}) => {
    let status = null, json = null;
    const res = { status(c) { status = c; return this; }, json(b) { json = b; return this; }, send(b) { json = b; return this; } };
    await ctrl({ user, body: JSON.parse(JSON.stringify(body)), params, query, headers: {}, ip: "127.0.0.1" }, res);
    return { status, message: json?.message, data: json?.data };
};
const ok = async (label, promise, expected = 200) => {
    const r = await promise;
    assert.equal(r.status, expected, `${label}: ${r.message}`);
    return r;
};
const saveTerms = (user, text) => call(ctl.update, user, { body: { invoiceTerms: { text } } });
const pay = (amount) => ({ amount, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] });

before(async () => {
    await mongoose.connect(SERVER_URI, { dbName: DB_NAME, serverSelectionTimeoutMS: 5000 });
    const conn = mongoose.connection;
    assert.equal(conn.db.databaseName, DB_NAME);
    assert.ok(["127.0.0.1", "localhost"].includes(conn.host));
    const { databases } = await conn.db.admin().command({ listDatabases: 1, nameOnly: true });
    assert.ok(!databases.some((d) => d.name === DB_NAME), `${DB_NAME} already exists`);
    assert.ok((await conn.db.admin().command({ hello: 1 })).setName, "MongoDB must be a replica set");

    for (const f of fs.readdirSync(path.join(src, "models")).filter((f) => f.endsWith(".js"))) await imp(`models/${f}`);
    M = mongoose.models;
    for (const m of Object.values(M)) await m.createCollection().catch((e) => { if (e?.code !== 48) throw e; });
    await M.ProductSerial.createIndexes();

    ctl = {
        get: (await imp("controllers/gstConfig/getGstConfig.controller.js")).getGstConfigController,
        update: (await imp("controllers/gstConfig/updateGstConfig.controller.js")).updateGstConfigController,
        createPurchase: (await imp("controllers/purchase/createPurchase.controller.js")).createPurchaseController,
        createSale: (await imp("controllers/sale/createSale.controller.js")).createSaleController,
        setInvoice: (await imp("controllers/sale/setSaleInvoiceFile.controller.js")).setSaleInvoiceFileController,
        onlySuperAdmin: (await imp("middleware/onlySuperAdmin.js")).default,
    };
    const b1 = new mongoose.Types.ObjectId();
    const mkUser = async (name, role, branchId) => {
        const doc = await M.User.create({ name, email: `${name.toLowerCase().replace(/\W+/g, "-")}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role, branchId, isActive: true, permissions: {} });
        return { ...doc.toObject(), _id: doc._id, id: String(doc._id), permissions: {} };
    };
    const superAdmin = await mkUser("TEST TC Super", "SUPER_ADMIN", null);
    const admin1 = await mkUser("TEST TC Admin", "BRANCH_ADMIN", b1);
    const staff1 = await mkUser("TEST TC Staff", "STAFF", b1);
    await M.Branch.create({ _id: b1, name: "TEST TC Branch", code: "TTC1", isActive: true, createdBy: admin1._id });
    await M.GstConfig.create({ marginSchemeRate: 18, standardRate: 18 });
    const vendor = await M.Vendor.create({ name: "TEST TC Vendor", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const laptop = await M.Product.create({ name: "TEST MacBook TC", category: "LAPTOP", isSerialized: true, hsnCode: "8471", modelNumber: "TEST-TC", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const customer = await M.Customer.create({ branchId: b1, name: "TEST TC Customer", mobile: "9300000001", createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    seed = { b1: sid(b1), superAdmin, admin1, staff1, vendor, laptop, customer };
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

const TERMS = "1. Goods once sold will not be taken back.   \r\n   Exchange only within 7 days.\r\n2) Warranty as per the product's terms.\r\n\r\na. Sub clause\r\n- dash item\r\n\r\n\r\nSubject to Chennai jurisdiction.\r\n\r\n";
const TERMS_SAVED = "1. Goods once sold will not be taken back.\n   Exchange only within 7 days.\n2) Warranty as per the product's terms.\n\na. Sub clause\n- dash item\n\n\nSubject to Chennai jurisdiction.";

test("1. no terms configured by default", async () => {
    const r = await ok("get", call(ctl.get, seed.superAdmin));
    assert.equal(r.data.invoice.termsAndConditions, "");
    assert.equal(r.data.invoice.termsUpdatedAt, null);
});

test("2. Super Admin saves multiline numbered terms; reload returns them normalized, other settings untouched", async () => {
    const before = (await ok("get", call(ctl.get, seed.superAdmin))).data;
    const r = await ok("save", saveTerms(seed.superAdmin, TERMS));
    assert.equal(r.data.invoice.termsAndConditions, TERMS_SAVED, "line endings / trailing spaces normalized, inner blank lines and numbering kept");
    assert.ok(r.data.invoice.termsUpdatedAt, "version stamped");
    assert.equal(sid(r.data.invoice.termsUpdatedBy), sid(seed.superAdmin._id));
    const after = (await ok("reload", call(ctl.get, seed.staff1))).data;
    assert.equal(after.invoice.termsAndConditions, TERMS_SAVED, "every role can read the terms (invoice generation)");
    for (const k of ["marginSchemeRate", "standardRate", "currency", "documentPrefixes", "inventory", "salesReturn"]) assert.deepEqual(after[k], before[k], `${k} unchanged`);
    assert.equal(after.invoice.headerColor, before.invoice.headerColor);
    assert.equal(after.invoice.signatureImage, before.invoice.signatureImage);
});

test("3. version changes only when the text changes", async () => {
    const v1 = (await ok("get", call(ctl.get, seed.superAdmin))).data.invoice.termsUpdatedAt;
    await new Promise((r) => setTimeout(r, 15));
    const same = await ok("same text", saveTerms(seed.superAdmin, TERMS_SAVED + "\n\n"));
    assert.equal(new Date(same.data.invoice.termsUpdatedAt).getTime(), new Date(v1).getTime(), "same text after normalizing = same version");
    // Saving other settings (page Save without terms) keeps the version.
    await ok("other setting", call(ctl.update, seed.superAdmin, { body: { salesReturn: { returnPeriodDays: 20 } } }));
    assert.equal(new Date((await call(ctl.get, seed.superAdmin)).data.invoice.termsUpdatedAt).getTime(), new Date(v1).getTime());
    const changed = await ok("changed", saveTerms(seed.superAdmin, TERMS_SAVED + "\n3. New clause"));
    assert.ok(new Date(changed.data.invoice.termsUpdatedAt) > new Date(v1), "new version");
});

test("4. only Super Admin may change; bad input and over-limit refused", async () => {
    let passed = false;
    await ctl.onlySuperAdmin({ user: seed.admin1 }, { status() { return this; }, json() { return this; } }, () => { passed = true; });
    assert.equal(passed, false, "the update route is Super Admin only");
    assert.equal((await saveTerms(seed.superAdmin, "x".repeat(20001))).status, 400);
    assert.equal((await call(ctl.update, seed.superAdmin, { body: { invoiceTerms: { text: 123 } } })).status, 400);
    assert.equal((await call(ctl.update, seed.superAdmin, { body: { invoiceTerms: "text" } })).status, 400);
    const r = await ok("20,000 allowed", saveTerms(seed.superAdmin, "y".repeat(20000)));
    assert.equal(r.data.invoice.termsAndConditions.length, 20000);
});

test("5. clearing the terms = empty text (no Terms page)", async () => {
    const r = await ok("clear", saveTerms(seed.superAdmin, "  \n \n"));
    assert.equal(r.data.invoice.termsAndConditions, "");
    await ok("restore", saveTerms(seed.superAdmin, TERMS));
});

test("6. invoice file endpoint stores invoiceTermsVersion exactly as sent with the PDF", async () => {
    const serialNumber = `TC${RUN_ID}`;
    await ok("purchase", call(ctl.createPurchase, seed.admin1, { body: {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "terms test", invoiceFile: null, roundOff: false,
        paidAmount: 60000, paymentStatus: "PAID", paymentDetails: [pay(60000)],
        items: [{ productId: sid(seed.laptop._id), modelNumber: "TEST-TC", serialNumber, purchasePrice: 60000, sellingPrice: 70000, gstApplicable: false, description: { main: "unit", second: "" }, images: [], notes: "", mdm: false, icloud: false }],
    } }), 201);
    const serial = await M.ProductSerial.findOne({ serialNumber }).lean();
    await ok("sale", call(ctl.createSale, seed.staff1, { body: {
        customerId: sid(seed.customer._id), saleDate: new Date().toISOString(), notes: `tc-${RUN_ID}`, handledByUserId: sid(seed.staff1._id),
        selfie: { key: "test/selfie.jpg", url: "https://example.invalid/selfie.jpg" }, paymentDetails: [pay(70000)],
        items: [{ productId: sid(seed.laptop._id), isSerialized: true, productSerialId: sid(serial._id), serialNumber, sellingPrice: 70000, discount: 0 }],
    } }), 201);
    const sale = await M.Sale.findOne({ notes: `tc-${RUN_ID}` }).lean();
    assert.equal(sale.invoiceTermsVersion, null, "no version before any invoice");
    assert.equal(sale.invoiceTerms, undefined, "no Terms copy stored on the sale");
    const money = (s) => ({ totalAmount: s.totalAmount, totalProfit: s.totalProfit, paidAmount: s.paidAmount, pendingAmount: s.pendingAmount, paymentStatus: s.paymentStatus, processStatus: s.processStatus });
    const before = money(sale);

    const cfg = (await call(ctl.get, seed.staff1)).data;
    const v = new Date(cfg.invoice.termsUpdatedAt).toISOString();
    await ok("first invoice", call(ctl.setInvoice, seed.staff1, { params: { id: sid(sale._id) }, body: { systemInvoiceFile: "https://example.invalid/a.pdf", invoiceTermsVersion: v } }));
    let s = await M.Sale.findById(sale._id).lean();
    assert.equal(s.invoiceTermsVersion.toISOString(), v, "the version that came with the PDF");

    // Terms change after the PDF was made: the stored version still describes the stored PDF.
    await ok("change terms", saveTerms(seed.superAdmin, TERMS + "\n4. Later clause"));
    s = await M.Sale.findById(sale._id).lean();
    assert.equal(s.invoiceTermsVersion.toISOString(), v, "a settings change never rewrites a sale's version");

    const cfg2 = (await call(ctl.get, seed.superAdmin)).data;
    const v2 = new Date(cfg2.invoice.termsUpdatedAt).toISOString();
    assert.notEqual(v2, v);
    await ok("regenerate (old sale gets latest terms)", call(ctl.setInvoice, seed.superAdmin, { params: { id: sid(sale._id) }, body: { systemInvoiceFile: "https://example.invalid/b.pdf", regenerate: true, invoiceTermsVersion: v2 } }));
    s = await M.Sale.findById(sale._id).lean();
    assert.equal(s.systemInvoiceFile, "https://example.invalid/b.pdf");
    assert.equal(s.invoiceTermsVersion.toISOString(), v2, "replaced together with the PDF");
    assert.ok(s.systemInvoiceUpdatedAt, "existing regenerate audit kept");

    await ok("regenerate without terms", call(ctl.setInvoice, seed.superAdmin, { params: { id: sid(sale._id) }, body: { systemInvoiceFile: "https://example.invalid/c.pdf", regenerate: true, invoiceTermsVersion: null } }));
    assert.equal((await M.Sale.findById(sale._id).lean()).invoiceTermsVersion, null, "PDF without a terms page -> null");
    await ok("older client (field absent)", call(ctl.setInvoice, seed.superAdmin, { params: { id: sid(sale._id) }, body: { systemInvoiceFile: "https://example.invalid/d.pdf", regenerate: true } }));
    assert.equal((await M.Sale.findById(sale._id).lean()).invoiceTermsVersion, null);

    for (const bad of ["not-a-date", 12345, new Date(Date.now() + 86400000).toISOString()]) {
        const r = await call(ctl.setInvoice, seed.superAdmin, { params: { id: sid(sale._id) }, body: { systemInvoiceFile: "https://example.invalid/e.pdf", regenerate: true, invoiceTermsVersion: bad } });
        assert.equal(r.status, 400, `refused: ${bad}`);
    }
    assert.equal((await M.Sale.findById(sale._id).lean()).systemInvoiceFile, "https://example.invalid/d.pdf", "a refused request changes nothing");
    assert.equal((await call(ctl.setInvoice, seed.superAdmin, { params: { id: sid(sale._id) }, body: { systemInvoiceFile: "https://example.invalid/f.pdf", invoiceTermsVersion: v2 } })).status, 400, "first-invoice-only guard unchanged");
    assert.deepEqual(money(await M.Sale.findById(sale._id).lean()), before, "no sale money / payment / review field changed");
});
