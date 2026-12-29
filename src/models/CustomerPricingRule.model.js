import mongoose from "mongoose";

// ============================================================
// CUSTOMER PRICING RULE - customer-specific special pricing, GLOBAL
// ============================================================
// Customer records are branch-scoped (Customer.branchId) and are never
// merged, so one person can have a record at Chennai, another at
// Coimbatore, and so on. Their special pricing must be the same at every
// branch, so the rule lives here - once - keyed by the customer's
// normalized mobile number (services/sale/customerSpecialPricing.js
// normalizeMobileKey), never per branch and never per record.
//
// At sale time the backend loads the sale's own customer record (from the
// sale's branch), normalizes ITS stored mobile number and looks the rule up
// by that key - nothing about the customer or the rule comes from the
// request body.
//
// SUPER_ADMIN only (create / change / list). Never deleted: switched off
// with isActive (soft, like everything else in this ERP), so the rule a
// past sale used stays on record. Each sale keeps its own margin snapshot
// (Sale.specialPricing), so changing a rule never re-prices a sale.
const customerPricingRuleSchema = new mongoose.Schema(
  {
    // Normalized mobile number - the customer's global identity here.
    mobileKey: { type: String, required: true, trim: true },

    isActive: { type: Boolean, default: true },

    // null = use the global default margin (GstConfig.specialPricing).
    marginOverride: { type: Number, default: null, min: 0 },

    // Display label only (the record the Super Admin selected from).
    customerName: { type: String, default: "", trim: true },
    sourceCustomerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", default: null },

    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
  },
  { timestamps: true },
);

// One rule per customer (per normalized mobile number), across all branches.
customerPricingRuleSchema.index({ mobileKey: 1 }, { unique: true });

const CustomerPricingRule = mongoose.model("CustomerPricingRule", customerPricingRuleSchema);

export default CustomerPricingRule;
