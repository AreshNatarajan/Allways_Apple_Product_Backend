// controllers/sale/updateSaleComplimentary.controller.js
//
// PATCH /sale/:id/complimentary
// Marks complimentary accessories of ONE serialized sale line as Given,
// Pending (owed, not yet handed over) or Not applicable.
//
// Body:
//   {
//     "productSerialId": "<unit on this sale>",
//     "given":         ["bag"],          // optional
//     "pending":       ["hub", "case"],  // optional
//     "notApplicable": ["msOffice"]      // optional
//   }
// Accessories not listed keep their current state.
//
// Touches only items[].complimentary / items[].complimentaryPending of that
// one line (+ updatedBy) with a targeted $set - no stock, payment, amount,
// profit or review-status change - and logs the change to SaleEditHistory.
// Route guards: requireSaleBranch + requirePermission("sale.edit").
import mongoose from "mongoose";
import Sale from "../../models/Sale.modal.js";
import SaleEditHistory from "../../models/SaleEditHistory.modal.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import {
    parseComplimentaryStatusChange,
    applyComplimentaryStatusChange,
    describeComplimentaryStatus,
    pendingKeysOfLine,
    unitKey,
} from "../../services/sale/complimentaryPending.js";
import { loadDepartedUnitKeys } from "../../services/sale/departedSaleUnits.js";

export const updateSaleComplimentaryController = async (req, res) => {
    const { id } = req.params;
    const { productSerialId } = req.body || {};
    const user = req.user;

    if (!mongoose.Types.ObjectId.isValid(id)) return errorResponse(res, "Invalid sale ID", 400);
    if (!productSerialId || !mongoose.Types.ObjectId.isValid(productSerialId)) {
        return errorResponse(res, "A valid productSerialId (the unit on this sale) is required", 400);
    }
    const change = parseComplimentaryStatusChange(req.body || {});
    if (change.error) return errorResponse(res, change.error, 400);

    const session = await mongoose.startSession();
    try {
        let result = null;
        await session.withTransaction(async () => {
            result = null;
            const sale = await Sale.findOne({ _id: id, isDeleted: false })
                .select("status items.isSerialized items.productSerialId items.serialNumber items.productName items.complimentary items.complimentaryPending")
                .session(session)
                .lean();
            if (!sale) { result = { status: 404, message: "Sale not found" }; return; }
            if (sale.status !== "COMPLETED") {
                result = { status: 400, message: `Complimentary items can only be updated on a completed sale (this sale is ${sale.status})` };
                return;
            }

            const line = (sale.items || []).find((it) => it.isSerialized && String(it.productSerialId) === String(productSerialId));
            if (!line) {
                result = { status: 404, message: "This unit is not a serialized item of this sale" };
                return;
            }

            const departed = await loadDepartedUnitKeys([sale._id], { session });
            if (departed.has(unitKey(sale._id, productSerialId))) {
                result = { status: 400, message: `${line.serialNumber || "This unit"} has been returned or exchanged - its complimentary items can no longer be changed` };
                return;
            }

            const next = applyComplimentaryStatusChange(line, change);
            const oldValue = describeComplimentaryStatus(line.complimentary, line.complimentaryPending);
            const newValue = describeComplimentaryStatus(next.complimentary, next.complimentaryPending);

            const lineOid = new mongoose.Types.ObjectId(String(productSerialId));
            const set = { updatedBy: user._id };
            for (const [k, v] of Object.entries(next.complimentary)) set[`items.$[line].complimentary.${k}`] = v;
            for (const [k, v] of Object.entries(next.complimentaryPending)) set[`items.$[line].complimentaryPending.${k}`] = v;

            const upd = await Sale.updateOne(
                { _id: sale._id, isDeleted: false, status: "COMPLETED" },
                { $set: set },
                { arrayFilters: [{ "line.isSerialized": true, "line.productSerialId": lineOid }], session }
            );
            if (upd.matchedCount !== 1) { result = { status: 409, message: "Sale changed while updating - please retry" }; return; }

            if (oldValue !== newValue) {
                await SaleEditHistory.create([{
                    saleId: sale._id,
                    editedBy: user._id,
                    editedByRole: user.role || "",
                    changes: [{
                        field: `item:${line.serialNumber}:complimentary`,
                        label: `Complimentary (${line.serialNumber})`,
                        oldValue,
                        newValue,
                    }],
                }], { session });
            }

            result = {
                status: 200,
                data: {
                    saleId: sale._id,
                    productSerialId: String(productSerialId),
                    serialNumber: line.serialNumber || "",
                    complimentary: next.complimentary,
                    complimentaryPending: next.complimentaryPending,
                    pendingItems: pendingKeysOfLine({ isSerialized: true, ...next }),
                    changed: oldValue !== newValue,
                },
            };
        });

        if (result.status !== 200) return errorResponse(res, result.message, result.status);
        return successResponse(res, result.data.changed ? "Complimentary items updated" : "No change - complimentary items already in this state", result.data);
    } catch (error) {
        console.error("Update Sale Complimentary Error:", error);
        return errorResponse(res, error.message || "Failed to update complimentary items", 500);
    } finally {
        await session.endSession();
    }
};
