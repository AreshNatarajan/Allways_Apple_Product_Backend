import express from 'express';
const router = express.Router();

import authMiddleware from '../../middleware/authMiddleware.js';
import onlySuperAdmin from '../../middleware/onlySuperAdmin.js';
import onlyBranchRoles from '../../middleware/onlyBranchRoles.js';
import requirePermission, { requireAnyPermission } from '../../middleware/requirePermission.js';
// Every /:id route below: the sale must be the user's own branch's (SUPER_ADMIN: any).
import requireSaleBranch from '../../middleware/requireSaleBranch.js';

// 1. Import the controller function
import { createSaleController } from '../../controllers/sale/createSale.controller.js';
import { updateSaleController } from '../../controllers/sale/updateSale.controller.js';
import { updateSaleComplimentaryController } from '../../controllers/sale/updateSaleComplimentary.controller.js';
import { getSaleByIdController } from '../../controllers/sale/getSaleById.controller.js';
import { getAllSalesController } from '../../controllers/sale/getAllSales.controller.js';
import { uploadSaleSelfieController } from '../../controllers/sale/uploadSaleSelfie.controller.js';
import { reviewSaleController } from '../../controllers/sale/reviewSale.controller.js';
import { createSaleReturnController } from '../../controllers/sale/createSaleReturn.controller.js';
import { addSaleReturnRefundController } from '../../controllers/sale/addSaleReturnRefund.controller.js';
import { getSaleReturnsController } from '../../controllers/sale/getSaleReturns.controller.js';
import { createSaleExchangeController } from '../../controllers/sale/createSaleExchange.controller.js';
import { getSaleExchangesController } from '../../controllers/sale/getSaleExchanges.controller.js';
import { getExchangeReplacementUnitController } from '../../controllers/sale/getExchangeReplacementUnit.controller.js';
import { createSaleTradeInController } from '../../controllers/sale/createSaleTradeIn.controller.js';
import { getSaleTradeInsController } from '../../controllers/sale/getSaleTradeIns.controller.js';
import { getSaleTradeInEditController, updateSaleTradeInController } from '../../controllers/sale/saleTradeInEdit.controller.js';
import { lookupShowroomExchangeUnitController } from '../../controllers/sale/lookupShowroomExchangeUnit.controller.js';
import { getSaleItemBySerialController } from '../../controllers/sale/getSaleItemBySerial.controller.js';
import { uploadSaleInvoiceController } from '../../controllers/sale/uploadSaleInvoice.controller.js';
import { setSaleInvoiceFileController } from '../../controllers/sale/setSaleInvoiceFile.controller.js';
import { downloadSaleInvoiceController } from '../../controllers/sale/downloadSaleInvoice.controller.js';
import { createCustomerShortLinkController } from '../../controllers/sale/createCustomerShortLink.controller.js';

import { statsSaleController } from '../../controllers/sale/statsSale.controller.js'

import { searchPurchasedProductWithSerialNumber } from '../../controllers/sale/searchPurchasedProductWithSerialNumber.js';


import { getAvailableProductsController } from '../../controllers/sale/getAvailableProducts.controller.js'

import { getScannerBarcodeByAvailableProductController } from '../../controllers/sale/getScannerBarcodeByAvailableProductController.js';
import { getSpecialPriceQuoteController } from '../../controllers/sale/getSpecialPriceQuote.controller.js';

// Anyone allowed to change a sale (create/edit/return/exchange/trade-in)
// may refresh its invoice - each of those flows regenerates it afterwards.
const SALE_INVOICE_PERMISSIONS = ['sale.create', 'sale.edit', 'sale.return', 'sale.exchange', 'sale.tradeIn'];


// Sale creation is BRANCH_ADMIN / STAFF only (onlyBranchRoles) -
// SUPER_ADMIN keeps full read access below (list/detail/stats, for
// oversight and EOD review) but is explicitly blocked from every
// creation-flow endpoint, rather than only failing implicitly once
// they hit the branchId-required check deeper in the controller.
router.get(
    '/scanner/:barcodeValue',
    authMiddleware,
    onlyBranchRoles,
    getScannerBarcodeByAvailableProductController
);

// Route for searching purchased products with serial number
router.get('/available-products', authMiddleware, onlyBranchRoles, getAvailableProductsController);

// Customer special pricing preview for the sale screens (list price + special
// price only - never cost or margin). See getSpecialPriceQuote.controller.js.
router.post('/special-price-quote', authMiddleware, requireAnyPermission(['sale.create', 'sale.edit', 'sale.exchange']), getSpecialPriceQuoteController);

// Route for getting sales statistics

router.get('/stats', authMiddleware, statsSaleController);

// Sale List page's serial-search lookup - two path segments, so this
// never collides with GET /:id below regardless of registration order
// (same convention as purchase.router.js's own /serial/:serialNumber).
router.get('/serial/:serialNumber', authMiddleware, getSaleItemBySerialController);

// Sale Create: verify a previously-sold showroom unit can be taken back as an exchange (read-only).
router.get('/showroom-exchange/unit/:serialNumber', authMiddleware, onlyBranchRoles, requirePermission('sale.create'), lookupShowroomExchangeUnitController);

// Add route for getting all sales
router.get('/', authMiddleware, getAllSalesController);

// Accountability selfie - part of the sale-creation flow, same
// onlyBranchRoles + requirePermission('sale.create') gate as /create
// itself, so a STAFF user with sale.create revoked can't stage a selfie
// for a sale they can no longer create either. Confirmed used only by
// the live SaleCreate flow (SelfieCaptureModal.jsx), not shared.
router.post('/upload-selfie', authMiddleware, onlyBranchRoles, requirePermission('sale.create'), uploadSaleSelfieController);

// Client-generated system invoice (see uploadSaleInvoice.controller.js's
// own doc comment). Deliberately NOT onlyBranchRoles here, unlike the
// creation flow it's normally part of - these two are plain "upload a
// PDF" / "set one URL field" utility endpoints, not a sale-creation
// action, and Sale Detail's own "Regenerate Invoice" button (NotesCard.jsx)
// needs a SUPER_ADMIN to be able to reach both too (SUPER_ADMIN already
// has full read access to any sale's Detail page, and regenerating an
// older sale's invoice against an updated template is exactly the kind
// of cross-branch oversight action they're expected to do; they just
// never create sales in the first place, which onlyBranchRoles still
// correctly blocks on the actual /create route, untouched). Persisting
// the resulting URL is a SEPARATE, narrower endpoint
// (setSaleInvoiceFileController below) so setting one field never goes
// through updateSaleController's much heavier edit-sale side effects.
router.post('/upload-invoice', authMiddleware, requireAnyPermission(SALE_INVOICE_PERMISSIONS), uploadSaleInvoiceController);
router.patch('/:id/invoice', authMiddleware, requireSaleBranch, requireAnyPermission(SALE_INVOICE_PERMISSIONS), setSaleInvoiceFileController);

// Plain read action (same access level as GET /:id below) - streams the
// already-generated invoice PDF back with a real Content-Disposition
// filename, see downloadSaleInvoice.controller.js for why this can't
// just be a direct S3 URL fetch from the browser.
router.get('/:id/invoice/download', authMiddleware, requireSaleBranch, downloadSaleInvoiceController);

// Short invoice link for "Copy Message" - same access level as GET /:id,
// which already returns the full customerLink it shortens.
router.post('/:id/customer-short-link', authMiddleware, requireSaleBranch, createCustomerShortLinkController);

// EOD review - `/:id/review` is more specific than the generic `GET
// /:id` below, but still kept ahead of it for clarity/consistency.
router.patch('/:id/review', authMiddleware, onlySuperAdmin, reviewSaleController);

// Sale Return - no onlyBranchRoles gate (unlike /create): SUPER_ADMIN
// can legitimately process a return even without owning branch
// inventory, since stock is coming back in, not being consumed from
// stock they don't have. requirePermission('sale.return') still lets
// SUPER_ADMIN through unconditionally and requires the grant for
// BRANCH_ADMIN/STAFF (defaults true, matches sale.create/sale.edit).
// No separate return-review route - a return resets the sale's own
// processStatus back to PENDING_REVIEW (see createSaleReturn.controller.js),
// and reviewSale.controller.js's one /:id/review action covers it -
// create/edit/return/exchange all share that single approve/reject,
// never their own independent one.
router.post('/:id/return', authMiddleware, requireSaleBranch, requirePermission('sale.return'), createSaleReturnController);
router.get('/:id/returns', authMiddleware, requireSaleBranch, getSaleReturnsController);
// Record one more refund payment (installment) on an existing return.
router.post('/:id/returns/:returnId/refunds', authMiddleware, requireSaleBranch, requirePermission('sale.return'), addSaleReturnRefundController);

// Sale Exchange - same reasoning as Return above (no onlyBranchRoles,
// requirePermission('sale.exchange') lets SUPER_ADMIN through
// unconditionally, no separate review route).
//
// The replacement-unit lookup below is deliberately its own endpoint,
// NOT a reuse of GET /sale/scanner/:barcodeValue - that route is
// onlyBranchRoles-gated and scopes to req.user.branchId, which blocks
// SUPER_ADMIN entirely (they have no branchId) even though SUPER_ADMIN
// is explicitly allowed to process an exchange. This scopes to the
// SALE's own branch instead, matching who's actually allowed here.
router.get('/:id/exchange-scanner/:barcodeValue', authMiddleware, requireSaleBranch, requirePermission('sale.exchange'), getExchangeReplacementUnitController);
router.post('/:id/exchange', authMiddleware, requireSaleBranch, requirePermission('sale.exchange'), createSaleExchangeController);
router.get('/:id/exchanges', authMiddleware, requireSaleBranch, getSaleExchangesController);

// Post-Sale Type 2 Exchange (Trade-In) - same reasoning as Return/
// Exchange above (no onlyBranchRoles, requirePermission('sale.tradeIn')
// lets SUPER_ADMIN through unconditionally, no separate review route -
// reviewSale.controller.js's cascade covers this too).
router.post('/:id/trade-in', authMiddleware, requireSaleBranch, requirePermission('sale.tradeIn'), createSaleTradeInController);
// Edit a sale's trade-in(s) + the customer's details (see saleTradeInEdit.controller.js).
const TRADE_IN_EDIT_PERMISSIONS = ['sale.edit', 'sale.tradeIn'];
router.get('/:id/trade-in-edit', authMiddleware, requireSaleBranch, requireAnyPermission(TRADE_IN_EDIT_PERMISSIONS), getSaleTradeInEditController);
router.put('/:id/trade-in-edit', authMiddleware, requireSaleBranch, requireAnyPermission(TRADE_IN_EDIT_PERMISSIONS), updateSaleTradeInController);
router.get('/:id/trade-ins', authMiddleware, requireSaleBranch, getSaleTradeInsController);

// Add route for getting sale by ID
router.get('/:id', authMiddleware, requireSaleBranch, getSaleByIdController);

// 2. Change the route handler to use the imported controller

// onlyBranchRoles already hard-blocks SUPER_ADMIN here (untouched,
// permanent) - requirePermission only ever evaluates for BRANCH_ADMIN/
// STAFF, who need the matching sale.create grant (defaults to true for
// both today, can be individually revoked).
router.post('/create', authMiddleware, onlyBranchRoles, requirePermission('sale.create'), createSaleController);

// Sale Edit - SUPER_ADMIN always passes; BRANCH_ADMIN/STAFF need
// sale.edit. updateSaleController still resets EOD review for a
// non-SUPER_ADMIN editor and clears it for a SUPER_ADMIN editor itself,
// unaffected by this gate.
router.put('/:id', authMiddleware, requireSaleBranch, requirePermission('sale.edit'), updateSaleController);

// Complimentary accessories of one sale unit: Given / Pending / Not applicable
// (see updateSaleComplimentary.controller.js). Same sale.edit gate as Sale
// Edit; touches only that line's complimentary flags + SaleEditHistory.
router.patch('/:id/complimentary', authMiddleware, requireSaleBranch, requirePermission('sale.edit'), updateSaleComplimentaryController);

export default router;