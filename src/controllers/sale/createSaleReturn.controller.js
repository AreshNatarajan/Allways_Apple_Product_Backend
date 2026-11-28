// controllers/sale/createSaleReturn.controller.js
import mongoose from "mongoose";
import Sale from "../../models/Sale.modal.js";
import SaleReturn from "../../models/SaleReturn.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import SaleExchange from "../../models/SaleExchange.modal.js";
import BatchStock from "../../models/BatchStock.model.js";
import Inventory from "../../models/Inventory.modal.js";
import { recordStockMovement } from "../../services/purchase/recordStockMovement.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import { canAccessSaleBranch, OTHER_BRANCH_SALE_MESSAGE } from "../../services/sale/saleBranchAccess.js";
import { getOrCreateGstConfig } from "../../services/gstConfig/getOrCreateGstConfig.js";
import {
    resolveReturnPeriodDays,
    istDaysSinceSale,
    resolveReturnDeduction,
    computeReturnSettlement,
    refundStatusFor,
    buildRefundEntry,
} from "../../services/sale/saleReturnSettlement.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const buildValidationError = (message) => {
    const err = new Error(message);
    err.isValidation = true;
    return err;
};

// Another branch's sale - refused with 403 (see services/sale/saleBranchAccess.js).
const buildForbiddenError = () => {
    const err = buildValidationError(OTHER_BRANCH_SALE_MESSAGE);
    err.statusCode = 403;
    return err;
};

// ============================================================
// Sale Return - a customer returns one or more already-sold items for
// a refund. Applies immediately (no pending-approval gate) - stock goes
// back to AVAILABLE at this sale's own branch and a StockMovement
// "RETURN" row is written right here, exactly like every other
// stock-affecting action in this app. The safety net is the SAME EOD
// review as everything else on this sale (see reviewSale.controller.js) -
// this resets sale.processStatus back to PENDING_REVIEW for a non-
// SUPER_ADMIN-created return, and that one review action (approve/
// reject the sale) also cascades to any of its own SaleReturn docs
// still pending - there is no separate per-Return review anymore.
// Mirrors updateSale.controller.js's
// existing item-removal reversal mechanics exactly (same field
// assignments), just parameterized by the RETURNED quantity instead of
// always the full line quantity, since a non-serialized line can be
// partially returned across multiple separate return events.
//
// The refund recorded here is deliberately independent of the Sale's
// own paidAmount/pendingAmount/paymentStatus - the Sale stays a frozen
// historical snapshot of what was actually sold and paid, matching how
// this app already treats every other financial record. Profit & Loss/
// Dashboard integration is a separate, later phase.
//
// SETTLEMENT (services/sale/saleReturnSettlement.js):
//   - ONE item per return, so a refund can never be applied to several
//     items at once (the UI has always sent exactly one).
//   - Original Return Value = the item's lineRefundAmount.
//   - Past the return period (Global Settings > Sales Return Policy;
//     IST calendar days, computed here, never
//     client-trusted) staff may choose to keep back a Return Deduction
//     (body.deduction = { apply, amount }); within the period none is
//     allowed. The deduction is stored on its own - it is not a refund
//     payment.
//   - Final Refundable first cancels whatever the customer still owes on
//     an unpaid / part-paid sale (saleBalanceOffset); only the rest is
//     payable in cash. refundDetails is now optional - the cash refund
//     can be paid now, later, or in installments
//     (addSaleReturnRefund.controller.js) - but never more than that.
// ============================================================
export const createSaleReturnController = async (req, res) => {
    const session = await mongoose.startSession();
    try {
        session.startTransaction();

        const { id } = req.params;
        const user = req.user;
        const { items, reason, deduction } = req.body;
        const refundDetails = req.body.refundDetails ?? [];

        if (!mongoose.Types.ObjectId.isValid(id)) {
            throw buildValidationError("Invalid sale ID");
        }
        if (!reason || !reason.trim()) {
            throw buildValidationError("A return reason is required");
        }
        if (!Array.isArray(items) || items.length === 0) {
            throw buildValidationError("At least one item is required to process a return");
        }
        // One item per return: the refund, deduction and installments all
        // belong to that one item, so they can never be counted twice.
        if (items.length > 1) {
            throw buildValidationError("Return one item at a time - each return carries its own refund");
        }
        if (!Array.isArray(refundDetails)) {
            throw buildValidationError("refundDetails must be a list");
        }

        const sale = await Sale.findOne({ _id: id, isDeleted: false }).session(session);
        if (!sale) {
            throw buildValidationError("Sale not found");
        }
        if (!canAccessSaleBranch(user, sale.branchId)) {
            throw buildForbiddenError();
        }
        if (sale.status !== "COMPLETED") {
            throw buildValidationError(`Cannot process a return against a sale with status "${sale.status}"`);
        }

        // Same rules as Sale.paymentDetails (amount > 0, method enum
        // enforced by the schema), handledBy always stamped from the
        // authenticated user, never client-trusted.
        const validatedRefundDetails = refundDetails.map((r) => buildRefundEntry(r, user, (msg) => {
            throw buildValidationError(msg);
        }));
        const seenRequestIds = new Set();
        for (const r of validatedRefundDetails) {
            if (!r.clientRequestId) continue;
            if (seenRequestIds.has(r.clientRequestId)) {
                throw buildValidationError("The same refund payment was submitted twice");
            }
            seenRequestIds.add(r.clientRequestId);
        }

        // Quantity already returned per batch line, across EVERY prior
        // return of this sale - REJECTED ones included: a return puts the
        // stock back the moment it is created, and rejecting it at review
        // does not take that stock out again, so its units are no longer
        // with the customer and can't be returned a second time. Keyed by batchId - a
        // Sale.items line has no subdocument _id (saleItemSchema is
        // `{ _id: false }`), and a batchId is already unique per line
        // within one Sale (see Sale.modal.js's own comment), matching
        // how updateSale.controller.js's removedItems.nonSerialized
        // already identifies a line the same way.
        const priorReturns = await SaleReturn.find({
            saleId: sale._id,
            isDeleted: false,
        }).session(session);
        const alreadyReturnedByBatchId = new Map();
        // Value already returned per batch line (sum of prior
        // lineRefundAmount) - lets the LAST returnable units take the exact
        // remainder of the line total, so returning every unit one by one
        // reverses the line to the paisa (per-unit rounding would otherwise
        // leave 0.01-0.05 behind, e.g. 100.00 / 3 = 33.33 x 3 = 99.99).
        const alreadyRefundedByBatchId = new Map();
        for (const priorReturn of priorReturns) {
            for (const line of priorReturn.items) {
                if (line.isSerialized) continue;
                const key = String(line.batchId);
                alreadyReturnedByBatchId.set(key, (alreadyReturnedByBatchId.get(key) || 0) + line.quantity);
                alreadyRefundedByBatchId.set(key, (alreadyRefundedByBatchId.get(key) || 0) + (Number(line.lineRefundAmount) || 0));
            }
        }

        const returnItems = [];
        const serialsToRelease = [];
        const batchLinesToRelease = [];

        // Each requested line identifies EITHER a serialized unit
        // (productSerialId) OR a non-serialized batch line (batchId +
        // quantity) - never both, matching the exact same discriminated
        // shape Sale.items itself already uses.
        for (const requested of items) {
            if (requested.productSerialId) {
                // Same-bill Replacement (SaleExchange - see DEV/CLAUDE.md
                // "Naming glossary"): the unit put on this bill is the
                // replacement's newItem, which sale.items never holds. The
                // latest replacement that brought this serial in is its
                // current line (price, discount, complimentary); otherwise
                // the bill's own line.
                const replacedIn = await SaleExchange.findOne({
                    saleId: sale._id,
                    "newItem.productSerialId": requested.productSerialId,
                    isDeleted: { $ne: true },
                }).sort({ exchangedAt: -1, _id: -1 }).session(session).lean();
                const saleLine = replacedIn?.newItem
                    ? { ...replacedIn.newItem, isSerialized: true, quantity: 1 }
                    : sale.items.find(
                        (it) => it.isSerialized && String(it.productSerialId) === String(requested.productSerialId)
                    );
                if (!saleLine) {
                    throw buildValidationError("One of the selected serials no longer belongs to this sale");
                }

                const serial = await ProductSerial.findOne({
                    _id: saleLine.productSerialId,
                    saleId: sale._id,
                    status: "SOLD",
                }).session(session);
                if (!serial) {
                    throw buildValidationError(`Serial ${saleLine.serialNumber} has already been returned or reconciled elsewhere and can't be returned again.`);
                }

                const unitPrice = saleLine.sellingPrice || 0;
                // lineRefundAmount is what this return line is actually
                // "worth" (what PaymentCard.jsx's Total Returned/Net
                // Transaction Value are computed from) - NOT unitPrice
                // (the raw pre-discount sellingPrice, kept above purely
                // as a display reference of the original listed price).
                // A line with a discount applied at sale time means the
                // customer never paid unitPrice for it in the first
                // place - using it here overstated every discounted
                // return's value (and could even exceed the sale's own
                // totalAmount, driving Net Transaction Value negative,
                // which should never happen for a single fully-returned
                // item - it should bottom out at exactly 0). finalAmount
                // is the line's own frozen, already-discounted total for
                // this one unit (serialized lines are always quantity 1).
                const lineRefundAmount = round2(saleLine.finalAmount ?? unitPrice);
                // Only an accessory actually given at sale time
                // (sale.items[].complimentary) can be marked returned -
                // a requested checkbox for something never given is
                // silently ignored rather than trusted at face value.
                const givenAtSale = saleLine.complimentary || {};
                const requestedComplimentary = requested.complimentaryReturned || {};
                const complimentaryReturned = {
                    bag: !!givenAtSale.bag && !!requestedComplimentary.bag,
                    hub: !!givenAtSale.hub && !!requestedComplimentary.hub,
                    msOffice: !!givenAtSale.msOffice && !!requestedComplimentary.msOffice,
                    case: !!givenAtSale.case && !!requestedComplimentary.case,
                    temperGlass: !!givenAtSale.temperGlass && !!requestedComplimentary.temperGlass,
                    cable: !!givenAtSale.cable && !!requestedComplimentary.cable,
                    adapter: !!givenAtSale.adapter && !!requestedComplimentary.adapter,
                };
                returnItems.push({
                    productId: saleLine.productId,
                    productName: saleLine.productName,
                    isSerialized: true,
                    productSerialId: saleLine.productSerialId,
                    serialNumber: saleLine.serialNumber,
                    quantity: 1,
                    unitPrice,
                    lineRefundAmount,
                    complimentaryReturned,
                });
                serialsToRelease.push(serial);
            } else if (requested.batchId) {
                const saleLine = sale.items.find(
                    (it) => !it.isSerialized && String(it.batchId) === String(requested.batchId)
                );
                if (!saleLine) {
                    throw buildValidationError("One of the selected items no longer belongs to this sale");
                }

                const requestedQty = Number(requested.quantity) || 0;
                if (requestedQty < 1) {
                    throw buildValidationError(`Return quantity for ${saleLine.productName} must be at least 1`);
                }

                const alreadyReturned = alreadyReturnedByBatchId.get(String(saleLine.batchId)) || 0;
                const remaining = saleLine.quantity - alreadyReturned;
                if (requestedQty > remaining) {
                    throw buildValidationError(
                        `Only ${remaining} unit(s) of ${saleLine.productName} (Batch ${saleLine.batchNumber}) remain returnable`
                    );
                }
                alreadyReturnedByBatchId.set(String(saleLine.batchId), alreadyReturned + requestedQty);

                const batchStock = await BatchStock.findOne({
                    batchId: saleLine.batchId,
                    productId: saleLine.productId,
                    branchId: sale.branchId,
                }).session(session);
                if (!batchStock) {
                    throw buildValidationError(`Batch ${saleLine.batchNumber} not found for this branch`);
                }

                const unitPrice = saleLine.sellingPrice || 0;
                // Same discount-aware fix as the serialized branch above
                // (see its own comment) - saleLine.finalAmount is the
                // frozen, already-discounted total for the line's ENTIRE
                // original quantity, so it's prorated per unit first
                // (same "prorate the frozen line total" pattern
                // getReturnExchangeAdjustments.js's own GST proration
                // already uses) before scaling to however many units are
                // actually being returned here.
                const originalLineQty = saleLine.quantity > 0 ? saleLine.quantity : 1;
                const perUnitFinal = (saleLine.finalAmount ?? (unitPrice * originalLineQty)) / originalLineQty;
                const batchKey = String(saleLine.batchId);
                const alreadyRefunded = alreadyRefundedByBatchId.get(batchKey) || 0;
                const lineTotal = saleLine.finalAmount ?? (unitPrice * originalLineQty);
                // Last returnable units of the line -> exact remainder.
                const lineRefundAmount = requestedQty === remaining
                    ? round2(Math.max(0, lineTotal - alreadyRefunded))
                    : round2(perUnitFinal * requestedQty);
                alreadyRefundedByBatchId.set(batchKey, alreadyRefunded + lineRefundAmount);
                returnItems.push({
                    productId: saleLine.productId,
                    productName: saleLine.productName,
                    isSerialized: false,
                    batchId: saleLine.batchId,
                    batchNumber: saleLine.batchNumber,
                    quantity: requestedQty,
                    unitPrice,
                    lineRefundAmount,
                });
                batchLinesToRelease.push({ saleLine, batchStock, quantity: requestedQty });
            } else {
                throw buildValidationError("Each return line must include either productSerialId or batchId");
            }
        }

        // ============================================================
        // SETTLEMENT - value, optional deduction, offset against what the
        // customer still owes on the sale, and the cash refund payable.
        // ============================================================
        const returnValue = round2(returnItems.reduce((sum, it) => sum + (Number(it.lineRefundAmount) || 0), 0));
        const daysSinceSale = istDaysSinceSale(sale.saleDate || sale.createdAt, new Date());
        // Return period from Global Settings (SUPER_ADMIN-managed).
        const returnPeriodDays = resolveReturnPeriodDays(await getOrCreateGstConfig({ session }));
        const deductionResult = resolveReturnDeduction({ deduction, returnValue, daysSinceSale, periodDays: returnPeriodDays });
        if (deductionResult.error) {
            throw buildValidationError(deductionResult.error);
        }
        const { deductionChoice, returnDeduction } = deductionResult;

        // A return's offset is credited straight off Sale.pendingAmount
        // (returnCreditApplied, below). Any earlier offset NOT yet credited
        // that way is still subtracted here, so it is never counted twice.
        const recordedOffsets = round2(priorReturns.reduce((sum, r) => sum + (Number(r.saleBalanceOffset) || 0), 0));
        const priorOffsets = round2(Math.max(0, recordedOffsets - (Number(sale.returnCreditApplied) || 0)));
        const { refundableAmount, saleBalanceOffset, cashRefundable } = computeReturnSettlement({
            returnValue,
            returnDeduction,
            salePending: sale.pendingAmount,
            priorOffsets,
        });

        const refundAmount = round2(validatedRefundDetails.reduce((sum, r) => sum + r.amount, 0));
        if (refundAmount > cashRefundable) {
            throw buildValidationError(
                `Refund payments (${refundAmount}) cannot exceed the refund payable in cash (${cashRefundable})`
            );
        }
        const refundPayable = round2(cashRefundable - refundAmount);
        const refundStatus = refundStatusFor(refundAmount, cashRefundable);

        const [saleReturnDoc] = await SaleReturn.create(
            [
                {
                    saleId: sale._id,
                    saleNumber: sale.saleNumber,
                    branchId: sale.branchId,
                    items: returnItems,
                    reason: reason.trim(),
                    refundAmount,
                    refundDetails: validatedRefundDetails,
                    returnValue,
                    daysSinceSale,
                    returnPeriodDays,
                    deductionChoice,
                    returnDeduction,
                    refundableAmount,
                    saleBalanceOffset,
                    cashRefundable,
                    refundPayable,
                    refundStatus,
                    processStatus: user.role !== "SUPER_ADMIN" ? "PENDING_REVIEW" : null,
                    createdBy: user._id,
                },
            ],
            { session }
        );

        // ============================================================
        // EOD REVIEW RESET ON THE SALE ITSELF - a return is treated as
        // fresh activity on this sale that needs SUPER_ADMIN's attention
        // again, exactly like updateSale.controller.js already resets
        // review on every edit. A SUPER_ADMIN's own return needs no one
        // to review them (processStatus goes back to null, out of EOD
        // scope entirely), same rule as an edit.
        // ============================================================
        sale.processStatus = user.role !== "SUPER_ADMIN" ? "PENDING_REVIEW" : null;
        sale.reviewedBy = null;
        sale.reviewedAt = null;

        // ============================================================
        // UNPAID / PART-PAID SALE: the part of the refund that only cancels
        // what the customer still owed comes straight off pendingAmount,
        // exactly like a post-sale trade-in (createSaleTradeIn.controller.js),
        // so the sale no longer shows as unpaid. returnCreditApplied keeps
        // the audit trail; totalAmount / paidAmount are never changed.
        // ============================================================
        if (saleBalanceOffset > 0) {
            sale.pendingAmount = round2(Math.max(0, (Number(sale.pendingAmount) || 0) - saleBalanceOffset));
            sale.returnCreditApplied = round2((Number(sale.returnCreditApplied) || 0) + saleBalanceOffset);
            const credited = (Number(sale.paidAmount) || 0) > 0 || (Number(sale.tradeInCreditApplied) || 0) > 0 || sale.returnCreditApplied > 0;
            sale.paymentStatus = sale.pendingAmount <= 0 ? "PAID" : credited ? "PARTIAL" : "UNPAID";
        }
        await sale.save({ session });

        // =====================
        // APPLY - serialized: back to AVAILABLE at this sale's branch.
        // =====================
        for (const serial of serialsToRelease) {
            serial.status = "AVAILABLE";
            serial.soldAt = null;
            serial.saleId = null;
            await serial.save({ session });

            await recordStockMovement({
                type: "RETURN",
                productId: serial.productId,
                branchId: sale.branchId,
                serialId: serial._id,
                quantityDelta: 1,
                unitCost: serial.purchasePrice,
                gstApplicable: serial.gstApplicable,
                gstPercent: serial.purchaseGstPercent,
                referenceType: "SaleReturn",
                referenceId: saleReturnDoc._id,
                performedBy: user._id,
                performedByName: user.name || "",
                notes: `Serial ${serial.serialNumber} returned against ${sale.saleNumber}`,
                session,
            });
        }

        // =====================
        // APPLY - non-serialized: increment availableQuantity/decrement
        // soldQuantity, mirroring updateSale.controller.js's own
        // item-removal reversal exactly.
        // =====================
        for (const { saleLine, batchStock, quantity } of batchLinesToRelease) {
            batchStock.availableQuantity += quantity;
            batchStock.soldQuantity = Math.max(0, batchStock.soldQuantity - quantity);
            if (batchStock.status === "EXHAUSTED" && batchStock.availableQuantity > 0) {
                batchStock.status = "ACTIVE";
            }
            await batchStock.save({ session });

            const inventory = await Inventory.findOne({ productId: saleLine.productId, branchId: sale.branchId }).session(session);
            if (inventory) {
                inventory.quantity += quantity;
                await inventory.save({ session });
            }

            await recordStockMovement({
                type: "RETURN",
                productId: saleLine.productId,
                branchId: sale.branchId,
                batchId: saleLine.batchId,
                quantityDelta: quantity,
                resultingAvailableQuantity: batchStock.availableQuantity,
                unitCost: saleLine.purchasePrice,
                gstApplicable: saleLine.gstApplicable,
                gstPercent: saleLine.gstPercent,
                referenceType: "SaleReturn",
                referenceId: saleReturnDoc._id,
                performedBy: user._id,
                performedByName: user.name || "",
                notes: `${quantity} unit(s) of batch ${saleLine.batchNumber} returned against ${sale.saleNumber}`,
                session,
            });
        }

        await session.commitTransaction();
        session.endSession();

        const populatedReturn = await SaleReturn.findById(saleReturnDoc._id).populate("createdBy", "name email");

        return successResponse(res, "Return processed successfully", { saleReturn: populatedReturn }, 201);
    } catch (error) {
        // Roll back only a transaction that is still open. After a successful
        // commit the data is already saved: aborting then would throw and hide
        // the original error.
        if (session.inTransaction()) {
            await session.abortTransaction().catch((abortError) => {
                console.error("Abort Transaction Error:", abortError);
            });
        }
        session.endSession();
        console.error("Create Sale Return Error:", error);
        if (error.isValidation) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
        return errorResponse(res, error.message || "Failed to process return", 500);
    }
};
