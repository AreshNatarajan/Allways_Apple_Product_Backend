// controllers/sale/addSaleReturnRefund.controller.js
import mongoose from "mongoose";
import Sale from "../../models/Sale.modal.js";
import SaleReturn from "../../models/SaleReturn.modal.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import { canAccessSaleBranch, OTHER_BRANCH_SALE_MESSAGE } from "../../services/sale/saleBranchAccess.js";
import { refundStatusFor, buildRefundEntry } from "../../services/sale/saleReturnSettlement.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const buildValidationError = (message, statusCode = 400) => {
    const err = new Error(message);
    err.isValidation = true;
    err.statusCode = statusCode;
    return err;
};

// ============================================================
// Record one more refund payment (installment) against an existing Sale
// Return. Payments are only ever added - earlier entries are never edited
// or removed, so the full payment history stays on the return.
//
//   - Only returns created with the settlement fields (cashRefundable set)
//     accept installments; older returns were settled in full when made.
//   - Paid so far + this payment may never exceed cashRefundable.
//   - clientRequestId makes the call idempotent: the same request sent
//     twice (double-click, retry) records the payment once and returns the
//     same result.
//   - Recording a payment does not change the return's or the sale's
//     review status: the amount owed was already reviewed with the return,
//     and every payment keeps who handled it and when.
// ============================================================
export const addSaleReturnRefundController = async (req, res) => {
    const session = await mongoose.startSession();
    try {
        session.startTransaction();

        const { id, returnId } = req.params;
        const user = req.user;

        if (!mongoose.Types.ObjectId.isValid(id) || !mongoose.Types.ObjectId.isValid(returnId)) {
            throw buildValidationError("Invalid sale or return ID");
        }

        const sale = await Sale.findOne({ _id: id, isDeleted: false }).select("branchId").session(session);
        if (!sale) throw buildValidationError("Sale not found", 404);
        if (!canAccessSaleBranch(user, sale.branchId)) {
            throw buildValidationError(OTHER_BRANCH_SALE_MESSAGE, 403);
        }

        const saleReturn = await SaleReturn.findOne({ _id: returnId, saleId: sale._id, isDeleted: false }).session(session);
        if (!saleReturn) throw buildValidationError("Return not found for this sale", 404);
        if (saleReturn.cashRefundable === null || saleReturn.cashRefundable === undefined) {
            throw buildValidationError("This return was recorded before refund installments existed and is already settled");
        }

        const entry = buildRefundEntry(req.body, user, (msg) => {
            throw buildValidationError(msg);
        });
        if (!entry.clientRequestId) {
            throw buildValidationError("clientRequestId is required");
        }

        // Same request already recorded - return the current state, add nothing.
        const already = saleReturn.refundDetails.some((r) => r.clientRequestId === entry.clientRequestId);
        if (already) {
            await session.abortTransaction();
            session.endSession();
            const current = await SaleReturn.findById(saleReturn._id).populate("createdBy", "name email");
            return successResponse(res, "This refund payment was already recorded", { saleReturn: current, duplicate: true });
        }

        const paidSoFar = round2(saleReturn.refundDetails.reduce((sum, r) => sum + (Number(r.amount) || 0), 0));
        const cashRefundable = round2(saleReturn.cashRefundable);
        const payable = round2(cashRefundable - paidSoFar);
        if (payable <= 0) {
            throw buildValidationError("This return's refund has already been paid in full");
        }
        if (entry.amount > payable) {
            throw buildValidationError(`Refund payment (${entry.amount}) cannot exceed the refund still payable (${payable})`);
        }

        const newPaid = round2(paidSoFar + entry.amount);
        // Conditional update: only applies if no other payment landed since
        // this request read the return (guards two concurrent submissions).
        const updated = await SaleReturn.findOneAndUpdate(
            {
                _id: saleReturn._id,
                refundAmount: saleReturn.refundAmount,
                "refundDetails.clientRequestId": { $ne: entry.clientRequestId },
            },
            {
                $push: { refundDetails: entry },
                $set: {
                    refundAmount: newPaid,
                    refundPayable: round2(cashRefundable - newPaid),
                    refundStatus: refundStatusFor(newPaid, cashRefundable),
                    updatedBy: user._id,
                },
            },
            { new: true, session, runValidators: true }
        );
        if (!updated) {
            throw buildValidationError("Another refund payment was just recorded for this return - refresh and try again", 409);
        }

        await session.commitTransaction();
        session.endSession();

        const populated = await SaleReturn.findById(updated._id).populate("createdBy", "name email");
        return successResponse(res, "Refund payment recorded", { saleReturn: populated }, 201);
    } catch (error) {
        if (session.inTransaction()) await session.abortTransaction();
        session.endSession();
        console.error("Add Sale Return Refund Error:", error);
        if (error.isValidation) {
            return errorResponse(res, error.message, error.statusCode || 400);
        }
        if (error.name === "ValidationError") {
            return errorResponse(res, error.message, 400);
        }
        return errorResponse(res, error.message || "Failed to record refund payment", 500);
    }
};
