import "dotenv/config";

import { requestLogger, registerProcessErrorLogging } from "./middleware/requestLogger.js";
import dns from "node:dns";
dns.setServers(["1.1.1.1", "8.8.8.8"]);


import express from "express";
import dotenv from "dotenv";
import cors from "cors";
import http from "http";
import connectDB from "./config/db.js";
import path from "path";
import fileUpload from "express-fileupload";
import { initSocket } from "./socket/index.js";

// dotenv.config();


/////

const app = express();

// Trust the first proxy hop (e.g. Render) so req.ip / X-Forwarded-For
// reflect the real client IP instead of the proxy's address.
app.set('trust proxy', 1);

const allowedOrigins = [
    "http://localhost:5173",
    "http://localhost:5174",
    // shopping-commerce (customer storefront) dev server - fixed port,
    // see shopping-commerce/vite.config.js.
    "http://localhost:5180",
    // shopping-invoice (customer invoice download app): its dev server
    // (fixed port, see shopping-invoice/vite.config.js), the live site,
    // and any INVOICE_APP_URL override (see config/customerApp.js).
    "http://localhost:5190",
    "https://shopping-invoice.onrender.com",
    ...(process.env.INVOICE_APP_URL ? [process.env.INVOICE_APP_URL.replace(/\/+$/, "")] : []),
    // "https://shopping-frontend-c82v.onrender.com",
    "https://allways-apple-products-frontend.onrender.com",
    "https://always-apple-products-shopping.onrender.com",
    "https://always-apple-products-e-commerce.onrender.com"
];

app.use(cors({
    origin: allowedOrigins,
    credentials: true,
    // Content-Disposition isn't in the CORS response-header safelist, so
    // without this the browser silently withholds it from JS (fetch/axios
    // reads an empty header) even though the server sent it - breaks
    // downloadSaleInvoiceController's custom filename entirely.
    exposedHeaders: ["Content-Disposition"],
}));



// Database Connection
connectDB();

// Middlewares
registerProcessErrorLogging();
app.use(requestLogger); // dev terminal request/error log - see middleware/requestLogger.js
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(fileUpload());


import authMiddleware from "./middleware/authMiddleware.js";

// Routes

import authRouter from "./routes/auth/authRouter.js";

import productRouter from "./routes/product/product.router.js";
import productSerialRouter from "./routes/productSerial/productSerial.router.js";
import noteTemplateRouter from "./routes/noteTemplate/noteTemplate.router.js";
import inventoryRouter from "./routes/inventory/inventory.router.js";
import purchaseRouter from "./routes/purchase/purchase.router.js";
import saleRouter from "./routes/sale/sale.router.js";
import vendorRouter from "./routes/vendor/vendor.router.js";
import customerRouter from "./routes/customer/customer.router.js";
import gstConfigRouter from "./routes/gstConfig/gstConfig.router.js";
import purchasedProductRouter from './routes/purchasedProduct/purchasedProduct.router.js'
import dashboardRouter from './routes/dashboard/dashboard.router.js'
import branchRouter from './routes/branch/branch.router.js'
import reportsRouter from './routes/reports/reports.router.js'
import analyticsRouter from './routes/analytics/analytics.router.js'
import PendingReceiveRouter from "./routes/pendingReceives/pendingReceives.router.js";
// import branchDropdown from './routes/branch/branchDropdown.router.js'

import PendingHistory from './routes/pendingReceivesHistory/pendingReceivesHistory.router.js'


import transferRouter from './routes/transfer/transfer.router.js'


import userRouter from "./routes/users/user.router.js";
import storefrontRouter from "./routes/storefront/storefront.router.js";
import publicStorefrontRouter from "./routes/storefront/publicStorefront.router.js";
import productShareRouter from "./routes/storefront/productShare.router.js";
import serviceVendorRouter from "./routes/serviceVendor/serviceVendor.router.js";
import serviceRouter from "./routes/service/service.router.js";
import publicCustomerAccessRouter from "./routes/customerAccess/publicCustomerAccess.router.js";

app.use(
    "/uploads",
    express.static(
        path.join(
            process.cwd(),
            "src/uploads"
        )
    )
);



console.log("SERVER FILE LOADED");

console.log("AWS REGION:", process.env.AWS_REGION);
console.log(
    "ACCESS KEY:",
    process.env.AWS_ACCESS_KEY_ID
        ? "Loaded"
        : "Missing"
);
console.log(
    "SECRET KEY:",
    process.env.AWS_SECRET_ACCESS_KEY
        ? "Loaded"
        : "Missing"
);
console.log(
    "BUCKET:",
    process.env.AWS_S3_BUCKET_NAME
);

app.get("/", (req, res) => {
    res.send("API Running...");
});

// Test Route
app.get("/", authMiddleware, (req, res) => {
    res.send("API Running...");
});

app.get("/isrunning", authMiddleware, (req, res) => {
    res.send("API Running...");
});


// all paths

app.use("/api/auth", authRouter);
app.use("/api/product", productRouter);
app.use("/api/product-serial", productSerialRouter);
app.use("/api/note-template", noteTemplateRouter);
app.use("/api/inventory", inventoryRouter);
app.use("/api/purchase", purchaseRouter);
app.use("/api/sale", saleRouter);
app.use("/api/vendor", vendorRouter);
app.use("/api/customer", customerRouter);
app.use("/api/gst-config", gstConfigRouter);
app.use('/api/purchased-product', purchasedProductRouter)
app.use('/api/dashboard', dashboardRouter)
app.use('/api/PendingReceive' , PendingReceiveRouter);

app.use('/api/receive-history', PendingHistory);

app.use('/api/transfers', transferRouter);

app.use('/api/user', userRouter);


console.log('Branch routes imported successfully');
app.use('/api/branch', branchRouter)
console.log('Branch routes mounted at /api/branch');
app.use('/api/reports', reportsRouter);
app.use('/api/analytics', analyticsRouter);
app.use('/api/storefront', storefrontRouter);
// PUBLIC - no authMiddleware, consumed by shopping-commerce. Kept as
// its own top-level mount (not nested under /api/storefront) so the
// "this whole prefix needs no login" boundary is obvious at a glance.
app.use('/api/public/storefront', publicStorefrontRouter);
// PUBLIC - shared storefront product links with a per-product link
// preview (see productShare.controller.js). Short top-level path on
// purpose: it's the URL customers see in WhatsApp.
app.use('/p', productShareRouter);
// PUBLIC - no authMiddleware, consumed by shopping-commerce's
// /customer/:token page. A DIFFERENT prefix from the existing
// (authenticated, staff-only) /api/customer CRM router above -
// deliberately not nested under it, same "obvious at a glance" reason
// as /api/public/storefront.
app.use('/api/public/customer', publicCustomerAccessRouter);

// Service module - deliberately separate from Transfer and from Vendor
// (Service Vendor is its own concept, not the purchase-supplier
// Vendor). See models/Service.modal.js.
app.use('/api/service-vendor', serviceVendorRouter);
app.use('/api/service', serviceRouter);

import notificationRouter from "./routes/notification/notification.router.js";
// Transfer-only for now (see socket/index.js and
// services/notification/notifyTransferEvent.js) - Purchase/Sale/
// Returns/Service/Stock notifications are a later task against this
// same model/routes, not implemented here.
app.use('/api/notifications', notificationRouter);

const PORT = process.env.PORT || 5000;




// http.createServer(app) instead of app.listen(...) directly - the only
// change needed to also attach Socket.IO (initSocket) to the exact same
// server/port, no separate process or port.
const httpServer = http.createServer(app);
initSocket(httpServer, allowedOrigins);

httpServer.listen(PORT, () => {
    console.log(`Server running on port http://localhost:${PORT}`);
});