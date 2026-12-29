// services/sale/customerSpecialPricing.js
//
// Customer-specific special pricing for serial-number products.
//
// Selected customers buy eligible serial units at
//     special price = the unit's actual cost (effectiveSerialCost) + margin
// where the margin is the customer's own override, or the global default
// from Global Settings (GstConfig.specialPricing). Nothing is hardcoded.
//
// The sale line keeps the ERP's existing conventions - nothing about the
// money fields changes:
//   sellingPrice  the unit's normal list price (the line's reference)
//   discount      the FULL reduction from that list price to the actual
//                 price: special-pricing discount + any additional discount
//   finalAmount   the actual sale price
//   profit        actual sale price - cost (margin-scheme GST on that profit)
// so revenue, P&L, GST, invoices, returns and exchanges keep reading the
// same fields they always did. The breakdown below is informational only
// and always reconciles: specialDiscount + additionalDiscount === discount.
//
// Eligible units: AVAILABLE serial units bought from a vendor. Trade-in
// units (ProductSerial.source CUSTOMER_EXCHANGE) and replacement units
// (re-acquired by a showroom exchange - currentCostBasis set) never get
// special pricing. Batch / non-serial products never do either.
//
// Everything here is pure - no database access - so the controllers, the
// quote endpoint and the tests share exactly one copy of the rules.
import { effectiveSerialCost } from "../inventory/serialCostBasis.js";

export const SPECIAL_PRICING_SOURCE = "CUSTOMER_SPECIAL";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const validMargin = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v)) && Number(v) >= 0;

// A margin value from a request: null (clear) or a number >= 0 with at most
// 2 decimals. Returns { value } or { error }.
export const parseMarginInput = (raw, label = "Margin") => {
  if (raw === null || raw === undefined || raw === "") return { value: null };
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return { error: `${label} must be a number of 0 or more` };
  if (round2(n) !== n) return { error: `${label} can have at most 2 decimal places` };
  if (n > 10000000) return { error: `${label} is too large` };
  return { value: n };
};

// ---------------------------------------------------------------------
// Global customer identity: the normalized mobile number.
// ---------------------------------------------------------------------
// Customer records stay branch-scoped (one record per branch, never
// merged). The special pricing rule is GLOBAL (CustomerPricingRule), keyed
// by the customer's normalized mobile number, so the same person's record
// at any branch - same number, any common format - gets the same rule.
//   "9876543210", "+91 98765 43210", "919876543210", "09876543210"
//   -> "9876543210"
// Returns null when there is no usable number (fewer than 7 digits).
export const normalizeMobileKey = (raw) => {
  let digits = String(raw ?? "").replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith("0")) digits = digits.slice(1);
  return digits.length >= 7 && digits.length <= 15 ? digits : null;
};

// The stored spellings a normalized key can have on Customer.mobile, for an
// exact (index-friendly) lookup of every branch record of one customer.
export const mobileVariantsFor = (key) => {
  if (!key) return [];
  if (key.length !== 10) return [key];
  return [key, `91${key}`, `+91${key}`, `0${key}`];
};

// The margin that applies to this customer record right now, or null when
// it has no active special pricing: feature off, record missing /
// deactivated / deleted, no active global rule for its mobile number, or
// no margin configured. `rule` is the CustomerPricingRule found for the
// record's mobile key (or null); the key is re-checked here so a rule can
// never be applied to a record with a different number.
export const resolveCustomerMargin = (customer, rule, gstConfig) => {
  const global = gstConfig?.specialPricing;
  if (global?.enabled !== true) return null;
  if (!customer || customer.isDeleted || customer.isActive === false) return null;
  if (!rule || rule.isActive !== true) return null;
  const key = normalizeMobileKey(customer.mobile);
  if (!key || rule.mobileKey !== key) return null;
  if (validMargin(rule.marginOverride)) return round2(rule.marginOverride);
  if (validMargin(global.defaultMargin)) return round2(global.defaultMargin);
  return null;
};

export const isSpecialPricingEligibleSerial = (serial) =>
  !!serial &&
  serial.source !== "CUSTOMER_EXCHANGE" &&
  (serial.currentCostBasis === null || serial.currentCostBasis === undefined);

export const specialPriceFor = (serial, margin) => round2(effectiveSerialCost(serial) + Number(margin));

// Splits a line's total discount into the special-pricing part and the
// additional part. reference = the line's sellingPrice, specialPrice = the
// line's special price. Never negative; always sums to the discount.
export const splitSpecialDiscount = ({ reference, discount, specialPrice }) => {
  const total = round2(Math.max(0, Number(discount) || 0));
  const specialRoom = Math.max(0, round2(Number(reference) - Number(specialPrice)));
  const specialDiscount = round2(Math.min(total, specialRoom));
  return { specialDiscount, additionalDiscount: round2(total - specialDiscount) };
};

export const buildLinePricing = ({ listPrice, specialPrice, marginApplied, reference, discount }) => ({
  source: SPECIAL_PRICING_SOURCE,
  listPrice: round2(listPrice),
  specialPrice: round2(specialPrice),
  marginApplied: round2(marginApplied),
  ...splitSpecialDiscount({ reference, discount, specialPrice }),
});

// Validates a special-priced line exactly as the client sent it
// (reference sellingPrice + discount, the same shape every sale line uses)
// and returns its pricing snapshot. The client never sends the cost, the
// margin, the special price or the breakdown - all derived here.
//   Below the list price: the reference must BE the unit's list price, so
//   the whole reduction is in the discount (nothing hidden or re-based).
//   At or above the list price: the existing above-list rule - the actual
//   price is the reference, with no discount.
// The below-purchase-cost rule is checked by the caller, as for any line.
// Returns { pricing } or { error }.
export const checkSpecialLine = ({ serial, reference, discount, margin }) => {
  const listPrice = round2(Number(serial?.sellingPrice) || 0);
  const ref = round2(Number(reference) || 0);
  const disc = round2(Number(discount) || 0);
  const actual = round2(ref - disc);
  const specialPrice = specialPriceFor(serial, margin);

  if (listPrice > 0) {
    if (actual < listPrice && ref !== listPrice) {
      return { error: "the price sent doesn't match this unit's list price - refresh the sale and try again" };
    }
    if (actual >= listPrice && disc > 0 && ref !== listPrice) {
      return { error: "a price above the list price can't carry a discount" };
    }
  }
  return { pricing: buildLinePricing({ listPrice: listPrice > 0 ? listPrice : ref, specialPrice, marginApplied: margin, reference: ref, discount: disc }) };
};

// Default pricing for a special-priced unit when nobody typed a price
// (Sale Edit swap with no final price): the actual price is the special
// price - below the list price that is the list price with a discount,
// above it the special price itself (existing above-list rule).
export const defaultSpecialLine = ({ serial, margin }) => {
  const listPrice = round2(Number(serial?.sellingPrice) || 0);
  const specialPrice = specialPriceFor(serial, margin);
  if (listPrice > 0 && specialPrice < listPrice) return { reference: listPrice, discount: round2(listPrice - specialPrice) };
  return { reference: specialPrice, discount: 0 };
};

// The margin a sale's LATER lines follow (Sale Edit new lines / swaps,
// Replacement new units): the snapshot taken when the sale was created or
// its customer was changed - never today's settings. null = normal pricing.
export const saleSnapshotMargin = (sale) =>
  sale?.specialPricing?.applied === true && validMargin(sale.specialPricing.marginApplied) ? round2(sale.specialPricing.marginApplied) : null;

// Σ specialDiscount over sale lines (lines without special pricing add 0).
export const totalSpecialDiscountOf = (items = []) =>
  round2(items.reduce((sum, it) => sum + (it?.pricing?.source === SPECIAL_PRICING_SOURCE ? Number(it.pricing.specialDiscount) || 0 : 0), 0));

// Removes the margin from API output for anyone but SUPER_ADMIN (the margin
// plus the special price would give away the unit's cost).
export const hideSpecialPricingMargins = (sale, user) => {
  if (!sale || user?.role === "SUPER_ADMIN") return sale;
  for (const it of sale.items || []) {
    if (it?.pricing && typeof it.pricing === "object") delete it.pricing.marginApplied;
  }
  if (sale.specialPricing && typeof sale.specialPricing === "object") delete sale.specialPricing.marginApplied;
  return sale;
};

// Same, for a SaleExchange (Replacement) record: oldItem / newItem pricing.
export const hideExchangeSpecialPricingMargins = (exchange, user) => {
  if (!exchange || user?.role === "SUPER_ADMIN") return exchange;
  for (const side of ["oldItem", "newItem"]) {
    if (exchange[side]?.pricing && typeof exchange[side].pricing === "object") delete exchange[side].pricing.marginApplied;
  }
  return exchange;
};
