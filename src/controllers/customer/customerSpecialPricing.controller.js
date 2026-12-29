// controllers/customer/customerSpecialPricing.controller.js
//
// Customer special pricing rules - SUPER_ADMIN only (routes use
// onlySuperAdmin). A rule is GLOBAL (CustomerPricingRule), keyed by the
// customer's normalized mobile number, so it applies to that customer's
// record at every branch. Customer records themselves stay branch-scoped and
// are never merged or changed here.
//
//   GET  /customer/special-pricing                 every rule, with the branch
//                                                  records it currently matches
//   POST /customer/special-pricing                 { customerId, marginOverride }
//                                                  select a customer (any branch
//                                                  record) - creates the rule for
//                                                  its mobile number, or turns
//                                                  the existing one back on
//   PUT  /customer/special-pricing/rules/:ruleId   { isActive, marginOverride }
//
// marginOverride: null / "" = use the global default margin.
import mongoose from "mongoose";
import Customer from "../../models/Customer.modal.js";
import CustomerPricingRule from "../../models/CustomerPricingRule.model.js";
import { normalizeMobileKey, mobileVariantsFor, parseMarginInput } from "../../services/sale/customerSpecialPricing.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";

// The branch records each rule currently matches (same normalized mobile).
const withRecords = async (rules) => {
  const variants = [...new Set(rules.flatMap((r) => mobileVariantsFor(r.mobileKey)))];
  const records = variants.length
    ? await Customer.find({ isDeleted: false, mobile: { $in: variants } })
        .select("name mobile branchId isActive")
        .populate("branchId", "name")
        .lean()
    : [];
  const byKey = new Map();
  for (const c of records) {
    const key = normalizeMobileKey(c.mobile);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push({
      _id: c._id,
      name: c.name,
      branch: c.branchId && typeof c.branchId === "object" ? { _id: c.branchId._id, name: c.branchId.name } : null,
      isActive: c.isActive !== false,
    });
  }
  return rules.map((r) => ({
    _id: r._id,
    mobileKey: r.mobileKey,
    customerName: r.customerName || "",
    isActive: r.isActive === true,
    marginOverride: r.marginOverride ?? null,
    updatedAt: r.updatedAt || null,
    updatedByName: r.updatedBy?.name || null,
    records: (byKey.get(r.mobileKey) || []).sort((a, b) => String(a.branch?.name || "").localeCompare(String(b.branch?.name || ""))),
  }));
};

const loadShaped = async (ruleId) => {
  const rule = await CustomerPricingRule.findById(ruleId).populate("updatedBy", "name").lean();
  return rule ? (await withRecords([rule]))[0] : null;
};

export const listCustomerSpecialPricingController = async (req, res) => {
  try {
    const rules = await CustomerPricingRule.find({})
      .populate("updatedBy", "name")
      .sort({ isActive: -1, customerName: 1 })
      .lean();
    return successResponse(res, "Special pricing customers retrieved successfully", { rules: await withRecords(rules) });
  } catch (error) {
    console.error("List Customer Special Pricing Error:", error);
    return errorResponse(res, error.message || "Failed to retrieve special pricing customers", 500);
  }
};

export const addCustomerSpecialPricingController = async (req, res) => {
  try {
    const { customerId, marginOverride } = req.body || {};
    if (!customerId || !mongoose.Types.ObjectId.isValid(String(customerId))) return errorResponse(res, "Invalid customer ID", 400);
    const margin = parseMarginInput(marginOverride, "Customer margin");
    if (margin.error) return errorResponse(res, margin.error, 400);

    const customer = await Customer.findOne({ _id: customerId, isDeleted: false }).select("name mobile isActive").lean();
    if (!customer) return errorResponse(res, "Customer not found", 404);
    if (customer.isActive === false) return errorResponse(res, "This customer is deactivated - reactivate them first", 400);
    const mobileKey = normalizeMobileKey(customer.mobile);
    if (!mobileKey) {
      return errorResponse(res, "This customer has no valid mobile number. Special pricing follows the customer's mobile number across branches - add one first.", 400);
    }

    const rule = await CustomerPricingRule.findOneAndUpdate(
      { mobileKey },
      {
        $set: { isActive: true, marginOverride: margin.value, updatedBy: req.user._id },
        $setOnInsert: { mobileKey, customerName: customer.name, sourceCustomerId: customer._id, createdBy: req.user._id },
      },
      { upsert: true, returnDocument: "after", runValidators: true },
    );
    return successResponse(res, "Special pricing saved for this customer at every branch", { rule: await loadShaped(rule._id) });
  } catch (error) {
    if (error?.code === 11000) return errorResponse(res, "This customer was just added by someone else - refresh and try again", 409);
    console.error("Add Customer Special Pricing Error:", error);
    return errorResponse(res, error.message || "Failed to save special pricing", 500);
  }
};

export const updateCustomerSpecialPricingController = async (req, res) => {
  try {
    const { ruleId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(String(ruleId))) return errorResponse(res, "Invalid rule ID", 400);
    const { isActive, marginOverride } = req.body || {};
    if (typeof isActive !== "boolean") return errorResponse(res, "'isActive' must be true or false", 400);
    const margin = parseMarginInput(marginOverride, "Customer margin");
    if (margin.error) return errorResponse(res, margin.error, 400);

    const rule = await CustomerPricingRule.findByIdAndUpdate(
      ruleId,
      { $set: { isActive, marginOverride: margin.value, updatedBy: req.user._id } },
      { returnDocument: "after", runValidators: true },
    );
    if (!rule) return errorResponse(res, "Special pricing rule not found", 404);
    return successResponse(res, isActive ? "Special pricing saved for this customer at every branch" : "Special pricing turned off for this customer", { rule: await loadShaped(rule._id) });
  } catch (error) {
    console.error("Update Customer Special Pricing Error:", error);
    return errorResponse(res, error.message || "Failed to save special pricing", 500);
  }
};
