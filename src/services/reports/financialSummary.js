// services/reports/financialSummary.js
//
// Figures the Profit & Loss > Overall Financial Summary needs on top of
// the shared profit waterfall (profitCalculation.js). The waterfall stays
// the ONE source of Sale Amount / Purchase Cost (COGS) / Profit Before
// Tax / GST Tax / Final Profit - nothing here re-derives revenue or profit.
// This file only adds:
//
//   - device (unit) counts for sales and purchases
//   - stock purchased in the period, attributed to a branch item by item
//   - Exchange (Trade-in) and Showroom Replacement activity
//   - Expected Profit of the stock available today
//   - Discount analysis (overall + product-wise) of the period's sales
//
// The pure functions take already-fetched documents (so they can be
// tested without a database); the fetch* functions do the queries.

import Sale from "../../models/Sale.modal.js";
import Purchase from "../../models/Purchase.modal.js";
import SaleTradeIn from "../../models/SaleTradeIn.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import BatchStock from "../../models/BatchStock.model.js";
import { effectiveSaleAdjustmentMatch } from "./plReturnAdjustments.js";
// The shared Replacement cost-basis rule (currentCostBasis, else purchasePrice).
import { effectiveSerialCost } from "../inventory/serialCostBasis.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = (v) => Number(v) || 0;
const sameId = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);

// ============================================================
// SALE DEVICE COUNT - units on the period's sales as originally made
// (a serialized line is always exactly one unit; a batch line is its
// quantity). Returns are shown separately, never subtracted.
// ============================================================
export const saleLineUnits = (item) => (item?.isSerialized ? 1 : Math.max(0, num(item?.quantity)));
export const countSaleDevices = (sales) =>
  (sales || []).reduce((n, s) => n + (s.items || []).reduce((m, it) => m + saleLineUnits(it), 0), 0);

// ============================================================
// DISCOUNT ANALYSIS - straight from the stored sale lines, exactly as Sale
// Create and Sale Edit write them (createSale / updateSale controllers):
//   sellingPrice  reference (original) price per unit
//   subtotal      sellingPrice x quantity            -> Reference Selling Value
//   discount      the line's TOTAL discount (reference - actual price,
//                 never negative; batch lines: per-unit discount x qty)
//   subtotal - discount                              -> Actual Sold Value
// The stored discount is used as is - never recomputed, and never from
// today's product master price. Sale Edit rewrites these fields on the
// same line, so an edited sale carries exactly one (its current) discount.
// GST is not part of either value: new (batch) stock adds GST on top of the
// actual price, second-hand units pay margin GST out of it - so
// Sale Amount = Actual Sold Value + GST added on new stock.
// Trade-in / Replacement credit lives in Sale.tradeIn*, never in a line
// discount, and Replacement Sale Value never appears on a sale line - so
// neither can reach these figures. Returns never touch the sale lines, so
// a return can neither add nor remove a discount here.
// A line with no reference value (subtotal and sellingPrice both 0 or
// missing) contributes no discount.
// ============================================================
const isNum = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
export const saleLinePricing = (item) => {
  const units = saleLineUnits(item);
  const reference = isNum(item?.subtotal) ? Number(item.subtotal) : num(item?.sellingPrice) * units;
  const discount = reference > 0 ? Math.max(0, num(item?.discount)) : 0;
  const actual = reference - discount;
  // GST added on top of the actual price (batch / new stock only).
  const gstAdded = !item?.isSerialized && isNum(item?.finalAmount) ? Number(item.finalAmount) - actual : 0;
  return { units, reference, discount, actual, gstAdded };
};

const pct = (part, whole) => (whole > 0 ? round2((part / whole) * 100) : 0);
const perUnit = (amount, units) => (units > 0 ? round2(amount / units) : 0);
const finishDiscount = (t) => ({
  units: t.units,
  referenceValue: round2(t.reference),
  actualValue: round2(t.actual),
  discount: round2(t.discount),
  averageDiscountPerUnit: perUnit(t.discount, t.units),
  // Weighted by reference value: total discount / total reference value.
  discountPercent: pct(t.discount, t.reference),
});

// Product identity = the sale line's productId (serialized and batch lines
// of the same product master aggregate together; a line without one falls
// back to its name + model). Name / model shown are the line snapshots of
// the most recent sale of that product in the period.
export const summarizeDiscounts = (sales) => {
  const totals = { units: 0, reference: 0, actual: 0, discount: 0, special: 0, gstAdded: 0, lines: 0, discountedLines: 0 };
  const byProduct = new Map();
  for (const s of sales || []) {
    const when = new Date(s.saleDate || 0).getTime() || 0;
    for (const item of s.items || []) {
      const p = saleLinePricing(item);
      totals.units += p.units;
      totals.reference += p.reference;
      totals.actual += p.actual;
      totals.discount += p.discount;
      // Customer special pricing: the part of the line's discount that is the
      // special price (never more than the line's discount); the rest is
      // additional discount, so special + additional === discount exactly.
      totals.special += Math.min(p.discount, Math.max(0, Number(item?.pricing?.specialDiscount) || 0));
      totals.gstAdded += p.gstAdded;
      totals.lines += 1;
      if (p.discount > 0) totals.discountedLines += 1;

      const key = item?.productId ? `id:${String(item.productId)}` : `name:${item?.productName || ""}|${item?.modelNumber || ""}`;
      if (!byProduct.has(key)) byProduct.set(key, { productId: item?.productId || null, productName: "", modelNumber: "", isSerialized: !!item?.isSerialized, seenAt: -1, units: 0, reference: 0, actual: 0, discount: 0 });
      const row = byProduct.get(key);
      row.units += p.units;
      row.reference += p.reference;
      row.actual += p.actual;
      row.discount += p.discount;
      if (when >= row.seenAt) {
        row.seenAt = when;
        row.productName = item?.productName || row.productName;
        row.modelNumber = item?.modelNumber || row.modelNumber;
      }
    }
  }
  const products = [...byProduct.values()]
    .map((r) => ({ productId: r.productId, productName: r.productName || "Unknown product", modelNumber: r.modelNumber || "", isSerialized: r.isSerialized, ...finishDiscount(r) }))
    .sort((a, b) => b.discount - a.discount || b.referenceValue - a.referenceValue || a.productName.localeCompare(b.productName));
  return {
    totals: {
      ...finishDiscount(totals),
      specialDiscount: round2(totals.special),
      additionalDiscount: round2(round2(totals.discount) - round2(totals.special)),
      gstAddedOnNewStock: round2(totals.gstAdded),
      saleLines: totals.lines,
      discountedLines: totals.discountedLines,
    },
    products,
  };
};

// ============================================================
// PURCHASES BY BRANCH - the same attribution the Dashboard's branch
// comparison already uses: a branch's own purchase (poType BRANCH) belongs
// wholly to it; a CENTRAL purchase is split item by item by each item's
// destination branch. Without a branch filter every purchase counts whole.
// (Before this, a selected branch was credited with the FULL total of any
// central purchase that had even one item for it.)
// Returns null when the purchase has nothing for the branch.
// ============================================================
const sumQty = (items) => items.reduce((n, it) => n + Math.max(0, num(it?.quantity)), 0);
export const attributePurchase = (purchase, branchId = null) => {
  const items = purchase?.items || [];
  if (!branchId || (purchase.poType !== "CENTRAL" && sameId(purchase.branchId, branchId))) {
    return { amount: num(purchase.totalAmount), devices: sumQty(items) };
  }
  const mine = items.filter((it) => sameId(it.branchId, branchId));
  if (mine.length === 0) return null;
  return { amount: mine.reduce((s, it) => s + num(it.totalPrice), 0), devices: sumQty(mine) };
};
export const summarizePurchases = (purchases, branchId = null) => {
  const t = { count: 0, amount: 0, devices: 0 };
  for (const p of purchases || []) {
    const a = attributePurchase(p, branchId);
    if (!a) continue;
    t.count += 1;
    t.amount += a.amount;
    t.devices += a.devices;
  }
  t.amount = round2(t.amount);
  return t;
};

// ============================================================
// EXCHANGE (TRADE-IN) vs SHOWROOM REPLACEMENT - both arrive as
// Sale.tradeInItems; exchangeKind "SHOWROOM_UNIT" is a Replacement (one of
// our own sold units taken back), anything else (incl. records from before
// the field existed) is a Type 1 trade-in. A trade-in added AFTER the sale
// is its own SaleTradeIn record (it never touches sale.tradeInItems), so
// counting both sources cannot count one trade-in twice. The pseudo
// purchase a trade-in creates (Purchase.source CUSTOMER_EXCHANGE) is
// excluded from every purchase figure, so it is not counted there either.
//
// Credit = the value given to the customer (trade-in value / Replacement
// Current Value). It is part-payment for the new sale: not a discount,
// never deducted from Sale Amount, and no profit or loss when received -
// the item goes into stock at that same value and earns (or loses) only
// when it is sold again. Replacement Sale Value is never used here.
// ============================================================
const isShowroomUnit = (it) => it?.exchangeKind === "SHOWROOM_UNIT";
const tradeInItemUnits = (it) => (it?.isSerialized ? 1 : Math.max(0, num(it?.quantity)));
// Same value formula as tradeInProcessor / createSaleTradeIn.
const tradeInItemValue = (it) => (it?.isSerialized ? num(it?.purchasePrice) : num(it?.purchasePrice) * num(it?.quantity));

// Which credit a sale carried, by the same rule as the counts below:
// a Type 1 trade-in and/or a Type 2 Replacement (our own unit taken back).
export const saleCreditKinds = (sale) => {
  const items = sale?.tradeInEnabled ? sale.tradeInItems || [] : [];
  return {
    hasTradeIn: items.some((it) => !isShowroomUnit(it)),
    hasReplacementCredit: items.some(isShowroomUnit),
  };
};

// Sale Details > Serialized "Type" for one sold unit (business decision):
//   EXCHANGE     the sale included a Type 1 trade-in (wins if both apply)
//   REPLACEMENT  else: the sale used Replacement credit, or the unit itself
//                had been taken back in an earlier Replacement and is resold
//   DIRECT       otherwise
export const serializedSaleType = ({ hasTradeIn, hasReplacementCredit, resoldReplacementUnit }) => {
  if (hasTradeIn) return "EXCHANGE";
  if (hasReplacementCredit || resoldReplacementUnit) return "REPLACEMENT";
  return "DIRECT";
};

export const summarizeCreditActivity = (sales, postSaleTradeIns = []) => {
  const tradeIns = { count: 0, atSale: 0, afterSale: 0, units: 0, credit: 0, profitImpact: 0 };
  const replacements = { count: 0, units: 0, credit: 0, profitImpact: 0 };
  for (const s of sales || []) {
    if (!s.tradeInEnabled) continue;
    const items = s.tradeInItems || [];
    const type1 = items.filter((it) => !isShowroomUnit(it));
    const type2 = items.filter(isShowroomUnit);
    if (type1.length) {
      tradeIns.count += 1;
      tradeIns.atSale += 1;
      tradeIns.units += type1.reduce((n, it) => n + tradeInItemUnits(it), 0);
      tradeIns.credit += type1.reduce((n, it) => n + tradeInItemValue(it), 0);
    }
    if (type2.length) {
      replacements.count += 1;
      replacements.units += type2.reduce((n, it) => n + tradeInItemUnits(it), 0);
      replacements.credit += type2.reduce((n, it) => n + tradeInItemValue(it), 0);
    }
  }
  for (const t of postSaleTradeIns || []) {
    tradeIns.count += 1;
    tradeIns.afterSale += 1;
    tradeIns.units += (t.items || []).reduce((n, it) => n + tradeInItemUnits(it), 0);
    tradeIns.credit += num(t.totalValue);
  }
  tradeIns.credit = round2(tradeIns.credit);
  replacements.credit = round2(replacements.credit);
  return { tradeIns, replacements };
};

// ============================================================
// EXPECTED PROFIT (AVAILABLE STOCK - AS OF TODAY) - the Inventory
// screen's "Estimated Profit" (getInventoryDashboard.controller.js) with
// the same scope: AVAILABLE serials and ACTIVE batches only (sold,
// reserved, in-transit, damaged, missing and exhausted stock excluded),
// listed selling price minus cost, no GST or discount assumptions. Cost
// is the effective cost basis, so a Replacement unit counts at its Current
// Value. A snapshot of today's stock - independent of the report's dates.
// ============================================================
export const valueAvailableStock = (serials, batches) => {
  let costValue = 0, sellingValue = 0, serializedUnits = 0, nonSerializedUnits = 0;
  for (const s of serials || []) {
    if (s.status !== undefined && s.status !== "AVAILABLE") continue;
    costValue += effectiveSerialCost(s);
    sellingValue += num(s.sellingPrice);
    serializedUnits += 1;
  }
  for (const b of batches || []) {
    if (b.status !== undefined && b.status !== "ACTIVE") continue;
    const qty = num(b.availableQuantity);
    costValue += qty * num(b.purchasePrice);
    sellingValue += qty * num(b.sellingPrice);
    nonSerializedUnits += qty;
  }
  return {
    costValue: round2(costValue),
    sellingValue: round2(sellingValue),
    expectedProfit: round2(sellingValue - costValue),
    units: serializedUnits + nonSerializedUnits,
    serializedUnits,
    nonSerializedUnits,
  };
};

// ---------------- queries ----------------

// Stock purchased in [start, end] (IST bounds from the caller): completed,
// non-deleted vendor purchases only - trade-in pseudo-purchases excluded.
export const fetchPurchaseSummary = async (branchObjectId, start, end) => {
  const match = { isDeleted: false, status: "COMPLETED", source: { $ne: "CUSTOMER_EXCHANGE" }, purchaseDate: { $gte: start, $lte: end } };
  if (branchObjectId) match.$or = [{ branchId: branchObjectId }, { "items.branchId": branchObjectId }];
  const purchases = await Purchase.find(match).select("poType branchId totalAmount items.branchId items.totalPrice items.quantity").lean();
  return summarizePurchases(purchases, branchObjectId);
};

// Sale device count, discount analysis and trade-in / Replacement
// activity. `saleMatch` is the waterfall's own sale set (same sales,
// dates (IST) and branch as Sale Amount and Sale Count); trade-ins added
// after a sale are dated by when they were recorded.
export const fetchSaleActivity = async (saleMatch, branchObjectId, start, end) => {
  const tradeInMatch = { ...effectiveSaleAdjustmentMatch(), tradeInAt: { $gte: start, $lte: end } };
  if (branchObjectId) tradeInMatch.branchId = branchObjectId;
  const [sales, postSaleTradeIns] = await Promise.all([
    Sale.find(saleMatch).select("saleDate items.productId items.productName items.modelNumber items.isSerialized items.quantity items.sellingPrice items.subtotal items.discount items.pricing.specialDiscount items.finalAmount tradeInEnabled tradeInItems").lean(),
    SaleTradeIn.find(tradeInMatch).select("items.isSerialized items.quantity totalValue").lean(),
  ]);
  return { saleDevices: countSaleDevices(sales), discountAnalysis: summarizeDiscounts(sales), ...summarizeCreditActivity(sales, postSaleTradeIns) };
};

export const fetchAvailableStockValuation = async (branchObjectId) => {
  const serialFilter = { isDeleted: false, status: "AVAILABLE" };
  if (branchObjectId) serialFilter.currentBranchId = branchObjectId;
  const batchFilter = { status: "ACTIVE" };
  if (branchObjectId) batchFilter.branchId = branchObjectId;
  const [serials, batches] = await Promise.all([
    ProductSerial.find(serialFilter).select("status purchasePrice currentCostBasis sellingPrice").lean(),
    BatchStock.find(batchFilter).select("status availableQuantity purchasePrice sellingPrice").lean(),
  ]);
  return { asOf: new Date(), ...valueAvailableStock(serials, batches) };
};
