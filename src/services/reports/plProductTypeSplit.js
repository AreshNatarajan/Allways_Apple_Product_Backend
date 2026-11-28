// services/reports/plProductTypeSplit.js
//
// PROFIT & LOSS - SERIALIZED vs NON-SERIALIZED PRODUCTS, each calculated
// on its own, then added up: Overall = Serialized + Non-Serialized for
// every figure. Each sum is also checked against the report's existing,
// independently computed figure (checks) - a difference is reported, never
// hidden or spread.
//
// GST (nothing here applies, derives or changes GST - it only reads what
// each sale line stored when it was sold):
//   Serialized      no GST under the current business operation: units are
//                   gstApplicable = false, so createSale.controller.js
//                   stores gstAmount = 0 and purchaseGstAmount = 0 on the
//                   line whatever the Global GST configuration says. A
//                   serialized line that does carry GST (a unit bought with
//                   the toggle ON) is reported as such - `gstOnMargin` and
//                   `gstLines` - never silently dropped.
//   Non-serialized  the existing Standard GST behaviour: the line's output
//                   GST (gstAmount) and ITC (purchaseGstAmount; 0 for
//                   customer-exchange stock - services/sale/tradeInItc.js).
//                   Both pass through to the government, so they never move
//                   profit.
//
// Each type runs the SAME waterfall as the whole report
// (profitCalculation.js composeProfit), fed only with its own figures:
//   sale components  Σ over that type's SALE LINES of the period's sales:
//                    finalAmount, subtotal - discount, gstAmount,
//                    purchaseGstAmount, profit - the values the Sale
//                    document's own totals are summed from (createSale /
//                    updateSale), so the two types add up to the
//                    document-level totals the summary cards use.
//   return rows      the P&L's own RETURN rows (plReturnAdjustments.js),
//                    by the returned line's isSerialized
//   swap rows        post-sale unit exchanges - serialized only
//   vendor loss      PurchaseReturn.refundShortfall, split by the returned
//                    items' type (plVendorReturnLoss.js splitShortfallByType)
//
// Per type:
//   Gross Profit          = Σ line profit (Net Sale Amount - COGS)
//   GST on margin         = serialized output GST (0 under current rules) -
//                           the only GST that reduces profit
//   Profit before returns = Gross Profit - GST on margin + unit swap impact
//                           - Vendor Return Loss          (Final Profit card)
//   Return impact         = -Profit Reversal + Return Deduction
//   Final Profit          = Profit before returns + Return impact
//                           (after returns - the Net Profit card)
// Customer returns count on their return date, purchases on their purchase
// date, sales on their sale date - IST, the report's own period and branch.

import Sale from "../../models/Sale.modal.js";
import Purchase from "../../models/Purchase.modal.js";
import Product from "../../models/Product.modal.js";
import SaleTradeIn from "../../models/SaleTradeIn.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import BatchStock from "../../models/BatchStock.model.js";
import { EXCHANGE_BATCH_FLAG_STAGES } from "../sale/tradeInItc.js";
import { effectiveSerialCost } from "../inventory/serialCostBasis.js";
import { composeProfit } from "./profitCalculation.js";
import { sumAdjustmentRows, effectiveSaleAdjustmentMatch } from "./plReturnAdjustments.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const sameId = (a, b) => a !== null && a !== undefined && b !== null && b !== undefined && String(a) === String(b);
const sumBy = (list, fn) => round2((list || []).reduce((t, x) => t + num(fn(x)), 0));

export const SERIALIZED = "serialized";
export const NON_SERIALIZED = "nonSerialized";
export const PRODUCT_TYPES = [SERIALIZED, NON_SERIALIZED];
const typeOfFlag = (isSerialized) => (isSerialized === true ? SERIALIZED : NON_SERIALIZED);

// A P&L adjustment row's product type. Post-sale unit swaps are serialized
// only (createSaleExchange.controller.js).
export const adjustmentRowType = (r) => (r?.type === "EXCHANGE" ? SERIALIZED : typeOfFlag(r?.isSerialized));

// ============================================================
// SALE LINES of the period's sales, summed per product type.
// ============================================================
const emptyLineTotals = () => ({ grossSales: 0, reference: 0, discount: 0, gstCollected: 0, inputGstCredit: 0, baseProfit: 0, units: 0, lines: 0, salesCount: 0, gstLines: 0 });

export const fetchSaleLineTotalsByType = async (match) => {
  const rows = await Sale.aggregate([
    { $match: match },
    { $unwind: "$items" },
    ...EXCHANGE_BATCH_FLAG_STAGES,
    {
      $group: {
        _id: { $eq: ["$items.isSerialized", true] },
        grossSales: { $sum: { $ifNull: ["$items.finalAmount", 0] } },
        // Reference value before discount - the stored subtotal, else
        // sellingPrice x quantity (saleLinePricing's own fallback).
        reference: {
          $sum: {
            $ifNull: [
              "$items.subtotal",
              { $multiply: [{ $ifNull: ["$items.sellingPrice", 0] }, { $cond: [{ $eq: ["$items.isSerialized", true] }, 1, { $ifNull: ["$items.quantity", 0] }] }] },
            ],
          },
        },
        discount: { $sum: { $ifNull: ["$items.discount", 0] } },
        gstCollected: { $sum: { $ifNull: ["$items.gstAmount", 0] } },
        // No ITC on customer-exchange stock (services/sale/tradeInItc.js).
        inputGstCredit: { $sum: { $cond: ["$items.fromCustomerExchange", 0, { $ifNull: ["$items.purchaseGstAmount", 0] }] } },
        baseProfit: { $sum: { $ifNull: ["$items.profit", 0] } },
        units: { $sum: { $cond: [{ $eq: ["$items.isSerialized", true] }, 1, { $max: [0, { $ifNull: ["$items.quantity", 0] }] }] } },
        lines: { $sum: 1 },
        gstLines: { $sum: { $cond: [{ $gt: [{ $ifNull: ["$items.gstAmount", 0] }, 0] }, 1, 0] } },
        saleIds: { $addToSet: "$_id" },
      },
    },
  ]);
  const out = { [SERIALIZED]: emptyLineTotals(), [NON_SERIALIZED]: emptyLineTotals() };
  for (const r of rows) {
    const { _id, saleIds, ...rest } = r;
    out[_id === true ? SERIALIZED : NON_SERIALIZED] = { ...emptyLineTotals(), ...rest, salesCount: (saleIds || []).length };
  }
  return out;
};

// ============================================================
// TRADE-IN / REPLACEMENT CREDIT per type - the same records and rules as
// financialSummary.js summarizeCreditActivity (credit is part-payment, no
// profit impact), split by the traded-in item's own type. A post-sale
// trade-in's credit is its totalValue, split by the items' value.
// A record with items of both types counts once in each type.
// ============================================================
const isShowroomUnit = (it) => it?.exchangeKind === "SHOWROOM_UNIT";
const creditItemUnits = (it) => (it?.isSerialized ? 1 : Math.max(0, num(it?.quantity)));
const creditItemValue = (it) => (it?.isSerialized ? num(it?.purchasePrice) : num(it?.purchasePrice) * num(it?.quantity));

export const summarizeCreditByType = (sales, postSaleTradeIns = []) => {
  const blank = () => ({ tradeIns: { count: 0, units: 0, credit: 0 }, replacements: { count: 0, units: 0, credit: 0 } });
  const out = { [SERIALIZED]: blank(), [NON_SERIALIZED]: blank() };
  for (const s of sales || []) {
    if (!s.tradeInEnabled) continue;
    const items = s.tradeInItems || [];
    for (const t of PRODUCT_TYPES) {
      const mine = items.filter((it) => typeOfFlag(it?.isSerialized) === t);
      const type1 = mine.filter((it) => !isShowroomUnit(it));
      const type2 = mine.filter(isShowroomUnit);
      if (type1.length) {
        out[t].tradeIns.count += 1;
        out[t].tradeIns.units += type1.reduce((n, it) => n + creditItemUnits(it), 0);
        out[t].tradeIns.credit += type1.reduce((n, it) => n + creditItemValue(it), 0);
      }
      if (type2.length) {
        out[t].replacements.count += 1;
        out[t].replacements.units += type2.reduce((n, it) => n + creditItemUnits(it), 0);
        out[t].replacements.credit += type2.reduce((n, it) => n + creditItemValue(it), 0);
      }
    }
  }
  for (const tr of postSaleTradeIns || []) {
    const items = tr.items || [];
    const sItems = items.filter((it) => it?.isSerialized === true);
    const nItems = items.filter((it) => it?.isSerialized !== true);
    const total = num(tr.totalValue);
    const sValue = sItems.reduce((n, it) => n + creditItemValue(it), 0);
    const nValue = nItems.reduce((n, it) => n + creditItemValue(it), 0);
    let sCredit = 0;
    if (sItems.length && !nItems.length) sCredit = total;
    else if (sItems.length && nItems.length) sCredit = sValue + nValue > 0 ? round2(total * (sValue / (sValue + nValue))) : 0;
    const parts = { [SERIALIZED]: { items: sItems, credit: sCredit }, [NON_SERIALIZED]: { items: nItems, credit: total - sCredit } };
    for (const t of PRODUCT_TYPES) {
      if (!parts[t].items.length && Math.abs(parts[t].credit) < 0.005) continue;
      out[t].tradeIns.count += 1;
      out[t].tradeIns.units += parts[t].items.reduce((n, it) => n + creditItemUnits(it), 0);
      out[t].tradeIns.credit += parts[t].credit;
    }
  }
  for (const t of PRODUCT_TYPES) {
    out[t].tradeIns.credit = round2(out[t].tradeIns.credit);
    out[t].replacements.credit = round2(out[t].replacements.credit);
  }
  return out;
};

// ============================================================
// EXPECTED PROFIT per type - today's available stock, the same rules as
// financialSummary.js valueAvailableStock (serial: AVAILABLE, cost =
// effectiveSerialCost; batch: ACTIVE, availableQuantity).
// ============================================================
export const valueAvailableStockByType = (serials, batches) => {
  const s = { units: 0, costValue: 0, sellingValue: 0 };
  const n = { units: 0, costValue: 0, sellingValue: 0 };
  for (const x of serials || []) {
    if (x.status !== undefined && x.status !== "AVAILABLE") continue;
    s.costValue += effectiveSerialCost(x);
    s.sellingValue += num(x.sellingPrice);
    s.units += 1;
  }
  for (const b of batches || []) {
    if (b.status !== undefined && b.status !== "ACTIVE") continue;
    const qty = num(b.availableQuantity);
    n.costValue += qty * num(b.purchasePrice);
    n.sellingValue += qty * num(b.sellingPrice);
    n.units += qty;
  }
  const finish = (t) => {
    const costValue = round2(t.costValue);
    const sellingValue = round2(t.sellingValue);
    return { units: t.units, costValue, sellingValue, expectedProfit: round2(sellingValue - costValue) };
  };
  return { [SERIALIZED]: finish(s), [NON_SERIALIZED]: finish(n) };
};

// ============================================================
// STOCK PURCHASED per type - the same purchases and branch attribution as
// financialSummary.js summarizePurchases / attributePurchase. A purchase
// item is serialized when it carries serial numbers, non-serialized when
// it carries batches, else by its Product. Value = totalPrice -
// purchaseGstAmount; GST = purchaseGstAmount (0 on serialized). A whole
// purchase's round-off (totalAmount - Σ items) belongs to no one type and
// is reported on its own.
// ============================================================
export const purchaseItemType = (it, serializedProductIds = new Set()) => {
  if ((it?.serialNumbers || []).length > 0) return SERIALIZED;
  if ((it?.batches || []).length > 0) return NON_SERIALIZED;
  return serializedProductIds.has(String(it?.productId)) ? SERIALIZED : NON_SERIALIZED;
};

export const summarizePurchasesByType = (purchases, branchId = null, serializedProductIds = new Set()) => {
  const blank = () => ({ units: 0, value: 0, gst: 0, amount: 0 });
  const out = { [SERIALIZED]: blank(), [NON_SERIALIZED]: blank(), roundOff: 0 };
  const add = (it) => {
    const t = purchaseItemType(it, serializedProductIds);
    const amount = num(it.totalPrice);
    const gst = num(it.purchaseGstAmount);
    out[t].units += Math.max(0, num(it.quantity));
    out[t].amount += amount;
    out[t].gst += gst;
    out[t].value += amount - gst;
  };
  for (const p of purchases || []) {
    const items = p?.items || [];
    if (!branchId || (p.poType !== "CENTRAL" && sameId(p.branchId, branchId))) {
      items.forEach(add);
      out.roundOff += num(p.totalAmount) - items.reduce((t, it) => t + num(it.totalPrice), 0);
    } else {
      items.filter((it) => sameId(it.branchId, branchId)).forEach(add);
    }
  }
  for (const t of PRODUCT_TYPES) for (const k of ["value", "gst", "amount"]) out[t][k] = round2(out[t][k]);
  out.roundOff = round2(out.roundOff);
  return out;
};

// ============================================================
// FETCH - everything the split needs that the report does not already
// hold, with the report's own filters (financialSummary.js).
// ============================================================
export const fetchProductTypeInputs = async ({ saleMatch, branchObjectId, start, end }) => {
  const tradeInMatch = { ...effectiveSaleAdjustmentMatch(), tradeInAt: { $gte: start, $lte: end } };
  if (branchObjectId) tradeInMatch.branchId = branchObjectId;
  const serialFilter = { isDeleted: false, status: "AVAILABLE" };
  if (branchObjectId) serialFilter.currentBranchId = branchObjectId;
  const batchFilter = { status: "ACTIVE" };
  if (branchObjectId) batchFilter.branchId = branchObjectId;
  const purchaseMatch = { isDeleted: false, status: "COMPLETED", source: { $ne: "CUSTOMER_EXCHANGE" }, purchaseDate: { $gte: start, $lte: end } };
  if (branchObjectId) purchaseMatch.$or = [{ branchId: branchObjectId }, { "items.branchId": branchObjectId }];

  const [lines, creditSales, postSaleTradeIns, serials, batches, purchases] = await Promise.all([
    fetchSaleLineTotalsByType(saleMatch),
    Sale.find(saleMatch).select("tradeInEnabled tradeInItems.isSerialized tradeInItems.quantity tradeInItems.purchasePrice tradeInItems.exchangeKind").lean(),
    SaleTradeIn.find(tradeInMatch).select("items.isSerialized items.quantity items.purchasePrice totalValue").lean(),
    ProductSerial.find(serialFilter).select("status purchasePrice currentCostBasis sellingPrice").lean(),
    BatchStock.find(batchFilter).select("status availableQuantity purchasePrice sellingPrice").lean(),
    Purchase.find(purchaseMatch).select("poType branchId totalAmount items.branchId items.totalPrice items.quantity items.purchaseGstAmount items.productId items.serialNumbers.serialNumber items.batches.quantity").lean(),
  ]);

  // Items with neither serials nor batches: their Product decides.
  const unknownIds = [...new Set(purchases.flatMap((p) => (p.items || [])
    .filter((it) => !(it.serialNumbers || []).length && !(it.batches || []).length && it.productId)
    .map((it) => String(it.productId))))];
  const serializedProductIds = new Set();
  if (unknownIds.length) {
    const products = await Product.find({ _id: { $in: unknownIds } }).select("isSerialized").lean();
    for (const p of products) if (p.isSerialized) serializedProductIds.add(String(p._id));
  }

  return {
    lines,
    credit: summarizeCreditByType(creditSales, postSaleTradeIns),
    stock: valueAvailableStockByType(serials, batches),
    purchases: summarizePurchasesByType(purchases, branchObjectId, serializedProductIds),
  };
};

// ============================================================
// BUILD - one type's P&L from its own inputs (pure).
// ============================================================
const summarizeReturns = (rows) => ({
  // Returns (documents), as the Returns section counts them.
  count: new Set(rows.map((r) => String(r._id))).size,
  units: rows.reduce((n, r) => n + num(r.units), 0),
  value: sumBy(rows, (r) => r.returnValue),
  // What the returns reverse from sales: value - deduction (older returns:
  // the refund itself) - plReturnAdjustments.js RETURN SETTLEMENT.
  refundable: round2(-sumBy(rows, (r) => r.returnSalesAdjustment)),
  refunded: sumBy(rows, (r) => r.refunds),
  offset: sumBy(rows, (r) => r.saleBalanceOffset),
  payable: sumBy(rows, (r) => r.refundPayable),
  stockCost: round2(-sumBy(rows, (r) => r.returnCostAdjustment)),
  profitReversal: sumBy(rows, (r) => r.originalProfitReversal),
  deduction: sumBy(rows, (r) => r.returnDeduction),
  impact: sumBy(rows, (r) => num(r.salesAdjustment) - num(r.costAdjustment) - num(r.gstAdjustment)),
});

export const buildTypePL = (type, { lines, rows = [], vendorLoss = 0, credit, stock, purchases }) => {
  const l = lines || emptyLineTotals();
  const components = {
    grossSales: l.grossSales,
    baseSales: l.reference - l.discount,
    gstCollected: l.gstCollected,
    inputGstCredit: l.inputGstCredit,
    baseProfit: l.baseProfit,
    salesCount: l.salesCount,
  };
  const returnRows = rows.filter((r) => r.type === "RETURN");
  const swapRows = rows.filter((r) => r.type === "EXCHANGE");
  const stockLoss = round2(vendorLoss);

  const salesOnly = composeProfit(components, null);
  const beforeReturns = composeProfit(components, { ...sumAdjustmentRows(swapRows), stockLoss });
  const total = composeProfit(components, { ...sumAdjustmentRows(rows), stockLoss });

  const grossProfit = round2(l.baseProfit);
  const gstOnMargin = type === SERIALIZED ? round2(l.gstCollected) : 0;
  // Stored line amounts that do not follow finalAmount = net sale (+ GST
  // on non-serialized): 0 for every line createSale/updateSale writes;
  // kept so the bridge below stays exact on any older record.
  const lineAmountGap = round2(l.grossSales - (l.reference - l.discount) - (type === NON_SERIALIZED ? l.gstCollected : 0));
  const returns = summarizeReturns(returnRows);
  const swapImpact = sumBy(swapRows, (r) => num(r.salesAdjustment) - num(r.costAdjustment) - num(r.gstAdjustment));

  const bridgeBefore = round2(grossProfit - gstOnMargin + lineAmountGap + swapImpact - stockLoss);
  const bridgeFinal = round2(bridgeBefore + returns.impact);

  return {
    type,
    salesCount: l.salesCount,
    lines: l.lines,
    units: l.units,
    totalSales: round2(l.reference),
    discount: round2(l.discount),
    netSaleAmount: round2(l.reference - l.discount),
    outputGstOnSales: round2(l.gstCollected),
    saleAmount: round2(l.grossSales),
    cogs: round2(l.reference - l.discount - l.baseProfit),
    itcOnSales: round2(l.inputGstCredit),
    purchaseCostInclGst: salesOnly.productCost,
    grossProfit,
    gstOnMargin,
    gstLines: l.gstLines,
    lineAmountGap,
    profitFromSales: salesOnly.finalProfit,
    swap: { count: swapRows.length, impact: swapImpact, unverified: swapRows.filter((r) => r.unverified).length },
    vendorReturnLoss: stockLoss,
    profitBeforeReturns: beforeReturns.finalProfit,
    returns,
    gst: { output: total.gstCollected, itc: total.inputGstCredit, position: total.gstTax },
    finalProfit: total.finalProfit,
    // The formula shown on screen must land on the waterfall's own figure.
    bridgeOk: Math.abs(bridgeBefore - beforeReturns.finalProfit) < 0.005 && Math.abs(bridgeFinal - total.finalProfit) < 0.005,
    tradeIns: credit?.tradeIns || { count: 0, units: 0, credit: 0 },
    replacements: credit?.replacements || { count: 0, units: 0, credit: 0 },
    expected: stock || { units: 0, costValue: 0, sellingValue: 0, expectedProfit: 0 },
    purchases: purchases || { units: 0, value: 0, gst: 0, amount: 0 },
  };
};

// Overall = Serialized + Non-Serialized, figure by figure.
const addNumbers = (a, b) => {
  if (typeof a === "number" || typeof b === "number") return round2(num(a) + num(b));
  if (typeof a === "boolean" || typeof b === "boolean") return a === true && b === true;
  if (a && b && typeof a === "object") {
    const out = {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out[k] = addNumbers(a[k], b[k]);
    return out;
  }
  return a ?? b;
};

// The rows of the Overall table and, for each, the report's own figure
// it must equal (computed elsewhere, independently of this split).
const TABLE = [
  { key: "units", label: "Units sold", format: "number", pick: (p) => p.units, ref: (r) => r.saleDevices },
  { key: "totalSales", label: "Total Sales (before discount)", pick: (p) => p.totalSales, ref: (r) => r.referenceValue },
  { key: "discount", label: "Discount", pick: (p) => p.discount, ref: (r) => r.discount },
  { key: "netSaleAmount", label: "Net Sale Amount (after discount, before GST)", pick: (p) => p.netSaleAmount, ref: (r) => r.actualValue },
  { key: "outputGstOnSales", label: "Sale GST / Output GST on sales", pick: (p) => p.outputGstOnSales, ref: (r) => r.salesGstCollected },
  { key: "saleAmount", label: "Sale Amount (charged, incl. GST)", pick: (p) => p.saleAmount, ref: (r) => r.saleAmount },
  { key: "cogs", label: "Purchase Cost / COGS (before GST)", pick: (p) => p.cogs, ref: (r) => round2(r.salesProductCost - r.salesInputGstCredit) },
  { key: "itcOnSales", label: "Input GST / ITC on goods sold", pick: (p) => p.itcOnSales, ref: (r) => r.salesInputGstCredit },
  { key: "grossProfit", label: "Gross Profit", pick: (p) => p.grossProfit, ref: (r) => round2(r.actualValue - (r.salesProductCost - r.salesInputGstCredit)) },
  { key: "gstOnMargin", label: "GST on margin (serialized)", pick: (p) => p.gstOnMargin, ref: (r) => r.serializedOutputGst },
  { key: "swapImpact", label: "Same-bill replacement impact", pick: (p) => p.swap.impact, ref: (r) => r.swapImpact },
  { key: "vendorReturnLoss", label: "Vendor Return Loss", pick: (p) => p.vendorReturnLoss, ref: (r) => r.vendorReturnLoss },
  { key: "profitBeforeReturns", label: "Profit before returns (Final Profit card)", pick: (p) => p.profitBeforeReturns, ref: (r) => r.profitBeforeReturns },
  { key: "returnValue", label: "Sale Return Value", pick: (p) => p.returns.value, ref: (r) => r.returnValue },
  { key: "refundable", label: "Refund Amount (refundable)", pick: (p) => p.returns.refundable, ref: (r) => r.refundable },
  { key: "refunded", label: "Refund paid so far", pick: (p) => p.returns.refunded, ref: (r) => r.refunded },
  { key: "returnedStockCost", label: "Returned Stock Cost", pick: (p) => p.returns.stockCost, ref: (r) => r.returnedStockCost },
  { key: "profitReversal", label: "Profit Reversal", pick: (p) => p.returns.profitReversal, ref: (r) => r.profitReversal },
  { key: "returnDeduction", label: "Return Deduction", pick: (p) => p.returns.deduction, ref: (r) => r.returnDeduction },
  { key: "returnImpact", label: "Total Return Impact", pick: (p) => p.returns.impact, ref: (r) => r.returnImpact },
  { key: "gstPosition", label: "GST position (after returns)", pick: (p) => p.gst.position, ref: (r) => r.gstPosition },
  { key: "finalProfit", label: "Final Profit (after returns)", pick: (p) => p.finalProfit, ref: (r) => r.finalProfit },
  { key: "tradeInCredit", label: "Trade-in credit", pick: (p) => p.tradeIns.credit, ref: (r) => r.tradeInCredit },
  { key: "replacementCredit", label: "Replacement credit", pick: (p) => p.replacements.credit, ref: (r) => r.replacementCredit },
  { key: "expectedProfit", label: "Expected Profit (available stock, today)", pick: (p) => p.expected.expectedProfit, ref: (r) => r.expectedProfit },
  { key: "stockPurchased", label: "Stock Purchased (incl. GST)", pick: (p) => p.purchases.amount, ref: (r) => r.stockPurchased, extra: (all) => all.roundOff },
];

// Builds both types, Overall, the Overall table and the checks.
// `references` are the report's own independently computed figures.
export const buildProductTypePL = ({ inputs, adjustmentRows = [], vendorLossRows = [], references = {} }) => {
  const byType = {};
  for (const t of PRODUCT_TYPES) {
    const vendorLoss = (vendorLossRows || []).reduce(
      (s, r) => s + num(t === SERIALIZED ? r.stockLossSerialized : r.stockLossNonSerialized), 0);
    byType[t] = buildTypePL(t, {
      lines: inputs.lines?.[t],
      rows: (adjustmentRows || []).filter((r) => adjustmentRowType(r) === t),
      vendorLoss,
      credit: inputs.credit?.[t],
      stock: inputs.stock?.[t],
      purchases: inputs.purchases?.[t],
    });
  }
  const s = byType[SERIALIZED];
  const n = byType[NON_SERIALIZED];
  const overall = { ...addNumbers(s, n), type: "overall" };
  const roundOff = round2(inputs.purchases?.roundOff || 0);
  overall.purchases = { ...overall.purchases, roundOff, amount: round2(overall.purchases.amount + roundOff) };

  const table = TABLE.map((row) => {
    const serialized = round2(row.pick(s));
    const nonSerialized = round2(row.pick(n));
    const extra = row.extra ? round2(row.extra({ roundOff })) : 0;
    const total = round2(serialized + nonSerialized + extra);
    const refRaw = row.ref(references);
    // A missing reference (or one that is not a number) is "no check", never a false mismatch.
    const reference = refRaw === undefined || refRaw === null || !Number.isFinite(Number(refRaw)) ? null : round2(refRaw);
    const difference = reference === null ? null : round2(total - reference);
    return {
      key: row.key,
      label: row.label,
      format: row.format || "currency",
      serialized,
      nonSerialized,
      ...(row.extra ? { notSplit: extra } : {}),
      overall: total,
      reference,
      difference,
      ok: difference === null ? null : Math.abs(difference) < 0.005,
    };
  });
  const failed = table.filter((r) => r.ok === false).map((r) => ({ key: r.key, label: r.label, difference: r.difference }));

  return {
    serialized: s,
    nonSerialized: n,
    overall,
    table,
    checks: {
      allMatch: failed.length === 0 && s.bridgeOk && n.bridgeOk,
      failed,
      bridges: { serialized: s.bridgeOk, nonSerialized: n.bridgeOk },
      // Serialized GST must stay 0 under the current business rules.
      serializedGstZero: Math.abs(s.gstOnMargin) < 0.005 && Math.abs(s.gst.output) < 0.005 && Math.abs(s.gst.itc) < 0.005 && s.gstLines === 0,
    },
  };
};
