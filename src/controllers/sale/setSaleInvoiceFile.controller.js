// controllers/sale/setSaleInvoiceFile.controller.js
import mongoose from "mongoose";
import crypto from "crypto";
import Sale from "../../models/Sale.modal.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import { canAccessSaleBranch, OTHER_BRANCH_SALE_MESSAGE } from "../../services/sale/saleBranchAccess.js";
import { sendSaleInvoiceEmail } from "../../services/email/sendSaleInvoiceEmail.js";
import { buildCustomerLink } from "../../config/customerApp.js";

// Sending is paused for now - free personal Gmail (no owned domain, no
// SPF/DKIM/DMARC) gets real invoice emails flagged as spam by the
// receiving side (confirmed live: a plain test send got a clean Gmail
// 250 OK but still landed in the recipient's spam folder). All of the
// email logic below (mailer.js, sendSaleInvoiceEmail.js, the token/
// customerLink generation, the toast) stays fully intact and wired up -
// this is the ONE switch to flip back to true once a real business
// domain + email hosting + SPF/DKIM/DMARC are set up.
const EMAIL_SENDING_ENABLED = false;

// Persists the client-generated system invoice's S3 URL onto the sale -
// deliberately its own narrow endpoint rather than routed through
// PUT /sale/:id (updateSaleController), which recomputes payments/stock/
// EOD review and would be a much bigger blast radius for setting one
// field. Touches ONLY systemInvoiceFile (+ the regenerate-only audit
// pair below), nothing else - no review reset, no recompute, matching
// this project's existing narrow-endpoint convention (see
// reviewSaleController's equally narrow scope).
//
// First-time generation is still "invoiced exactly once" (same guard the
// old server-side generator used to enforce, generateSaleInvoicePdf.js,
// now removed) - a sale is never silently re-invoiced. The one deliberate
// exception is `regenerate: true`, sent ONLY from the Sale Detail page's
// own "Regenerate Invoice" action (see NotesCard.jsx) - staff explicitly
// picks one sale and asks for its invoice to be re-rendered against
// whatever the CURRENT Invoice.jsx template looks like today (e.g. after
// the template itself changed and older sales' stored PDFs are now
// stale). Without that flag, the original overwrite guard still applies
// unchanged.
export const setSaleInvoiceFileController = async (req, res) => {
    try {
        const { id } = req.params;
        const { systemInvoiceFile, regenerate, invoiceTermsVersion } = req.body;
        const user = req.user;

        if (!mongoose.Types.ObjectId.isValid(id)) {
            return errorResponse(res, "Invalid sale ID", 400);
        }
        if (!systemInvoiceFile || typeof systemInvoiceFile !== "string") {
            return errorResponse(res, "A valid invoice URL is required", 400);
        }
        // The Terms & Conditions version printed in THIS PDF (the
        // termsUpdatedAt from the same Global Settings response its terms
        // came from - see generateSaleInvoicePdf.js). null/absent = no
        // terms page. Stored with the file, never derived here from
        // today's settings, so it can't disagree with the PDF.
        let termsVersion = null;
        if (invoiceTermsVersion !== undefined && invoiceTermsVersion !== null && invoiceTermsVersion !== "") {
            termsVersion = new Date(invoiceTermsVersion);
            if (typeof invoiceTermsVersion !== "string" || Number.isNaN(termsVersion.getTime()) || termsVersion.getTime() > Date.now() + 60000) {
                return errorResponse(res, "Invalid invoice terms version", 400);
            }
        }

        const sale = await Sale.findOne({ _id: id, isDeleted: false })
            .populate("customerId", "name email")
            .populate("branchId", "name phones");
        if (!sale) {
            return errorResponse(res, "Sale not found", 404);
        }
        if (!canAccessSaleBranch(user, sale.branchId)) {
            return errorResponse(res, OTHER_BRANCH_SALE_MESSAGE, 403);
        }
        if (sale.systemInvoiceFile && !regenerate) {
            return errorResponse(res, "This sale already has a system invoice - it cannot be regenerated or overwritten.", 400);
        }

        const isFirstInvoice = !regenerate;

        sale.systemInvoiceFile = systemInvoiceFile;
        sale.invoiceTermsVersion = termsVersion;
        if (regenerate) {
            sale.systemInvoiceUpdatedBy = user._id;
            sale.systemInvoiceUpdatedAt = new Date();
        }
        // Lazily backfilled for any sale that doesn't have one yet
        // (every sale reaching this point is about to be, or already
        // was, emailed to its customer) - cryptographically random,
        // never derived from saleId/customerId/a timestamp. Stable once
        // set: a later regenerate never rotates it, so a link already
        // emailed to a customer keeps working.
        if (!sale.customerAccessToken) {
            sale.customerAccessToken = crypto.randomBytes(32).toString("hex");
        }
        await sale.save();

        // Fire-and-forget, only on the genuine first invoice (never on a
        // later "Regenerate Invoice") - deliberately not awaited, so a
        // slow/failed email can never delay or fail this response. The
        // invoice itself is already generated by the time the frontend
        // reaches this endpoint (see generateSaleInvoicePdf.js), so this
        // is "after sale + invoice", not part of sale creation itself.
        if (isFirstInvoice && EMAIL_SENDING_ENABLED) {
            const customer = sale.customerSnapshot?.name ? sale.customerSnapshot : (sale.customerId || {});
            sendSaleInvoiceEmail({
                to: customer.email,
                customerName: customer.name,
                saleNumber: sale.saleNumber,
                // What the customer pays - products + any card convenience fee.
                totalAmount: (sale.totalAmount || 0) + (sale.convenienceFee || 0),
                invoiceUrl: sale.systemInvoiceFile,
                branchId: sale.branchId?._id || sale.branchId,
                branchPhone: sale.branchId?.phones?.[0] || "",
                customerLink: buildCustomerLink(sale.customerAccessToken),
            });
        }

        return successResponse(res, regenerate ? "System invoice regenerated successfully" : "System invoice saved successfully", {
            _id: sale._id,
            systemInvoiceFile: sale.systemInvoiceFile,
            systemInvoiceUpdatedAt: sale.systemInvoiceUpdatedAt,
            // Inline, not populated from the DB - the caller already IS
            // this user, so there's no need for a follow-up query just to
            // show "regenerated by <name>" immediately in the UI.
            systemInvoiceUpdatedBy: regenerate ? { _id: user._id, name: user.name || "" } : sale.systemInvoiceUpdatedBy,
        });
    } catch (error) {
        console.error("Set Sale Invoice File Error:", error);
        return errorResponse(res, "Failed to save system invoice", 500);
    }
};
