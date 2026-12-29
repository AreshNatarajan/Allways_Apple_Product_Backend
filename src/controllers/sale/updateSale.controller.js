// controllers/sale/updateSale.controller.js
import { effectiveSerialCost } from "../../services/inventory/serialCostBasis.js";
import { normalizeCardCharge, validateCardCharge, sumConvenienceFee } from "../../services/sale/cardCharges.js";
import mongoose from "mongoose";
import Sale from "../../models/Sale.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import Product from "../../models/Product.modal.js";
import BatchStock from "../../models/BatchStock.model.js";
import Inventory from "../../models/Inventory.modal.js";
import Customer from "../../models/Customer.modal.js";
import Purchase from "../../models/Purchase.modal.js";
import SaleEditHistory from "../../models/SaleEditHistory.modal.js";
import SaleReturn from "../../models/SaleReturn.modal.js";
import { itcPercentForBatchStock } from "../../services/sale/tradeInItc.js";
import { recordStockMovement } from "../../services/purchase/recordStockMovement.js";
import { getOrCreateGstConfig } from "../../services/gstConfig/getOrCreateGstConfig.js";
import { canAccessSaleBranch, OTHER_BRANCH_SALE_MESSAGE } from "../../services/sale/saleBranchAccess.js";
import { computeTradeInSettlement } from "../../services/sale/tradeInSettlement.js";
import { loadCustomerSpecialPricing, FOREIGN_CUSTOMER_MESSAGE } from "../../services/sale/customerPricingRule.service.js";
import {
    saleSnapshotMargin,
    isSpecialPricingEligibleSerial,
    checkSpecialLine,
    defaultSpecialLine,
    specialPriceFor,
    buildLinePricing,
    splitSpecialDiscount,
    totalSpecialDiscountOf,
    SPECIAL_PRICING_SOURCE,
} from "../../services/sale/customerSpecialPricing.js";
import {
    successResponse,
    errorResponse,
} from "../../utils/responseHandler.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Same rule as Sale Create: at or below the reference (original) price, the
// reference stays and the discount is whatever the actual price falls short
// of it, never negative. Above it is allowed: the actual price becomes the
// line's reference (its stored sellingPrice) with no discount, so the line,
// invoice, GST and profit carry the real price. The client never supplies
// the discount; only the actual (final) unit price it typed.
// Returns { reference, discount } - discount per unit.
const deriveUnitPricing = (referencePrice, actualPriceRaw, label) => {
    const actual = round2(parseFloat(actualPriceRaw));
    if (!Number.isFinite(actual) || actual <= 0) {
        throw buildValidationError(`Selling price must be greater than 0 for ${label}`);
    }
    if (actual > round2(referencePrice)) {
        return { reference: actual, discount: 0 };
    }
    return { reference: referencePrice, discount: Math.max(0, round2(referencePrice - actual)) };
};

// GST % an EXISTING sale line was sold at, so correcting a line that keeps
// the same unit/batch never re-prices it at today's Global Settings rate
// (Margin Scheme % for serialized, Standard % for non-serialized).
// Sale Create always stores the rate it used on the line (items[].gstPercent;
// 0 for a non-GST serialized unit). The stored value is trusted unless it
// contradicts the line itself (0 % with a GST amount on it - a record from
// before the rate was stored): then it is recovered from that line's own
// GST amount and taxable base (serialized: margin profit; non-serialized:
// subtotal - discount). Returns null when it cannot be told reliably - the
// caller then falls back to the current rate (the previous behaviour).
const savedLineGstPercent = (line, isSerialized) => {
    const stored = Number(line?.gstPercent);
    const gst = Number(line?.gstAmount) || 0;
    if (Number.isFinite(stored) && stored >= 0 && !(stored === 0 && gst > 0)) return stored;
    const base = isSerialized ? Number(line?.profit) : (Number(line?.subtotal) || 0) - (Number(line?.discount) || 0);
    if (gst > 0 && base > 0) return round2((gst / base) * 100);
    return null;
};

const buildValidationError = (message) => {
    const err = new Error(message);
    err.isValidation = true;
    return err;
};

const describeComplimentary = (c) => {
    if (!c) return "None";
    const given = [];
    if (c.bag) given.push("Bag");
    if (c.hub) given.push("Hub");
    if (c.msOffice) given.push("MS Office");
    if (c.case) given.push("Case");
    if (c.temperGlass) given.push("Tempered Glass");
    if (c.cable) given.push("Cable");
    if (c.adapter) given.push("Adapter");
    return given.length > 0 ? given.join(", ") : "None";
};

// ============================================================
// Sale Edit. Unlike Purchase Edit (whose item corrections are only
// ever allowed on units that HAVEN'T moved yet - see
// updatePurchase.controller.js's SERIAL_LOCKED_STATUSES), every
// existing Sale line is by definition already sold - so a correction
// here always means a real inventory reversal (release the old
// unit/batch qty back to stock) followed by reapplication (consume the
// new one), mirroring createSale.controller.js's own consumption logic
// in both directions. Customer/date/notes/payment are freely editable
// too (SALE_FROZEN_FIELDS is now just ["branchId"] - see Sale.modal.js).
// Complimentary (Bag/Hub/MS Office/Case) is a metadata-only field with
// no inventory implication, editable independently of a price/unit
// correction. Applies immediately (no pending-approval gate) - the
// safety net is EOD review: every edit here resets processStatus back
// to PENDING_REVIEW (unless the editor is already SUPER_ADMIN, who
// needs no one to review them), and every edit is logged to
// SaleEditHistory so that review has something concrete to look at.
// Totals are always recomputed fresh from the final items array at the
// end, never delta-tracked through the sections below - simpler and
// safer than trying to keep running deltas in sync across removals/
// corrections/additions.
//
// StockMovement is deliberately NOT written for release/re-consume
// steps on an EXISTING line (removedItems, itemCorrections) - it has a
// hard uniqueness guarantee of one row per (referenceType, referenceId,
// batchId/serialId, type) - see StockMovement.model.js's
// dedupe_movement_* indexes - which assumes each unit/batch is only
// ever touched ONCE per parent Sale. That holds for createSale's
// original consumption, but an edit can legitimately touch the SAME
// unit/batch under the SAME Sale more than once (e.g. correct away
// from a unit, then correct back to it later) - a second movement row
// for that exact tuple would violate the index outright (confirmed via
// this controller's own verification run). SaleEditHistory is the
// audit trail for these instead (full before/after values, who/when),
// and ProductSerial.status/BatchStock quantities/Inventory.quantity
// remain the correct, authoritative current-state numbers either way -
// only the granular movement ledger loses a row for an edit-driven
// touch. NEW items appended via `newItems` still get a normal "SALE"
// movement, same as createSale.controller.js, since those are
// genuinely first-time consumptions under this Sale in the common case.
// ============================================================

// Business rule: a product is never sold below its purchase price. The
// actual price per unit (selling price - discount, before GST) must be at
// least the unit's cost (a Replacement unit: its Current Value).
const fmtAmount = (n) => (Math.round((Number(n) || 0) * 100) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
// The cost figure itself is not put in the message - staff see it.
// eslint-disable-next-line no-unused-vars
const belowCostMessage = (label, actualPerUnit, costPerUnit) =>
    `${label}: the price after discount (${fmtAmount(actualPerUnit)}) is below the purchase price. A product cannot be sold below its purchase price - reduce the discount.`;
const isBelowCost = (actualPerUnit, costPerUnit) => Math.round(Number(actualPerUnit) * 100) < Math.round(Number(costPerUnit) * 100);

export const updateSaleController = async (req, res) => {
    const session = await mongoose.startSession();
    try {
        session.startTransaction();

        const { id } = req.params;
        const user = req.user;

        if (!mongoose.Types.ObjectId.isValid(id)) {
            await session.abortTransaction();
            session.endSession();
            return errorResponse(res, "Invalid sale ID", 400);
        }

        const sale = await Sale.findOne({ _id: id, isDeleted: false }).session(session);

        if (!sale) {
            await session.abortTransaction();
            session.endSession();
            return errorResponse(res, "Sale not found", 404);
        }
        if (!canAccessSaleBranch(user, sale.branchId)) {
            await session.abortTransaction();
            session.endSession();
            return errorResponse(res, OTHER_BRANCH_SALE_MESSAGE, 403);
        }

        if (sale.status === "CANCELLED") {
            await session.abortTransaction();
            session.endSession();
            return errorResponse(res, "Cannot edit a cancelled sale", 400);
        }

        const {
            customerId,
            saleDate,
            notes,
            paymentDetails,
            newItems,
            itemCorrections,
            removedItems,
        } = req.body;

        const changes = [];
        const gstConfig = await getOrCreateGstConfig({ session });

        // ============================================================
        // RETURNED ITEMS - LOCKED. Any item already returned (regardless
        // of the return's own review status - a REJECTED return is a
        // pure audit flag, it never reverses the stock/refund that
        // already applied at creation, see createSaleReturn.controller.js)
        // is completely locked here: no price/quantity/serial/batch
        // correction, no removal. Checked explicitly so an editor gets a
        // clear rejection instead of silently corrupting the stock math
        // this controller's own reversal logic below would otherwise
        // apply a second time on top of what the return already did.
        // ============================================================
        const existingReturns = await SaleReturn.find({ saleId: sale._id, isDeleted: false }).session(session);
        const returnedSerialIds = new Set();
        const returnedBatchIds = new Set();
        for (const ret of existingReturns) {
            for (const line of ret.items) {
                if (line.isSerialized) returnedSerialIds.add(String(line.productSerialId));
                else returnedBatchIds.add(String(line.batchId));
            }
        }

        // Working copy of the items array - every section below reads/
        // mutates this, sale.items is only written back once at the end.
        let workingItems = sale.items.map((it) => (it.toObject ? it.toObject() : { ...it }));

        // Customer special pricing for lines this edit ADDS or SWAPS IN:
        // the sale's own snapshot (never today's settings), or - when this
        // edit changes the customer - the new customer's current rule.
        // Existing lines are never re-priced (customerSpecialPricing.js).
        let editSpecialMargin = saleSnapshotMargin(sale);

        // ============================================================
        // CUSTOMER
        // ============================================================
        if (customerId && String(customerId) !== String(sale.customerId)) {
            if (!mongoose.Types.ObjectId.isValid(customerId)) {
                throw buildValidationError("Invalid customer ID");
            }
            const customer = await Customer.findOne({ _id: customerId, isDeleted: false }).session(session);
            if (!customer) throw buildValidationError("Customer not found");
            if (!customer.isActive) throw buildValidationError("This customer is deactivated and cannot be used for this sale");
            // Customer records are branch-scoped: only a record of this
            // sale's own branch can become its customer.
            if (String(customer.branchId) !== String(sale.branchId)) throw buildValidationError(FOREIGN_CUSTOMER_MESSAGE);

            changes.push({
                field: "customerId",
                label: "Customer",
                oldValue: sale.customerSnapshot?.name || "—",
                newValue: customer.name,
            });
            sale.customerId = customer._id;
            // New / swapped-in lines now follow the new customer's current
            // special pricing rule (or none); existing lines keep theirs.
            const hadSpecialPricing = editSpecialMargin !== null;
            // The new customer record's own special pricing - only for a
            // record of this sale's own branch.
            const newPricing = await loadCustomerSpecialPricing({ customerId: customer._id, branchId: sale.branchId, gstConfig, session });
            editSpecialMargin = newPricing.margin;
            sale.specialPricing = editSpecialMargin !== null
                ? { applied: true, customerId: customer._id, marginApplied: editSpecialMargin, appliedAt: new Date() }
                : undefined;
            if (hadSpecialPricing !== (editSpecialMargin !== null)) {
                changes.push({
                    field: "specialPricing",
                    label: "Special pricing (new / swapped items)",
                    oldValue: hadSpecialPricing ? "On" : "Off",
                    newValue: editSpecialMargin !== null ? "On" : "Off",
                });
            }
            sale.customerSnapshot = {
                name: customer.name || "",
                mobile: customer.mobile || "",
                email: customer.email || "",
                address: customer.address || "",
                gstNumber: customer.gstNumber || "",
            };
        }

        // ============================================================
        // SALE DATE
        // ============================================================
        if (saleDate) {
            const newDate = new Date(saleDate);
            const oldDate = new Date(sale.saleDate);
            if (!Number.isNaN(newDate.getTime()) && newDate.toISOString().slice(0, 10) !== oldDate.toISOString().slice(0, 10)) {
                changes.push({ field: "saleDate", label: "Sale Date", oldValue: oldDate, newValue: newDate });
                sale.saleDate = newDate;
            }
        }

        // ============================================================
        // NOTES
        // ============================================================
        if (notes !== undefined && notes !== (sale.notes || "")) {
            changes.push({ field: "notes", label: "Notes", oldValue: sale.notes || "—", newValue: notes || "—" });
            sale.notes = notes;
        }

        // ============================================================
        // REMOVED ITEMS - the user deleted a wrongly-added line entirely.
        // Reverses that line's stock effect and drops it from the array.
        // ============================================================
        const removedSerialIds = (removedItems?.serialized || []).filter((v) => v && mongoose.Types.ObjectId.isValid(v));
        const removedBatchIds = (removedItems?.nonSerialized || []).filter(Boolean).map(String);

        for (const serialId of removedSerialIds) {
            const idx = workingItems.findIndex((it) => it.isSerialized && String(it.productSerialId) === String(serialId));
            if (idx === -1) continue;
            const line = workingItems[idx];

            if (returnedSerialIds.has(String(serialId))) {
                throw buildValidationError(`Serial ${line.serialNumber} has already been returned and cannot be removed from this sale.`);
            }

            const serial = await ProductSerial.findOne({ _id: serialId, saleId: sale._id, status: "SOLD" }).session(session);
            if (!serial) {
                throw buildValidationError(`Serial ${line.serialNumber} has already been reconciled elsewhere and can't be removed from this sale.`);
            }

            serial.status = "AVAILABLE";
            serial.soldAt = null;
            serial.saleId = null;
            await serial.save({ session });

            changes.push({
                field: `item:${line.serialNumber}:removed`,
                label: `Removed Item (${line.serialNumber})`,
                oldValue: `${line.productName} · ${line.serialNumber}`,
                newValue: "Removed",
            });

            workingItems.splice(idx, 1);
        }

        for (const batchId of removedBatchIds) {
            const idx = workingItems.findIndex((it) => !it.isSerialized && String(it.batchId) === batchId);
            if (idx === -1) continue;
            const line = workingItems[idx];

            if (returnedBatchIds.has(batchId)) {
                throw buildValidationError(`Batch ${line.batchNumber} has already been returned and cannot be removed from this sale.`);
            }

            const batchStock = await BatchStock.findOne({ batchId: line.batchId, productId: line.productId, branchId: sale.branchId }).session(session);
            if (!batchStock) throw buildValidationError(`Batch ${line.batchNumber} not found for reversal.`);

            batchStock.availableQuantity += line.quantity;
            batchStock.soldQuantity = Math.max(0, batchStock.soldQuantity - line.quantity);
            if (batchStock.status === "EXHAUSTED" && batchStock.availableQuantity > 0) batchStock.status = "ACTIVE";
            await batchStock.save({ session });

            const inventory = await Inventory.findOne({ productId: line.productId, branchId: sale.branchId }).session(session);
            if (inventory) {
                inventory.quantity += line.quantity;
                await inventory.save({ session });
            }

            changes.push({
                field: `item:${line.batchNumber}:removed`,
                label: `Removed Item (Batch ${line.batchNumber})`,
                oldValue: `${line.productName} · Qty ${line.quantity}`,
                newValue: "Removed",
            });

            workingItems.splice(idx, 1);
        }

        // ============================================================
        // ITEM CORRECTIONS - SERIALIZED. newSerialNumber alone triggers
        // a full unit swap (productId is always derived from the
        // resolved unit itself, never separately client-supplied, so it
        // can never mismatch what was actually scanned).
        // ============================================================
        for (const corr of (itemCorrections?.serialized || [])) {
            const { productSerialId, newSerialNumber, finalPrice: finalPriceRaw, complimentary } = corr || {};
            if (!productSerialId || !mongoose.Types.ObjectId.isValid(productSerialId)) continue;

            const idx = workingItems.findIndex((it) => it.isSerialized && String(it.productSerialId) === String(productSerialId));
            if (idx === -1) continue;
            const line = workingItems[idx];

            if (returnedSerialIds.has(String(productSerialId))) {
                throw buildValidationError(`Serial ${line.serialNumber} has already been returned and cannot be edited.`);
            }

            const currentSerial = await ProductSerial.findOne({ _id: productSerialId, saleId: sale._id, status: "SOLD" }).session(session);
            if (!currentSerial) {
                throw buildValidationError(`Serial ${line.serialNumber} has already been reconciled elsewhere and can't be corrected.`);
            }

            const swapValue = newSerialNumber ? newSerialNumber.trim().toUpperCase() : null;
            const swapping = !!swapValue && swapValue !== line.serialNumber;
            let targetSerial = currentSerial;
            let targetProduct = null;

            if (swapping) {
                const found = await ProductSerial.findOne({
                    serialNumber: swapValue,
                    currentBranchId: sale.branchId,
                    status: "AVAILABLE",
                }).session(session);
                if (!found) throw buildValidationError(`Serial ${swapValue} is not available at this branch`);

                targetProduct = await Product.findOne({ _id: found.productId, isDeleted: false }).session(session);
                if (!targetProduct) throw buildValidationError(`Product not found for serial ${swapValue}`);
                if (!targetProduct.isSerialized) throw buildValidationError(`${targetProduct.name} is not a serialized product`);
                if (!targetProduct.hsnCode?.trim()) throw buildValidationError(`${targetProduct.name} has no HSN/SAC code set on the product master`);

                currentSerial.status = "AVAILABLE";
                currentSerial.soldAt = null;
                currentSerial.saleId = null;
                await currentSerial.save({ session });

                found.status = "SOLD";
                found.soldAt = new Date();
                found.saleId = sale._id;
                await found.save({ session });

                targetSerial = found;
            }

            const purchasePrice = effectiveSerialCost(targetSerial);
            // Same unit kept: its original GST applicability and the Margin
            // Scheme % it was sold at. A swapped-in unit: its own setting and
            // today's rate (it is effectively a new sale of that unit).
            const gstApplicable = swapping
                ? (targetSerial.gstApplicable || false)
                : (line.gstApplicable === true || (Number(line.gstAmount) || 0) > 0);
            const savedSerialGstPercent = swapping ? null : savedLineGstPercent(line, true);
            const gstPercent = gstApplicable ? (savedSerialGstPercent ?? (gstConfig.marginSchemeRate || 0)) : 0;
            const hsnCode = targetSerial.hsnCode || targetProduct?.hsnCode || line.hsnCode || "";

            // Reference (original) price: the line's stored selling price, or the
            // swapped-in unit's own price. Discount is derived, never client-set.
            const referencePrice = swapping && Number(targetSerial.sellingPrice) > 0 ? Number(targetSerial.sellingPrice) : line.sellingPrice;
            // A swapped-in unit for a special-pricing sale gets the special
            // price by default (the line's list price, with the special
            // pricing reduction as its discount).
            const swapSpecial = swapping && editSpecialMargin !== null && isSpecialPricingEligibleSerial(targetSerial);
            let newSellingPrice = referencePrice;
            let newDiscount = swapping ? 0 : (line.discount || 0);
            if (finalPriceRaw !== undefined && finalPriceRaw !== null && finalPriceRaw !== "") {
                const priced = deriveUnitPricing(referencePrice, finalPriceRaw, targetSerial.serialNumber);
                newSellingPrice = priced.reference;
                newDiscount = priced.discount;
            } else if (swapSpecial) {
                const special = defaultSpecialLine({ serial: targetSerial, margin: editSpecialMargin });
                newSellingPrice = special.reference;
                newDiscount = special.discount;
            } else if (swapping) {
                newSellingPrice = line.sellingPrice;
                newDiscount = line.discount || 0;
            }
            const priceChanged = newSellingPrice !== line.sellingPrice || newDiscount !== (line.discount || 0);

            const subtotal = newSellingPrice;
            const taxableAmount = subtotal - newDiscount;
            if (taxableAmount < 0) throw buildValidationError(`Discount cannot exceed subtotal for ${targetSerial.serialNumber}`);
            // Only when the price or the unit changes - an untouched older
            // line is never blocked by this rule.
            if ((priceChanged || swapping) && isBelowCost(taxableAmount, purchasePrice)) {
                throw buildValidationError(belowCostMessage(`${line.productName} (${targetSerial.serialNumber})`, taxableAmount, purchasePrice));
            }

            let gstAmount = 0, profit = 0, profitAfterGst = 0;
            if (gstApplicable && gstPercent > 0) {
                profit = newSellingPrice - purchasePrice - newDiscount;
                if (profit > 0) {
                    gstAmount = round2((profit * gstPercent) / 100);
                    profitAfterGst = profit - gstAmount;
                } else {
                    profitAfterGst = profit;
                }
            } else {
                profit = newSellingPrice - purchasePrice - newDiscount;
                profitAfterGst = profit;
            }
            const finalAmount = round2(taxableAmount);

            // Special pricing breakdown: a swapped-in unit gets its own
            // (special or none); a kept unit keeps its snapshot, with the
            // discount split again for its new price.
            let linePricing;
            if (swapping) {
                linePricing = swapSpecial
                    ? buildLinePricing({
                        listPrice: Number(targetSerial.sellingPrice) > 0 ? Number(targetSerial.sellingPrice) : newSellingPrice,
                        specialPrice: specialPriceFor(targetSerial, editSpecialMargin),
                        marginApplied: editSpecialMargin,
                        reference: newSellingPrice,
                        discount: newDiscount,
                    })
                    : undefined;
            } else if (line.pricing?.source === SPECIAL_PRICING_SOURCE) {
                linePricing = { ...line.pricing, ...splitSpecialDiscount({ reference: newSellingPrice, discount: newDiscount, specialPrice: line.pricing.specialPrice }) };
            } else {
                linePricing = undefined;
            }

            if (swapping) {
                changes.push({
                    field: `item:${line.serialNumber}:product`,
                    label: `Product (${line.serialNumber})`,
                    oldValue: line.productName,
                    newValue: targetProduct.name,
                });
                changes.push({
                    field: `item:${line.serialNumber}:serialNumber`,
                    label: `Serial Number (was ${line.serialNumber})`,
                    oldValue: line.serialNumber,
                    newValue: targetSerial.serialNumber,
                });
            }

            if (priceChanged) {
                changes.push({
                    field: `item:${targetSerial.serialNumber}:price`,
                    label: `Price (${targetSerial.serialNumber})`,
                    oldValue: `Sale ${line.sellingPrice} / Discount ${line.discount}`,
                    newValue: `Sale ${newSellingPrice} / Discount ${newDiscount}`,
                });
            }

            const newComplimentary = {
                bag: complimentary?.bag !== undefined ? !!complimentary.bag : !!line.complimentary?.bag,
                hub: complimentary?.hub !== undefined ? !!complimentary.hub : !!line.complimentary?.hub,
                msOffice: complimentary?.msOffice !== undefined ? !!complimentary.msOffice : !!line.complimentary?.msOffice,
                case: complimentary?.case !== undefined ? !!complimentary.case : !!line.complimentary?.case,
                temperGlass: complimentary?.temperGlass !== undefined ? !!complimentary.temperGlass : !!line.complimentary?.temperGlass,
                cable: complimentary?.cable !== undefined ? !!complimentary.cable : !!line.complimentary?.cable,
                adapter: complimentary?.adapter !== undefined ? !!complimentary.adapter : !!line.complimentary?.adapter,
            };
            if (complimentary && JSON.stringify(newComplimentary) !== JSON.stringify(line.complimentary || {})) {
                changes.push({
                    field: `item:${targetSerial.serialNumber}:complimentary`,
                    label: `Complimentary (${targetSerial.serialNumber})`,
                    oldValue: describeComplimentary(line.complimentary),
                    newValue: describeComplimentary(newComplimentary),
                });
            }

            workingItems[idx] = {
                ...line,
                productId: targetSerial.productId,
                productName: swapping ? targetProduct.name : line.productName,
                productCode: swapping ? (targetProduct.productCode || "") : line.productCode,
                modelNumber: swapping ? (targetProduct.modelNumber || "") : line.modelNumber,
                productSerialId: targetSerial._id,
                serialNumber: targetSerial.serialNumber,
                purchasePrice,
                sellingPrice: newSellingPrice,
                discount: newDiscount,
                gstApplicable,
                gstPercent,
                gstAmount,
                hsnCode,
                subtotal,
                finalAmount,
                profit,
                profitAfterGst,
                pricing: linePricing,
                complimentary: newComplimentary,
            };
        }

        // ============================================================
        // ITEM CORRECTIONS - NON-SERIALIZED. newBatchId alone triggers a
        // full batch swap (productId always derived from the resolved
        // batch's own record).
        // ============================================================
        for (const corr of (itemCorrections?.nonSerialized || [])) {
            const { batchId, newBatchId, quantity: newQuantityRaw, finalPrice: finalPriceRaw } = corr || {};
            if (!batchId) continue;

            const idx = workingItems.findIndex((it) => !it.isSerialized && String(it.batchId) === String(batchId));
            if (idx === -1) continue;
            const line = workingItems[idx];

            if (returnedBatchIds.has(String(batchId))) {
                throw buildValidationError(`Batch ${line.batchNumber} has already been returned and cannot be edited.`);
            }

            const currentBatchStock = await BatchStock.findOne({ batchId: line.batchId, productId: line.productId, branchId: sale.branchId }).session(session);
            if (!currentBatchStock) throw buildValidationError(`Batch ${line.batchNumber} not found for correction.`);

            const swapping = !!newBatchId && String(newBatchId) !== String(line.batchId);
            const newQuantity = newQuantityRaw !== undefined ? parseFloat(newQuantityRaw) || 0 : line.quantity;
            if (newQuantity <= 0) throw buildValidationError(`Quantity must be greater than 0 for ${line.productName}`);

            let targetBatchStock = currentBatchStock;
            let targetProduct = null;
            let batchPurchaseNumber = line.purchaseNumber;

            if (swapping) {
                const found = await BatchStock.findOne({
                    batchId: newBatchId,
                    branchId: sale.branchId,
                    status: "ACTIVE",
                    availableQuantity: { $gte: newQuantity },
                }).session(session);
                if (!found) throw buildValidationError(`Selected batch is not available or has insufficient stock`);

                targetProduct = await Product.findOne({ _id: found.productId, isDeleted: false }).session(session);
                if (!targetProduct) throw buildValidationError(`Product not found for the selected batch`);
                if (targetProduct.isSerialized) throw buildValidationError(`${targetProduct.name} is a serialized product, not a batch product`);
                if (!targetProduct.hsnCode?.trim()) throw buildValidationError(`${targetProduct.name} has no HSN/SAC code set on the product master`);

                currentBatchStock.availableQuantity += line.quantity;
                currentBatchStock.soldQuantity = Math.max(0, currentBatchStock.soldQuantity - line.quantity);
                if (currentBatchStock.status === "EXHAUSTED" && currentBatchStock.availableQuantity > 0) currentBatchStock.status = "ACTIVE";
                await currentBatchStock.save({ session });

                const oldInventory = await Inventory.findOne({ productId: line.productId, branchId: sale.branchId }).session(session);
                if (oldInventory) {
                    oldInventory.quantity += line.quantity;
                    await oldInventory.save({ session });
                }

                found.availableQuantity -= newQuantity;
                found.soldQuantity += newQuantity;
                if (found.availableQuantity === 0) found.status = "EXHAUSTED";
                await found.save({ session });

                const newInventory = await Inventory.findOne({ productId: found.productId, branchId: sale.branchId }).session(session);
                if (!newInventory || newInventory.quantity < newQuantity) throw buildValidationError(`Insufficient inventory for ${targetProduct.name}`);
                newInventory.quantity -= newQuantity;
                await newInventory.save({ session });

                if (found.purchaseId) {
                    const sourcePurchase = await Purchase.findById(found.purchaseId).select("purchaseNumber").session(session).lean();
                    batchPurchaseNumber = sourcePurchase?.purchaseNumber || "";
                }

                targetBatchStock = found;
            } else if (newQuantity !== line.quantity) {
                const qtyDelta = newQuantity - line.quantity;
                if (qtyDelta > 0 && currentBatchStock.availableQuantity < qtyDelta) {
                    throw buildValidationError(`Insufficient stock in batch ${line.batchNumber} to increase quantity`);
                }
                currentBatchStock.availableQuantity -= qtyDelta;
                currentBatchStock.soldQuantity += qtyDelta;
                if (currentBatchStock.availableQuantity === 0) currentBatchStock.status = "EXHAUSTED";
                else if (currentBatchStock.status === "EXHAUSTED" && currentBatchStock.availableQuantity > 0) currentBatchStock.status = "ACTIVE";
                await currentBatchStock.save({ session });

                const inventory = await Inventory.findOne({ productId: line.productId, branchId: sale.branchId }).session(session);
                if (qtyDelta > 0 && (!inventory || inventory.quantity < qtyDelta)) throw buildValidationError(`Insufficient inventory for ${line.productName}`);
                if (inventory) {
                    inventory.quantity -= qtyDelta;
                    await inventory.save({ session });
                }
            }

            const purchasePrice = targetBatchStock.purchasePrice || 0;
            // Same batch kept: the Standard % this line was sold at. A swapped
            // batch/product: today's Standard %.
            const savedBatchGstPercent = swapping ? null : savedLineGstPercent(line, false);
            const gstPercent = savedBatchGstPercent ?? (gstConfig.standardRate || 0);
            // ITC from the vendor's GST bill - 0 for customer-exchange stock.
            const linePurchaseGstPercent = await itcPercentForBatchStock(targetBatchStock, session);
            const linePurchaseGstAmount = linePurchaseGstPercent > 0 ? round2((purchasePrice * newQuantity * linePurchaseGstPercent) / 100) : 0;
            const hsnCode = targetProduct?.hsnCode || line.hsnCode || "";

            // Stored discount is the line total; derive per-unit from the actual
            // unit price exactly as Sale Create does (per-unit discount x qty).
            const oldQty = line.quantity || 1;
            const oldUnitDiscount = oldQty > 0 ? (line.discount || 0) / oldQty : 0;
            let newSellingPrice = swapping && Number(targetBatchStock.sellingPrice) > 0 ? Number(targetBatchStock.sellingPrice) : line.sellingPrice;
            let newDiscount = swapping ? 0 : round2(oldUnitDiscount * newQuantity);
            if (finalPriceRaw !== undefined && finalPriceRaw !== null && finalPriceRaw !== "") {
                const priced = deriveUnitPricing(newSellingPrice, finalPriceRaw, line.productName);
                newSellingPrice = priced.reference;
                newDiscount = round2(priced.discount * newQuantity);
            }

            const subtotal = round2(newSellingPrice * newQuantity);
            const taxableAmount = subtotal - newDiscount;
            if (taxableAmount < 0) throw buildValidationError(`Discount cannot exceed subtotal for ${line.productName}`);
            // Only when the price or the batch changes (see serialized above).
            const batchPriceTouched = swapping || (finalPriceRaw !== undefined && finalPriceRaw !== null && finalPriceRaw !== "");
            if (batchPriceTouched && newQuantity > 0 && isBelowCost(taxableAmount / newQuantity, purchasePrice)) {
                throw buildValidationError(belowCostMessage(`${line.productName} (Batch ${targetBatchStock.batchNumber || line.batchNumber || ""})`, taxableAmount / newQuantity, purchasePrice));
            }
            const gstAmount = gstPercent > 0 ? round2((taxableAmount * gstPercent) / 100) : 0;
            const finalAmount = round2(taxableAmount + gstAmount);
            const profit = round2((newSellingPrice - purchasePrice) * newQuantity - newDiscount);
            const profitAfterGst = round2(profit - gstAmount);

            const priceOrQtyChanged = newSellingPrice !== line.sellingPrice || newDiscount !== line.discount || newQuantity !== line.quantity;

            if (swapping) {
                changes.push({
                    field: `item:${line.batchNumber}:product`,
                    label: `Product (Batch ${line.batchNumber})`,
                    oldValue: line.productName,
                    newValue: targetProduct.name,
                });
                changes.push({
                    field: `item:${targetBatchStock.batchNumber}:batch`,
                    label: `Batch (was ${line.batchNumber})`,
                    oldValue: line.batchNumber,
                    newValue: targetBatchStock.batchNumber,
                });
            }
            if (priceOrQtyChanged) {
                changes.push({
                    field: `item:${targetBatchStock.batchNumber}:price`,
                    label: `Price/Qty (Batch ${targetBatchStock.batchNumber})`,
                    oldValue: `Qty ${line.quantity} · Sale ${line.sellingPrice} / Discount ${line.discount}`,
                    newValue: `Qty ${newQuantity} · Sale ${newSellingPrice} / Discount ${newDiscount}`,
                });
            }

            workingItems[idx] = {
                ...line,
                productId: targetBatchStock.productId,
                productName: swapping ? targetProduct.name : line.productName,
                productCode: swapping ? (targetProduct.productCode || "") : line.productCode,
                batchId: targetBatchStock.batchId,
                batchNumber: targetBatchStock.batchNumber || "",
                barcode: targetBatchStock.barcode || line.barcode || "",
                purchaseId: targetBatchStock.purchaseId || line.purchaseId || null,
                purchaseNumber: batchPurchaseNumber,
                quantity: newQuantity,
                purchasePrice,
                sellingPrice: newSellingPrice,
                discount: newDiscount,
                gstApplicable: true,
                gstPercent,
                gstAmount,
                purchaseGstPercent: linePurchaseGstPercent,
                purchaseGstAmount: linePurchaseGstAmount,
                hsnCode,
                subtotal,
                finalAmount,
                profit,
                profitAfterGst,
            };
        }

        // ============================================================
        // NEW ITEMS (append) - reuses createSale.controller.js's own
        // validation + consumption logic verbatim, just against this
        // existing sale's branch/session instead of a brand-new one.
        // ============================================================
        for (const row of (newItems?.serialized || [])) {
            const { productId, serialNumber, sellingPrice: sp, discount: disc, finalPrice: fp } = row || {};
            if (!productId || !serialNumber) continue;

            const product = await Product.findOne({ _id: productId, isDeleted: false }).session(session);
            if (!product) throw buildValidationError(`Product not found: ${productId}`);
            if (!product.isSerialized) throw buildValidationError(`${product.name} is not a serialized product`);
            if (!product.hsnCode?.trim()) throw buildValidationError(`${product.name} has no HSN/SAC code set on the product master`);

            let sellingPrice = parseFloat(sp) || 0;
            if (sellingPrice <= 0) throw buildValidationError(`Selling price must be greater than 0 for ${product.name}`);
            let discount = parseFloat(disc) || 0;
            if (fp !== undefined && fp !== null && fp !== "") {
                const priced = deriveUnitPricing(sellingPrice, fp, product.name);
                sellingPrice = priced.reference;
                discount = priced.discount;
            }
            if (discount < 0) throw buildValidationError(`Discount cannot be negative for ${product.name}`);

            const serial = await ProductSerial.findOne({
                serialNumber: serialNumber.trim().toUpperCase(),
                productId: product._id,
                currentBranchId: sale.branchId,
                status: "AVAILABLE",
            }).session(session);
            if (!serial) throw buildValidationError(`Serial ${serialNumber} is not available at this branch`);

            const purchasePrice = effectiveSerialCost(serial);
            const gstApplicable = serial.gstApplicable || false;
            const gstPercent = gstApplicable ? (gstConfig.marginSchemeRate || 0) : 0;
            const hsnCode = serial.hsnCode || product.hsnCode || "";

            // Customer special pricing for an added unit (sale snapshot, or
            // the new customer's rule when this edit changed the customer).
            let linePricing = null;
            if (editSpecialMargin !== null && isSpecialPricingEligibleSerial(serial)) {
                const special = checkSpecialLine({ serial, reference: sellingPrice, discount, margin: editSpecialMargin });
                if (special.error) throw buildValidationError(`${product.name} (${serial.serialNumber}): ${special.error}`);
                linePricing = special.pricing;
            }

            const subtotal = sellingPrice;
            const taxableAmount = subtotal - discount;
            if (taxableAmount < 0) throw buildValidationError(`Discount cannot exceed subtotal for ${product.name}`);
            if (isBelowCost(taxableAmount, purchasePrice)) {
                throw buildValidationError(belowCostMessage(`${product.name} (${serial.serialNumber})`, taxableAmount, purchasePrice));
            }

            let gstAmount = 0, profit = 0, profitAfterGst = 0;
            if (gstApplicable && gstPercent > 0) {
                profit = sellingPrice - purchasePrice - discount;
                if (profit > 0) {
                    gstAmount = round2((profit * gstPercent) / 100);
                    profitAfterGst = profit - gstAmount;
                } else {
                    profitAfterGst = profit;
                }
            } else {
                profit = sellingPrice - purchasePrice - discount;
                profitAfterGst = profit;
            }
            const finalAmount = round2(taxableAmount);

            serial.status = "SOLD";
            serial.soldAt = new Date();
            serial.saleId = sale._id;
            await serial.save({ session });

            await recordStockMovement({
                type: "SALE",
                productId: product._id,
                branchId: sale.branchId,
                serialId: serial._id,
                quantityDelta: -1,
                unitCost: purchasePrice,
                gstApplicable,
                gstPercent,
                referenceType: "Sale",
                referenceId: sale._id,
                performedBy: user._id,
                performedByName: user.name || "",
                notes: `Added to ${sale.saleNumber} via edit`,
                session,
            });

            workingItems.push({
                productId: product._id,
                productName: product.name || "",
                productCode: product.productCode || "",
                modelNumber: product.modelNumber || "",
                productSerialId: serial._id,
                serialNumber: serial.serialNumber,
                isSerialized: true,
                batchId: null,
                batchNumber: "",
                barcode: "",
                purchaseId: null,
                purchaseNumber: "",
                quantity: 1,
                purchasePrice,
                sellingPrice,
                gstApplicable,
                gstPercent,
                gstAmount,
                purchaseGstPercent: 0,
                purchaseGstAmount: 0,
                hsnCode,
                discount,
                subtotal,
                finalAmount,
                profit,
                profitAfterGst,
                ...(linePricing ? { pricing: linePricing } : {}),
                complimentary: { bag: false, hub: false, msOffice: false, case: false, temperGlass: false, cable: false, adapter: false },
            });

            changes.push({
                field: `item:${serial.serialNumber}:added`,
                label: "New Item",
                oldValue: "—",
                newValue: `${product.name} · ${serial.serialNumber}`,
            });
        }

        for (const row of (newItems?.nonSerialized || [])) {
            const { productId, batchId, quantity: qtyRaw, sellingPrice: sp, discount: disc, finalPrice: fp } = row || {};
            if (!productId || !batchId) continue;

            const product = await Product.findOne({ _id: productId, isDeleted: false }).session(session);
            if (!product) throw buildValidationError(`Product not found: ${productId}`);
            if (product.isSerialized) throw buildValidationError(`${product.name} is a serialized product, not a batch product`);
            if (!product.hsnCode?.trim()) throw buildValidationError(`${product.name} has no HSN/SAC code set on the product master`);

            const quantity = parseFloat(qtyRaw) || 0;
            let sellingPrice = parseFloat(sp) || 0;
            if (quantity <= 0) throw buildValidationError(`Quantity must be greater than 0 for ${product.name}`);
            if (sellingPrice <= 0) throw buildValidationError(`Selling price must be greater than 0 for ${product.name}`);
            let discount = parseFloat(disc) || 0;
            if (fp !== undefined && fp !== null && fp !== "") {
                const priced = deriveUnitPricing(sellingPrice, fp, product.name);
                sellingPrice = priced.reference;
                discount = round2(priced.discount * quantity);
            }
            if (discount < 0) throw buildValidationError(`Discount cannot be negative for ${product.name}`);

            const batchStock = await BatchStock.findOne({
                batchId,
                productId: product._id,
                branchId: sale.branchId,
                status: "ACTIVE",
                availableQuantity: { $gte: quantity },
            }).session(session);
            if (!batchStock) throw buildValidationError(`Selected batch is not available or has insufficient stock for ${product.name}`);

            const purchasePrice = batchStock.purchasePrice || 0;
            const gstPercent = gstConfig.standardRate || 0;
            // ITC from the vendor's GST bill - 0 for customer-exchange stock.
            const linePurchaseGstPercent = await itcPercentForBatchStock(batchStock, session);
            const linePurchaseGstAmount = linePurchaseGstPercent > 0 ? round2((purchasePrice * quantity * linePurchaseGstPercent) / 100) : 0;

            const subtotal = round2(sellingPrice * quantity);
            const taxableAmount = subtotal - discount;
            if (taxableAmount < 0) throw buildValidationError(`Discount cannot exceed subtotal for ${product.name}`);
            if (isBelowCost(taxableAmount / quantity, purchasePrice)) {
                throw buildValidationError(belowCostMessage(`${product.name} (Batch ${batchStock.batchNumber || ""})`, taxableAmount / quantity, purchasePrice));
            }
            const gstAmount = gstPercent > 0 ? round2((taxableAmount * gstPercent) / 100) : 0;
            const finalAmount = round2(taxableAmount + gstAmount);
            const profit = round2((sellingPrice - purchasePrice) * quantity - discount);
            const profitAfterGst = round2(profit - gstAmount);

            const inventory = await Inventory.findOne({ productId: product._id, branchId: sale.branchId }).session(session);
            if (!inventory || inventory.quantity < quantity) throw buildValidationError(`Insufficient stock for ${product.name}`);

            batchStock.availableQuantity -= quantity;
            batchStock.soldQuantity += quantity;
            if (batchStock.availableQuantity === 0) batchStock.status = "EXHAUSTED";
            await batchStock.save({ session });

            inventory.quantity -= quantity;
            await inventory.save({ session });

            await recordStockMovement({
                type: "SALE",
                productId: product._id,
                branchId: sale.branchId,
                batchId: batchStock.batchId,
                quantityDelta: -quantity,
                resultingAvailableQuantity: batchStock.availableQuantity,
                unitCost: purchasePrice,
                gstApplicable: true,
                gstPercent,
                referenceType: "Sale",
                referenceId: sale._id,
                performedBy: user._id,
                performedByName: user.name || "",
                notes: `Added to ${sale.saleNumber} via edit`,
                session,
            });

            let batchPurchaseNumber = "";
            if (batchStock.purchaseId) {
                const sourcePurchase = await Purchase.findById(batchStock.purchaseId).select("purchaseNumber").session(session).lean();
                batchPurchaseNumber = sourcePurchase?.purchaseNumber || "";
            }

            workingItems.push({
                productId: product._id,
                productName: product.name || "",
                productCode: product.productCode || "",
                productSerialId: null,
                serialNumber: "",
                isSerialized: false,
                batchId: batchStock.batchId,
                batchNumber: batchStock.batchNumber || "",
                barcode: batchStock.barcode || "",
                purchaseId: batchStock.purchaseId || null,
                purchaseNumber: batchPurchaseNumber,
                quantity,
                purchasePrice,
                sellingPrice,
                gstApplicable: true,
                gstPercent,
                gstAmount,
                purchaseGstPercent: linePurchaseGstPercent,
                purchaseGstAmount: linePurchaseGstAmount,
                hsnCode: product.hsnCode,
                discount,
                subtotal,
                finalAmount,
                profit,
                profitAfterGst,
            });

            changes.push({
                field: `item:${batchStock.batchNumber}:added`,
                label: "New Item",
                oldValue: "—",
                newValue: `${product.name} · Qty ${quantity}`,
            });
        }

        if (workingItems.length === 0) {
            throw buildValidationError("A sale must contain at least one item");
        }

        // ============================================================
        // RECOMPUTE TOTALS - summed fresh from the final items array.
        // ============================================================
        let subtotalAmount = 0, totalDiscount = 0, totalGstAmount = 0, totalPurchaseGstAmount = 0, totalProfit = 0, totalProfitAfterGst = 0, totalAmount = 0;
        for (const it of workingItems) {
            subtotalAmount += it.subtotal || 0;
            totalDiscount += it.discount || 0;
            totalGstAmount += it.gstAmount || 0;
            totalPurchaseGstAmount += it.purchaseGstAmount || 0;
            totalProfit += it.profit || 0;
            totalProfitAfterGst += it.profitAfterGst || 0;
            totalAmount += it.finalAmount || 0;
        }
        subtotalAmount = round2(subtotalAmount);
        totalDiscount = round2(totalDiscount);
        totalGstAmount = round2(totalGstAmount);
        totalPurchaseGstAmount = round2(totalPurchaseGstAmount);
        totalProfit = round2(totalProfit);
        totalProfitAfterGst = round2(totalProfitAfterGst);
        totalAmount = round2(totalAmount);

        if (totalAmount !== round2(sale.totalAmount)) {
            changes.push({ field: "totalAmount", label: "Total Amount", oldValue: sale.totalAmount, newValue: totalAmount });
        }

        // ============================================================
        // PAYMENT
        // ============================================================
        let finalPaymentDetails = sale.paymentDetails;
        if (paymentDetails !== undefined) {
            (paymentDetails || []).forEach((p, i) => {
                const cardChargeError = validateCardCharge(p, i);
                if (cardChargeError) throw buildValidationError(cardChargeError);
            });
            finalPaymentDetails = (paymentDetails || []).map((p) => ({
                amount: Number(p.amount) || 0,
                paymentDate: p.paymentDate ? new Date(p.paymentDate) : new Date(),
                paymentMethod: p.paymentMethod || "CASH",
                cardCharge: normalizeCardCharge(p),
                notes: p.notes || "",
                attachments: Array.isArray(p.attachments)
                    ? p.attachments
                        .filter((a) => a && typeof a.url === "string" && a.url.trim())
                        .map((a) => ({
                            url: a.url.trim(),
                            key: typeof a.key === "string" ? a.key.trim() : null,
                            name: typeof a.name === "string" ? a.name.trim().slice(0, 200) : "",
                        }))
                    : [],
                handledBy: { userId: user._id, name: user.name || "", role: user.role || "" },
            }));
        }
        const paidAmount = round2(finalPaymentDetails.reduce((sum, p) => sum + (p.amount || 0), 0));
        // A trade-in pays part of the bill: the sale-time one is deducted
        // up front (netPayableAmount, same as createSale.controller.js) and a
        // post-sale one was credited against pending (tradeInCreditApplied,
        // createSaleTradeIn.controller.js). Both must survive an edit.
        // Sale Create Exchange where the showroom paid the customer
        // (tradeInSettlementDirection SHOWROOM_PAYS): only the part of the
        // trade-in that covered the sale is credit on it - the rest was
        // already refunded in cash (tradeInRefundDetails).
        const saleTradeInRefund = sale.tradeInEnabled ? round2(sale.tradeInRefundAmount || 0) : 0;
        if (saleTradeInRefund > 0 && totalAmount !== round2(sale.totalAmount)) {
            throw buildValidationError("The exchange refund was already paid to the customer, so this sale's amount can't change. Payments, notes and evidence can still be edited.");
        }
        const saleTradeInValue = sale.tradeInEnabled ? round2((sale.tradeInTotalValue || 0) - saleTradeInRefund) : 0;
        const tradeInCredit = round2(sale.tradeInCreditApplied || 0);
        // Balance already cleared by customer returns (createSaleReturn
        // .controller.js) - must survive an edit, same as tradeInCredit.
        const returnCredit = round2(sale.returnCreditApplied || 0);
        if (saleTradeInValue > totalAmount) {
            throw buildValidationError(`Sale total (${totalAmount}) can't be less than the trade-in value (${saleTradeInValue})`);
        }
        const payableAmount = round2(totalAmount - saleTradeInValue - tradeInCredit - returnCredit);
        if (payableAmount < 0) {
            throw buildValidationError(`Sale total (${totalAmount}) can't be less than the trade-in value already applied (${round2(saleTradeInValue + tradeInCredit)})`);
        }
        if (paidAmount > payableAmount) {
            throw buildValidationError(
                saleTradeInValue || tradeInCredit
                    ? `Paid amount (${paidAmount}) exceeds the amount payable after the trade-in (${Math.max(0, payableAmount)})`
                    : `Paid amount (${paidAmount}) exceeds total amount (${totalAmount})`
            );
        }
        const pendingAmount = round2(payableAmount - paidAmount);
        let paymentStatus = "UNPAID";
        if (pendingAmount <= 0 && totalAmount > 0 && (paidAmount > 0 || saleTradeInValue > 0 || tradeInCredit > 0 || returnCredit > 0)) paymentStatus = "PAID";
        else if (paidAmount > 0 || tradeInCredit > 0 || returnCredit > 0) paymentStatus = "PARTIAL";

        // Per-row comparison, not just the derived status/total summary -
        // that alone missed a real edit whenever total paid didn't change
        // (correcting a payment's method/date/notes, or just its evidence
        // files), which could falsely trip the "No changes detected"
        // guard below if that was the only thing edited in the request.
        const summarizePayments = (list) => (list || []).map((p) => ({
            amount: p.amount,
            paymentDate: p.paymentDate ? new Date(p.paymentDate).toISOString() : null,
            paymentMethod: p.paymentMethod,
            cardCharge: p.cardCharge || 0,
            notes: p.notes || "",
            attachments: (p.attachments || []).map((a) => a.key || a.url),
        }));
        const paymentsChanged = JSON.stringify(summarizePayments(finalPaymentDetails)) !== JSON.stringify(summarizePayments(sale.paymentDetails));

        const oldPaymentSummary = `${sale.paymentStatus} · Paid ${sale.paidAmount ?? 0}`;
        const newPaymentSummary = `${paymentStatus} · Paid ${paidAmount}`;
        if (paymentsChanged || oldPaymentSummary !== newPaymentSummary) {
            changes.push({ field: "paymentDetails", label: "Payment Details", oldValue: oldPaymentSummary, newValue: newPaymentSummary });
        }
        const convenienceFee = sumConvenienceFee(finalPaymentDetails);
        if (convenienceFee !== round2(sale.convenienceFee || 0)) {
            changes.push({ field: "convenienceFee", label: "Convenience Fee", oldValue: sale.convenienceFee || 0, newValue: convenienceFee });
        }

        if (changes.length === 0) {
            throw buildValidationError("No changes detected");
        }

        // ============================================================
        // EOD REVIEW RESET - every edit re-opens review, since review
        // must always reflect the latest edited state - regardless of
        // editor role, including SUPER_ADMIN's own edit (matches the
        // same "no one's own record is auto-approved" rule already
        // applied at creation time in createSale.controller.js).
        // ============================================================
        sale.processStatus = "PENDING_REVIEW";
        sale.reviewedBy = null;
        sale.reviewedAt = null;

        sale.items = workingItems;
        sale.subtotalAmount = subtotalAmount;
        sale.totalDiscount = totalDiscount;
        sale.totalSpecialDiscount = totalSpecialDiscountOf(workingItems);
        sale.totalGstAmount = totalGstAmount;
        sale.totalPurchaseGstAmount = totalPurchaseGstAmount;
        sale.totalProfit = totalProfit;
        sale.totalProfitAfterGst = totalProfitAfterGst;
        sale.totalAmount = totalAmount;
        if (sale.tradeInEnabled) sale.netPayableAmount = round2(totalAmount - saleTradeInValue);
        // Keep the Sale Create Exchange direction in step with the edited
        // amount (a total below the trade-in value is refused above, so a
        // refund is never created by an edit).
        if (sale.tradeInSettlementDirection && saleTradeInRefund === 0) {
            sale.tradeInSettlementDirection = computeTradeInSettlement(totalAmount, sale.tradeInTotalValue || 0).direction;
        }
        sale.paymentDetails = finalPaymentDetails;
        sale.convenienceFee = convenienceFee;
        sale.paidAmount = paidAmount;
        sale.pendingAmount = pendingAmount;
        sale.paymentStatus = paymentStatus;
        sale.updatedBy = user._id;

        await sale.save({ session });

        await SaleEditHistory.create([{
            saleId: sale._id,
            editedBy: user._id,
            editedByRole: user.role || "",
            changes,
        }], { session });

        await session.commitTransaction();
        session.endSession();

        return successResponse(res, "Sale updated successfully", {
            _id: sale._id,
            processStatus: sale.processStatus,
            changesCount: changes.length,
        });
    } catch (error) {
        await session.abortTransaction().catch(() => {});
        session.endSession();

        if (error.isValidation) {
            return errorResponse(res, error.message, 400);
        }

        console.error("Update Sale Error:", error);
        return errorResponse(res, error.message || "Failed to update sale", 500);
    }
};
