// ============================================================
// Regression test: selling below / at / ABOVE the configured sale price.
//
//   npm run test:sale-price-above-list
//   (optional) set TEST_MONGO_URI=mongodb://127.0.0.1:27017
//
// Real controllers against a disposable database. Branch 1 buys iPhones
// (cost 100, configured price 120, margin-scheme GST) and a keyboard batch
// (cost 100, configured 120, standard GST). A STAFF user then:
//   1  sells serialized units at 110 / 120 / 125 / 130
//   2  sells the batch at 110 / 120 / 125 / 130 (qty 2 each)
//   3  is still refused below cost and with a negative discount
//   4  cannot sell or edit across branches
//   5  edits existing serialized lines above / below their price
//   6  edits an existing batch line above its price
//   7  adds new items above / below the configured price in Sale Edit
// Every case checks the sale line, totals, payable/paid, GST and profit
// carry the ACTUAL price, and that the configured price on ProductSerial /
// BatchStock never changes.
//
// Runs against a NEW, EMPTY local database:  shopping-app-test-spa-<14 digits>
// Safety - refuses to run (nothing written) unless ALL hold:
//   - TEST_MONGO_URI is a plain mongodb:// URI to 127.0.0.1 / localhost
//     (never mongodb+srv / Atlas), and carries no database name of its own
//   - the database name is exactly shopping-app-test-spa-<14 digits>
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
const DB_NAME = `shopping-app-test-spa-${RUN_ID}`;
const DB_NAME_RULE = /^shopping-app-test-spa-\d{14}$/;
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
if (!process.env.JWT_SECRET) process.env.JWT_SECRET = "sale-price-above-list-regression-test-only";

const mongoose = (await import("mongoose")).default;
mongoose.set("autoIndex", false);
mongoose.set("autoCreate", false);

const CONFIGURED = 120;
const COST = 100;
const GST = 18;
const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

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

let snSeq = 0;
const nextSn = (tag) => `${tag}${RUN_ID}${String(++snSeq).padStart(3, "0")}`;
const cash = (amount) => ({ amount, paymentDate: new Date().toISOString(), paymentMethod: "CASH", notes: "", attachments: [] });
const selfie = { key: "test/selfie.jpg", url: "https://example.invalid/selfie.jpg" };

// What Sale Create sends for a typed price (shopping-frontend
// src/pages/sale/SaleCreate/utils/saleLinePricing.js): the reference -
// the configured price, or the typed price itself when it is above it -
// plus the shortfall below the configured price as the discount.
const createPayloadPrice = (typed, quantity = 1) => ({
    sellingPrice: typed > CONFIGURED ? typed : CONFIGURED,
    discount: round2(Math.max(0, CONFIGURED - typed) * quantity),
});

// Showroom unit: bought at COST, configured (listed) at CONFIGURED.
const buySerial = async (user) => {
    const serialNumber = nextSn("SPA");
    await ok("purchase serial", call(ctl.createPurchase, user, { body: {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "sale price above list regression test",
        invoiceFile: null, roundOff: false, paidAmount: COST, paymentStatus: "PAID",
        paymentDetails: [cash(COST)],
        items: [{ productId: sid(seed.phone._id), modelNumber: "TEST-SPA", serialNumber, purchasePrice: COST, sellingPrice: CONFIGURED, gstApplicable: true,
            description: { main: "showroom unit", second: "" }, images: [], notes: "", mdm: false, icloud: false }],
    } }), 201);
    const serial = await M.ProductSerial.findOne({ serialNumber }).lean();
    assert.ok(serial && serial.status === "AVAILABLE", "serial available");
    assert.equal(serial.sellingPrice, CONFIGURED, "configured price stored on the serial");
    return serial;
};

const buyBatch = async (user, quantity) => {
    const r = await ok("purchase batch", call(ctl.createPurchase, user, { body: {
        vendorId: sid(seed.vendor._id), reference: "TEST", purchaseDate: new Date().toISOString(), notes: "sale price above list regression test",
        invoiceFile: null, roundOff: false, paidAmount: quantity * COST, paymentStatus: "PAID",
        paymentDetails: [cash(quantity * COST)],
        items: [{ productId: sid(seed.keyboard._id), quantity, purchasePrice: COST, sellingPrice: CONFIGURED, purchaseGstPercent: 0 }],
    } }), 201);
    const row = await M.BatchStock.findOne({ purchaseId: r.data.purchase._id, branchId: user.branchId }).lean();
    assert.ok(row, "batch row created");
    assert.equal(row.sellingPrice, CONFIGURED, "configured price stored on the batch");
    return row;
};

const sellSerial = (user, serial, item, { tag, paid, customer = seed.customer1 }) =>
    call(ctl.createSale, user, { body: {
        customerId: sid(customer._id), saleDate: new Date().toISOString(), notes: tag,
        handledByUserId: sid(user._id), selfie,
        paymentDetails: paid > 0 ? [cash(paid)] : [],
        items: [{ productId: sid(seed.phone._id), isSerialized: true, productSerialId: sid(serial._id), serialNumber: serial.serialNumber, ...item }],
    } });

const sellBatch = (user, batch, quantity, item, { tag, paid }) =>
    call(ctl.createSale, user, { body: {
        customerId: sid(seed.customer1._id), saleDate: new Date().toISOString(), notes: tag,
        handledByUserId: sid(user._id), selfie,
        paymentDetails: paid > 0 ? [cash(paid)] : [],
        items: [{ productId: sid(seed.keyboard._id), isSerialized: false, quantity, ...item,
            batches: [{ batchId: sid(batch.batchId), batchNumber: batch.batchNumber, quantity }] }],
    } });

const saleByTag = (tag) => M.Sale.findOne({ notes: tag }).lean();
const editSale = (user, sale, body) => call(ctl.updateSale, user, { params: { id: sid(sale._id) }, body });
const counts = async () => ({
    sales: await M.Sale.countDocuments({}),
    available: await M.ProductSerial.countDocuments({ status: "AVAILABLE" }),
});

// Expected stored values for one serialized line (margin-scheme GST).
const serialLine = (reference, discount) => {
    const actual = round2(reference - discount);
    const profit = round2(reference - COST - discount);
    return { sellingPrice: reference, discount, subtotal: reference, finalAmount: actual, profit, gstAmount: profit > 0 ? round2((profit * GST) / 100) : 0 };
};
// Expected stored values for one batch line (standard GST on top).
const batchLine = (reference, lineDiscount, quantity) => {
    const subtotal = round2(reference * quantity);
    const taxable = subtotal - lineDiscount;
    const gstAmount = round2((taxable * GST) / 100);
    return { sellingPrice: reference, discount: lineDiscount, quantity, subtotal, gstAmount, finalAmount: round2(taxable + gstAmount), profit: round2((reference - COST) * quantity - lineDiscount) };
};
const assertLine = (line, expected, label) => {
    for (const [k, v] of Object.entries(expected)) assert.equal(line[k], v, `${label}: line.${k}`);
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
        createSale: (await imp("controllers/sale/createSale.controller.js")).createSaleController,
        updateSale: (await imp("controllers/sale/updateSale.controller.js")).updateSaleController,
    };

    const b1 = new mongoose.Types.ObjectId();
    const b2 = new mongoose.Types.ObjectId();
    const mkUser = async (name, role, branchId) => {
        const doc = await M.User.create({ name, email: `${name.toLowerCase().replace(/\W+/g, "-")}-${RUN_ID}@regression.invalid`, password: crypto.randomBytes(24).toString("hex"), role, branchId, isActive: true, permissions: {} });
        return { ...doc.toObject(), _id: doc._id, id: String(doc._id), permissions: {} };
    };
    const admin1 = await mkUser("TEST SPA Admin 1", "BRANCH_ADMIN", b1);
    const staff1 = await mkUser("TEST SPA Staff 1", "STAFF", b1);
    const staff2 = await mkUser("TEST SPA Staff 2", "STAFF", b2);
    await M.Branch.create({ _id: b1, name: "TEST SPA Branch 1", code: "TSPA1", isActive: true, createdBy: admin1._id });
    await M.Branch.create({ _id: b2, name: "TEST SPA Branch 2", code: "TSPA2", isActive: true, createdBy: admin1._id });
    // Margin-scheme GST on serialized units, standard GST on batches.
    await M.GstConfig.create({ marginSchemeRate: GST, standardRate: GST });
    const vendor = await M.Vendor.create({ name: "TEST Vendor", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const phone = await M.Product.create({ name: "TEST iPhone SPA", category: "MOBILE", isSerialized: true, hsnCode: "8517", modelNumber: "TEST-SPA", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const keyboard = await M.Product.create({ name: "TEST Keyboard SPA", category: "ACCESSORY", isSerialized: false, hsnCode: "8471", isActive: true, createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const customer1 = await M.Customer.create({ branchId: b1, name: "TEST Customer 1", mobile: "9000000005", createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    const customer2 = await M.Customer.create({ branchId: b2, name: "TEST Customer 2", mobile: "9000000006", createdBy: admin1._id, createdByRole: "BRANCH_ADMIN" });
    seed = { b1: sid(b1), b2: sid(b2), admin1, staff1, staff2, vendor, phone, keyboard, customer1, customer2, serialSales: {}, batchSales: {} };
    seed.batch = await buyBatch(admin1, 20);
    console.log(`Test database: ${DB_NAME} (left in place after the run)`);
});

after(async () => { await mongoose.disconnect().catch(() => {}); });

test("1. STAFF sells serialized at 110 / 120 / 125 / 130 (configured 120): the sale carries the actual price", async () => {
    for (const typed of [110, 120, 125, 130]) {
        const unit = await buySerial(seed.admin1);
        const tag = `spa-serial-${typed}-${RUN_ID}`;
        const price = createPayloadPrice(typed);
        const r = await sellSerial(seed.staff1, unit, price, { tag, paid: typed });
        assert.equal(r.status, 201, `${typed}: ${r.message}`);
        const sale = await saleByTag(tag);
        const expected = serialLine(price.sellingPrice, price.discount);
        assertLine(sale.items[0], expected, `${typed}`);
        assert.equal(sale.items[0].finalAmount, typed, `${typed}: billed at the actual price`);
        assert.equal(sale.items[0].profit, typed - COST, `${typed}: profit on the actual price`);
        assert.equal(sale.subtotalAmount, price.sellingPrice);
        assert.equal(sale.totalDiscount, price.discount);
        assert.equal(sale.totalAmount, typed, `${typed}: payable = actual price`);
        assert.equal(sale.totalProfit, typed - COST);
        assert.equal(sale.totalGstAmount, expected.gstAmount);
        assert.equal(sale.paidAmount, typed);
        assert.equal(sale.pendingAmount, 0);
        assert.equal(sale.paymentStatus, "PAID");
        assert.equal(sid(sale.branchId), seed.b1, "sale on the seller's own branch");
        const after = await M.ProductSerial.findById(unit._id).lean();
        assert.equal(after.status, "SOLD");
        assert.equal(after.sellingPrice, CONFIGURED, `${typed}: configured price unchanged`);
        seed.serialSales[typed] = { sale, unit };
    }
    // Below and equal are exactly today's behaviour.
    assert.deepEqual([seed.serialSales[110].sale.items[0].sellingPrice, seed.serialSales[110].sale.items[0].discount], [120, 10]);
    assert.deepEqual([seed.serialSales[120].sale.items[0].sellingPrice, seed.serialSales[120].sale.items[0].discount], [120, 0]);
});

test("2. STAFF sells a batch (qty 2) at 110 / 120 / 125 / 130: line, GST, payable and profit follow the actual price", async () => {
    const quantity = 2;
    for (const typed of [110, 120, 125, 130]) {
        const tag = `spa-batch-${typed}-${RUN_ID}`;
        const price = createPayloadPrice(typed, quantity);
        const expected = batchLine(price.sellingPrice, price.discount, quantity);
        const r = await sellBatch(seed.staff1, seed.batch, quantity, price, { tag, paid: expected.finalAmount });
        assert.equal(r.status, 201, `${typed}: ${r.message}`);
        const sale = await saleByTag(tag);
        assertLine(sale.items[0], expected, `${typed}`);
        assert.equal(round2(sale.items[0].subtotal - sale.items[0].discount), typed * quantity, `${typed}: taxable = actual x qty`);
        assert.equal(sale.items[0].profit, (typed - COST) * quantity, `${typed}: profit on the actual price`);
        assert.equal(sale.totalAmount, expected.finalAmount);
        assert.equal(sale.totalGstAmount, expected.gstAmount);
        assert.equal(sale.paidAmount, expected.finalAmount);
        assert.equal(sale.paymentStatus, "PAID");
        seed.batchSales[typed] = sale;
    }
    const after = await M.BatchStock.findById(seed.batch._id).lean();
    assert.equal(after.availableQuantity, 12, "20 - 4 sales x 2");
    assert.equal(after.sellingPrice, CONFIGURED, "configured batch price unchanged");
});

test("3. below cost and a negative discount are still refused, nothing written", async () => {
    const unit = await buySerial(seed.admin1);
    const before = await counts();
    const belowCost = await sellSerial(seed.staff1, unit, createPayloadPrice(95), { tag: `spa-below-${RUN_ID}`, paid: 0 });
    assert.equal(belowCost.status, 400);
    assert.match(belowCost.message || "", /below the purchase price/);
    const negative = await sellSerial(seed.staff1, unit, { sellingPrice: CONFIGURED, discount: -5 }, { tag: `spa-neg-${RUN_ID}`, paid: 0 });
    assert.equal(negative.status, 400);
    assert.match(negative.message || "", /Discount cannot be negative/);
    const batchBelow = await sellBatch(seed.staff1, seed.batch, 1, createPayloadPrice(95, 1), { tag: `spa-batch-below-${RUN_ID}`, paid: 0 });
    assert.equal(batchBelow.status, 400);
    assert.match(batchBelow.message || "", /below the purchase price/);
    assert.deepEqual(await counts(), before, "no sale written, unit still available");
    assert.equal((await M.ProductSerial.findById(unit._id).lean()).status, "AVAILABLE");
    seed.spareUnit = unit;
});

test("4. branch isolation: another branch can neither sell nor edit Branch 1's stock above list", async () => {
    const before = await counts();
    const r = await sellSerial(seed.staff2, seed.spareUnit, createPayloadPrice(130), { tag: `spa-b2-${RUN_ID}`, paid: 130, customer: seed.customer2 });
    assert.equal(r.status, 400);
    assert.match(r.message || "", /not available at this branch/);
    assert.deepEqual(await counts(), before);
    const unit = await M.ProductSerial.findById(seed.spareUnit._id).lean();
    assert.equal(unit.status, "AVAILABLE");
    assert.equal(sid(unit.currentBranchId), seed.b1);

    const target = seed.serialSales[120];
    const edit = await editSale(seed.staff2, target.sale, { itemCorrections: { serialized: [{ productSerialId: sid(target.unit._id), finalPrice: 135 }] } });
    assert.equal(edit.status, 403);
    assert.match(edit.message || "", /another branch/);
    const unchanged = await M.Sale.findById(target.sale._id).lean();
    assert.equal(unchanged.totalAmount, 120);
    assert.equal(unchanged.items[0].sellingPrice, 120);
});

test("5. Sale Edit, existing serialized lines: above is allowed, below unchanged", async () => {
    // 120 -> 135: above its price, previously refused.
    {
        const { sale, unit } = seed.serialSales[120];
        await ok("edit 120 -> 135", editSale(seed.staff1, sale, { itemCorrections: { serialized: [{ productSerialId: sid(unit._id), finalPrice: 135 }] }, paymentDetails: [cash(135)] }));
        const s = await M.Sale.findById(sale._id).lean();
        assertLine(s.items[0], serialLine(135, 0), "120 -> 135");
        assert.equal(s.totalAmount, 135);
        assert.equal(s.totalProfit, 35);
        assert.equal(s.paidAmount, 135);
        assert.equal(s.paymentStatus, "PAID");
        assert.equal((await M.ProductSerial.findById(unit._id).lean()).sellingPrice, CONFIGURED, "configured price unchanged");
    }
    // 110 (120 less 10) -> 115: below - same as before the fix.
    {
        const { sale, unit } = seed.serialSales[110];
        await ok("edit 110 -> 115", editSale(seed.staff1, sale, { itemCorrections: { serialized: [{ productSerialId: sid(unit._id), finalPrice: 115 }] }, paymentDetails: [cash(115)] }));
        const s = await M.Sale.findById(sale._id).lean();
        assertLine(s.items[0], serialLine(120, 5), "110 -> 115");
        assert.equal(s.totalAmount, 115);
    }
    // 125 (sold above list) -> 120: the stored 125 stays the reference, so
    // the line reads 125 less 5 - the amount, GST and profit use the actual 120.
    {
        const { sale, unit } = seed.serialSales[125];
        await ok("edit 125 -> 120", editSale(seed.staff1, sale, { itemCorrections: { serialized: [{ productSerialId: sid(unit._id), finalPrice: 120 }] }, paymentDetails: [cash(120)] }));
        const s = await M.Sale.findById(sale._id).lean();
        assertLine(s.items[0], serialLine(125, 5), "125 -> 120");
        assert.equal(s.totalAmount, 120);
        assert.equal(s.totalProfit, 20);
    }
});

test("6. Sale Edit, existing batch line: 120 x 2 -> 130 x 2 is allowed", async () => {
    const sale = seed.batchSales[120];
    const line = sale.items[0];
    const expected = batchLine(130, 0, 2);
    await ok("edit batch 120 -> 130", editSale(seed.staff1, sale, { itemCorrections: { nonSerialized: [{ batchId: sid(line.batchId), finalPrice: 130 }] }, paymentDetails: [cash(expected.finalAmount)] }));
    const s = await M.Sale.findById(sale._id).lean();
    assertLine(s.items[0], expected, "batch 120 -> 130");
    assert.equal(s.totalAmount, expected.finalAmount);
    assert.equal(s.paymentStatus, "PAID");
    const batch = await M.BatchStock.findById(seed.batch._id).lean();
    assert.equal(batch.availableQuantity, 12, "quantity unchanged, no stock moved");
    assert.equal(batch.sellingPrice, CONFIGURED, "configured batch price unchanged");
});

test("7. Sale Edit, new items: above the configured price is allowed, below unchanged", async () => {
    const { sale } = seed.serialSales[130];
    const a = await buySerial(seed.admin1);
    const b = await buySerial(seed.admin1);
    const c = await buySerial(seed.admin1);
    const batchExpected = batchLine(125, 0, 2);
    const total = round2(130 + 130 + 128 + 110 + batchExpected.finalAmount);
    await ok("add new items", editSale(seed.staff1, sale, {
        newItems: {
            serialized: [
                // what Sale Edit sends for 130 typed: reference 130 + final 130
                { productId: sid(seed.phone._id), serialNumber: a.serialNumber, sellingPrice: 130, finalPrice: 130 },
                // a client sending the configured price as the reference: the backend itself lifts it
                { productId: sid(seed.phone._id), serialNumber: b.serialNumber, sellingPrice: CONFIGURED, finalPrice: 128 },
                // below: unchanged discount behaviour
                { productId: sid(seed.phone._id), serialNumber: c.serialNumber, sellingPrice: CONFIGURED, finalPrice: 110 },
            ],
            nonSerialized: [
                { productId: sid(seed.keyboard._id), batchId: sid(seed.batch.batchId), quantity: 2, sellingPrice: CONFIGURED, finalPrice: 125 },
            ],
        },
        paymentDetails: [cash(total)],
    }));
    const s = await M.Sale.findById(sale._id).lean();
    const lineFor = (unit) => s.items.find((it) => sid(it.productSerialId) === sid(unit._id));
    assertLine(lineFor(a), serialLine(130, 0), "new 130");
    assertLine(lineFor(b), serialLine(128, 0), "new 128 (reference lifted by the backend)");
    assertLine(lineFor(c), serialLine(120, 10), "new 110 (below)");
    assertLine(s.items.find((it) => !it.isSerialized), batchExpected, "new batch 125 x 2");
    assert.equal(s.items.length, 5);
    assert.equal(s.totalAmount, total);
    assert.equal(s.paidAmount, total);
    assert.equal(s.paymentStatus, "PAID");
    for (const unit of [a, b, c]) {
        const after = await M.ProductSerial.findById(unit._id).lean();
        assert.equal(after.status, "SOLD");
        assert.equal(after.sellingPrice, CONFIGURED, "configured price unchanged");
    }
    const batch = await M.BatchStock.findById(seed.batch._id).lean();
    assert.equal(batch.availableQuantity, 10);
    assert.equal(batch.sellingPrice, CONFIGURED);
});

test("8. a typed price of 0 is still refused in Sale Edit", async () => {
    const { sale, unit } = seed.serialSales[130];
    const r = await editSale(seed.staff1, sale, { itemCorrections: { serialized: [{ productSerialId: sid(unit._id), finalPrice: 0 }] } });
    assert.equal(r.status, 400);
    assert.match(r.message || "", /Selling price must be greater than 0/);
});
