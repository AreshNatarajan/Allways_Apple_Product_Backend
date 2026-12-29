// services/sale/customerPricingRule.service.js
//
// Database side of customer special pricing: finds the GLOBAL rule for a
// sale's customer record. The pure rules (normalization, margin choice,
// line maths) are in customerSpecialPricing.js.
import mongoose from "mongoose";
import Customer from "../../models/Customer.modal.js";
import CustomerPricingRule from "../../models/CustomerPricingRule.model.js";
import { normalizeMobileKey, resolveCustomerMargin } from "./customerSpecialPricing.js";

// The special pricing for `customerId` on a sale at `branchId`:
//   { margin, rule, customer }   margin null = normal pricing.
//
// The customer record is loaded from the database and must belong to the
// sale's branch (customer records are branch-scoped): an id of another
// branch's record never unlocks special pricing here. Its own stored mobile
// number is the global identity - the same rule applies to the same
// person's record at every branch. Nothing is taken from the request
// except the id.
export const loadCustomerSpecialPricing = async ({ customerId, branchId, gstConfig, session = null }) => {
  const none = { margin: null, rule: null, customer: null };
  if (gstConfig?.specialPricing?.enabled !== true) return none;
  if (!customerId || !mongoose.Types.ObjectId.isValid(String(customerId))) return none;
  if (!branchId) return none;

  const customer = await Customer.findOne({ _id: customerId, isDeleted: false })
    .select("branchId mobile isActive isDeleted")
    .session(session)
    .lean();
  if (!customer || String(customer.branchId) !== String(branchId)) return { ...none, customer };

  const key = normalizeMobileKey(customer.mobile);
  if (!key) return { ...none, customer };
  const rule = await CustomerPricingRule.findOne({ mobileKey: key }).session(session).lean();
  return { margin: resolveCustomerMargin(customer, rule, gstConfig), rule, customer };
};
