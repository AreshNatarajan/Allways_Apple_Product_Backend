// services/sale/customerPricingRule.service.js
//
// Database side of customer special pricing: the margin for a sale's
// customer record. The pure rules (margin choice, line maths) are in
// customerSpecialPricing.js.
//
// One special-pricing customer = one Customer record, identified by its
// _id. The rule is stored on that record (Customer.specialPricing); the
// mobile number plays no part, and records are never linked or merged.
import mongoose from "mongoose";
import Customer from "../../models/Customer.modal.js";
import { resolveCustomerMargin } from "./customerSpecialPricing.js";

// The special pricing for `customerId` on a sale at `branchId`:
//   { margin, customer }   margin null = normal pricing.
//
// The customer record is loaded from the database and must belong to the
// sale's branch (customer records are branch-scoped): another branch's
// record is never accepted for pricing. Nothing is taken from the request
// except the id.
export const loadCustomerSpecialPricing = async ({ customerId, branchId, gstConfig, session = null }) => {
  const none = { margin: null, customer: null };
  if (gstConfig?.specialPricing?.enabled !== true) return none;
  if (!customerId || !mongoose.Types.ObjectId.isValid(String(customerId))) return none;
  if (!branchId) return none;

  const customer = await Customer.findOne({ _id: customerId, isDeleted: false })
    .select("+specialPricing.marginOverride")
    .session(session)
    .lean();
  if (!customer || String(customer.branchId) !== String(branchId)) return { ...none, customer };
  return { margin: resolveCustomerMargin(customer, gstConfig), customer };
};

// ------------------------------------------------------------------------
// Customer ownership: customer records are branch-scoped, so a sale only
// takes a customer record of its own branch. Used by Sale Create, Sale Edit
// (when the customer is changed) and the special price quote, so all three
// accept and refuse exactly the same records.
// ------------------------------------------------------------------------
export const FOREIGN_CUSTOMER_MESSAGE = "This customer belongs to another branch - select a customer of this branch";

// null when `customerId` is a customer record of `branchId`, otherwise
// { status, message } to refuse the request with.
export const checkCustomerBranch = async ({ customerId, branchId, session = null }) => {
  if (!customerId || !mongoose.Types.ObjectId.isValid(String(customerId))) return { status: 400, message: "Invalid customer ID" };
  const customer = await Customer.findById(customerId).select("branchId").session(session).lean();
  if (!customer) return { status: 404, message: "Customer not found" };
  if (!branchId || String(customer.branchId) !== String(branchId)) return { status: 400, message: FOREIGN_CUSTOMER_MESSAGE };
  return null;
};
