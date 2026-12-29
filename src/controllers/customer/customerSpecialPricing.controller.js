// controllers/customer/customerSpecialPricing.controller.js
//
// Customer special pricing - SUPER_ADMIN only (routes use onlySuperAdmin).
// One special-pricing customer = one Customer record (_id). The rule lives
// on that record (Customer.specialPricing). The mobile number is optional
// contact information and plays no part; records are never linked or
// merged across branches.
//
//   GET /customer/special-pricing                every record that has (or had)
//                                                special pricing
//   GET /customer/special-pricing/search?search= find a record to select: name /
//                                                mobile / email / GST, any
//                                                branch, with its branch name
//   PUT /customer/special-pricing/:customerId    { isActive, marginOverride }
//
// marginOverride: null / "" = use the global default margin.
import mongoose from "mongoose";
import Customer from "../../models/Customer.modal.js";
import { parseMarginInput } from "../../services/sale/customerSpecialPricing.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";

// Sub-paths listed one by one (never the parent "specialPricing" together
// with "+specialPricing.marginOverride", which would collide in MongoDB).
const SPECIAL_PRICING_SELECT =
  "name mobile branchId isActive specialPricing.isActive specialPricing.updatedBy specialPricing.updatedAt +specialPricing.marginOverride";

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const shape = (c) => ({
  _id: c._id,
  name: c.name,
  mobile: c.mobile || "",
  branch: c.branchId && typeof c.branchId === "object" ? { _id: c.branchId._id, name: c.branchId.name } : null,
  customerIsActive: c.isActive !== false,
  specialPricing: {
    isActive: c.specialPricing?.isActive === true,
    marginOverride: c.specialPricing?.marginOverride ?? null,
    updatedAt: c.specialPricing?.updatedAt || null,
    updatedByName: c.specialPricing?.updatedBy?.name || null,
  },
});

export const listCustomerSpecialPricingController = async (req, res) => {
  try {
    const customers = await Customer.find({
      isDeleted: false,
      $or: [{ "specialPricing.isActive": true }, { "specialPricing.updatedAt": { $ne: null } }],
    })
      .select(SPECIAL_PRICING_SELECT)
      .populate("branchId", "name")
      .populate("specialPricing.updatedBy", "name")
      .sort({ "specialPricing.isActive": -1, name: 1 })
      .lean();
    return successResponse(res, "Special pricing customers retrieved successfully", { customers: customers.map(shape) });
  } catch (error) {
    console.error("List Customer Special Pricing Error:", error);
    return errorResponse(res, error.message || "Failed to retrieve special pricing customers", 500);
  }
};

// Any branch's records (Super Admin), with the branch name so two records
// with the same name can be told apart. Active, non-deleted records only.
export const searchCustomerSpecialPricingController = async (req, res) => {
  try {
    const keyword = String(req.query.search || "").trim();
    if (keyword.length < 2) return successResponse(res, "Customers retrieved successfully", { customers: [] });
    const pattern = new RegExp(escapeRegex(keyword.slice(0, 100)), "i");
    const customers = await Customer.find({
      isDeleted: false,
      isActive: true,
      $or: [{ name: pattern }, { mobile: pattern }, { email: pattern }, { gstNumber: pattern }],
    })
      .select(SPECIAL_PRICING_SELECT)
      .populate("branchId", "name")
      .sort({ name: 1 })
      .limit(20)
      .lean();
    return successResponse(res, "Customers retrieved successfully", { customers: customers.map(shape) });
  } catch (error) {
    console.error("Search Customer Special Pricing Error:", error);
    return errorResponse(res, error.message || "Failed to search customers", 500);
  }
};

export const setCustomerSpecialPricingController = async (req, res) => {
  try {
    const { customerId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(customerId))) return errorResponse(res, "Invalid customer ID", 400);
    const { isActive, marginOverride } = req.body || {};
    if (typeof isActive !== "boolean") return errorResponse(res, "'isActive' must be true or false", 400);
    const margin = parseMarginInput(marginOverride, "Customer margin");
    if (margin.error) return errorResponse(res, margin.error, 400);

    const customer = await Customer.findOne({ _id: customerId, isDeleted: false }).select("isActive").lean();
    if (!customer) return errorResponse(res, "Customer not found", 404);
    if (isActive && customer.isActive === false) {
      return errorResponse(res, "This customer is deactivated - reactivate them before turning on special pricing", 400);
    }

    const updated = await Customer.findOneAndUpdate(
      { _id: customerId, isDeleted: false },
      {
        $set: {
          "specialPricing.isActive": isActive,
          "specialPricing.marginOverride": margin.value,
          "specialPricing.updatedBy": req.user._id,
          "specialPricing.updatedAt": new Date(),
        },
      },
      { returnDocument: "after", runValidators: true },
    )
      .select(SPECIAL_PRICING_SELECT)
      .populate("branchId", "name")
      .populate("specialPricing.updatedBy", "name")
      .lean();
    if (!updated) return errorResponse(res, "Customer not found", 404);
    return successResponse(
      res,
      isActive ? "Special pricing saved for this customer" : "Special pricing turned off for this customer",
      { customer: shape(updated) },
    );
  } catch (error) {
    console.error("Set Customer Special Pricing Error:", error);
    return errorResponse(res, error.message || "Failed to save special pricing", 500);
  }
};
