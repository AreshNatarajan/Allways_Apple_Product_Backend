// controllers/sale/getSpecialPriceQuote.controller.js
//
// POST /sale/special-price-quote  { customerId, serialIds: [...], saleId? }
//
// Tells the sale screens which scanned serial units get customer special
// pricing and at what price, so staff see it before saving. Returns ONLY
// the list price and the special price per unit - never the cost or the
// margin. The sale save recomputes everything from the database anyway
// (customerSpecialPricing.js); this is display help, not an authority.
//
//   no saleId  - Sale Create: the customer record's current special
//                pricing, units at the user's own branch.
//   saleId     - Sale Edit / Replacement on an existing sale: the sale's
//                snapshot margin, or - when Sale Edit is changing the
//                customer - the new customer's current rule. Units at the
//                sale's branch.
// The customer record must belong to that branch (customer records are
// branch-scoped): another branch's record is refused (400), exactly as when
// the sale is saved.
import mongoose from "mongoose";
import Sale from "../../models/Sale.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import { getOrCreateGstConfig } from "../../services/gstConfig/getOrCreateGstConfig.js";
import { canAccessSaleBranch, OTHER_BRANCH_SALE_MESSAGE } from "../../services/sale/saleBranchAccess.js";
import { loadCustomerSpecialPricing, checkCustomerBranch } from "../../services/sale/customerPricingRule.service.js";
import {
  saleSnapshotMargin,
  isSpecialPricingEligibleSerial,
  specialPriceFor,
} from "../../services/sale/customerSpecialPricing.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";

const MAX_SERIALS = 200;

export const getSpecialPriceQuoteController = async (req, res) => {
  try {
    const user = req.user;
    const { customerId, serialIds, saleId } = req.body || {};
    const ids = Array.isArray(serialIds) ? [...new Set(serialIds.map(String))] : [];
    if (ids.length > MAX_SERIALS) return errorResponse(res, `At most ${MAX_SERIALS} units per request`, 400);
    if (ids.some((id) => !mongoose.Types.ObjectId.isValid(id))) return errorResponse(res, "Invalid serial ID", 400);

    let branchId = user.branchId;
    let margin = null;
    const config = await getOrCreateGstConfig();

    const loadCustomerMargin = async (id, atBranchId) =>
      (await loadCustomerSpecialPricing({ customerId: id, branchId: atBranchId, gstConfig: config })).margin;

    if (saleId) {
      if (!mongoose.Types.ObjectId.isValid(saleId)) return errorResponse(res, "Invalid sale ID", 400);
      const sale = await Sale.findOne({ _id: saleId, isDeleted: false }).select("branchId customerId specialPricing").lean();
      if (!sale) return errorResponse(res, "Sale not found", 404);
      if (!canAccessSaleBranch(user, sale.branchId)) return errorResponse(res, OTHER_BRANCH_SALE_MESSAGE, 403);
      branchId = sale.branchId;
      const customerChanging = customerId && String(customerId) !== String(sale.customerId);
      if (customerChanging) {
        const refused = await checkCustomerBranch({ customerId, branchId });
        if (refused) return errorResponse(res, refused.message, refused.status);
      }
      margin = customerChanging ? await loadCustomerMargin(customerId, branchId) : saleSnapshotMargin(sale);
    } else {
      if (!branchId) return errorResponse(res, "Branch not assigned to user", 400);
      if (customerId) {
        const refused = await checkCustomerBranch({ customerId, branchId });
        if (refused) return errorResponse(res, refused.message, refused.status);
      }
      margin = await loadCustomerMargin(customerId, branchId);
    }

    if (margin === null || ids.length === 0) {
      return successResponse(res, "Special price quote", { applies: margin !== null, items: [] });
    }

    const serials = await ProductSerial.find({ _id: { $in: ids }, currentBranchId: branchId, status: "AVAILABLE" })
      .select("sellingPrice purchasePrice currentCostBasis source")
      .lean();
    const items = serials.map((s) => {
      const eligible = isSpecialPricingEligibleSerial(s);
      return {
        productSerialId: String(s._id),
        eligible,
        listPrice: Number(s.sellingPrice) || 0,
        specialPrice: eligible ? specialPriceFor(s, margin) : null,
      };
    });
    return successResponse(res, "Special price quote", { applies: true, items });
  } catch (error) {
    console.error("Special Price Quote Error:", error);
    return errorResponse(res, error.message || "Failed to get special prices", 500);
  }
};
