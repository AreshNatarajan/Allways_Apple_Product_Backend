// controllers/reports/getProfitLoss.controller.js
import mongoose from "mongoose";
import Sale from "../../models/Sale.modal.js";
import SaleReturn from "../../models/SaleReturn.modal.js";
import SaleExchange from "../../models/SaleExchange.modal.js";
import SaleTradeIn from "../../models/SaleTradeIn.modal.js";
import { fetchExchangeItcBySale, EXCHANGE_BATCH_FLAG_STAGES } from "../../services/sale/tradeInItc.js";
import Product from "../../models/Product.modal.js";
import PurchaseReturn from "../../models/PurchaseReturn.modal.js";
import Branch from "../../models/Branch.modal.js";
import SaleShowroomExchange from "../../models/SaleShowroomExchange.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import Purchase from "../../models/Purchase.modal.js";
import Customer from "../../models/Customer.modal.js";
import User from "../../models/User.js";
import {
  getReturnExchangeAdjustmentRows,
  sumAdjustmentRows,
  bucketAdjustmentRowsByDay,
} from "../../services/reports/plReturnAdjustments.js";
import {
  movementsFromSalePayments,
  movementsFromReturn,
  movementsFromExchange,
  movementsFromTradeIn,
  movementsFromSaleExchangeRefund,
  sortMovements,
  serialCoverImage,
  serialConditionNote,
} from "../../services/reports/saleMovements.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import { istDayKey, istWeekKey, istMonthKey, parseIstDate, startOfIstMonth, endOfIstDay } from "../../services/reports/istDate.js";
import { saleComponentsGroup, addSaleComponents, emptyComponents, composeProfit, adjustmentImpact, lineFinalProfit, SALE_COMPONENT_FIELDS } from "../../services/reports/profitCalculation.js";
import { fetchPurchaseSummary, fetchSaleActivity, fetchAvailableStockValuation, saleCreditKinds, serializedSaleType } from "../../services/reports/financialSummary.js";
import { getVendorReturnLossRows, sumVendorReturnLoss } from "../../services/reports/plVendorReturnLoss.js";
import { fetchProductTypeInputs, buildProductTypePL } from "../../services/reports/plProductTypeSplit.js";

/**
 * 📊 PROFIT & LOSS REPORT (owner-friendly 5-step waterfall)
 *
 * Sales -> Product Cost -> Profit Before Tax -> GST/Tax -> Final Profit.
 * Every figure comes straight from fields already frozen on Sale /
 * Sale.items[] at the moment of each sale (see Sale.modal.js) - this
 * controller never re-derives profit from sellingPrice-purchasePrice,
 * so a change here can never retroactively alter a historical sale's
 * own numbers, and it can never diverge from what createSale.controller.js
 * actually computed.
 *
 * GST/Tax is a real, period-level net figure: output GST collected from
 * customers (Sale.totalGstAmount) minus input GST credit already paid
 * upstream at purchase time (Sale.totalPurchaseGstAmount, non-serialized
 * only - serialized/second-hand sales never carry an input credit under
 * the margin scheme). Input GST credit is pooled per period, not traced
 * per sale-item, matching how real ITC accounting works - so it's
 * computed once at the aggregate level here, never per-line.
 *
 * Sales and Product Cost are deliberately GST-INCLUSIVE (actual cash in/
 * cash out), so Profit Before Tax minus GST/Tax always reconciles to the
 * same real profit already frozen on every sale (Sale.totalProfit) - see
 * getWaterfallTotals's own comment for the full worked-out reasoning.
 *
 * Only COMPLETED sales are included - DRAFT isn't a real transaction
 * yet, and CANCELLED never happened from a P&L standpoint.
 *
 * 🔍 Query params: startDate, endDate (default: current month),
 * branchId (SUPER_ADMIN only).
 * 👤 Role: any authenticated role can call this. SUPER_ADMIN sees all
 * branches or one via branchId; BRANCH_ADMIN and STAFF are always
 * forced to their own branch.
 */

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const changePercent = (current, previous) => {
  if (!previous) return current > 0 ? 100 : 0;
  return round2(((current - previous) / Math.abs(previous)) * 100);
};

// IST (Asia/Kolkata) calendar keys - services/reports/istDate.js, the same
// boundaries the Dashboard and Business Analytics use.
const dayKey = istDayKey;
// Exported so the Profit Trend drill-down (getProfitTrendDetail.controller.js)
// buckets a clicked week with this exact function, never a re-implementation.
export const weekKey = istWeekKey;
const monthKey = istMonthKey;

// Waterfall totals for one date range - the single source both the
// "current period" and "previous period" figures are computed from, so
// the two can never be accidentally computed differently.
//
// "Sales" and "Product Cost" are deliberately GST-INCLUSIVE (the actual
// cash that changed hands): Sales = Sale.totalAmount (what the customer
// paid - for a non-serialized item that's base+output GST; for a
// serialized/margin-scheme item GST is never added on top, so it's just
// the base price, matching how finalAmount is built per type in
// createSale.controller.js). Product Cost mirrors this on the purchase
// side: base cost plus whatever input GST was actually paid to the
// vendor at purchase time (Sale.totalPurchaseGstAmount - always 0 for
// serialized units, since second-hand purchases never carry input GST).
// GST/Tax is the separate, real remittance owed to the government this
// period (output collected minus input credit). Subtracting it from
// this GST-inclusive "Profit Before Tax" is what makes Final Profit land
// exactly on the same number as summing every item's own true profit
// (Sale.totalProfit) - GST is a pass-through by construction, so this
// isn't a coincidence, it's the whole point of doing the math this way
// instead of just re-displaying totalProfit directly: the waterfall
// shows the OWNER where the government's cut actually comes out of,
// while still reconciling to the one true profit figure.
// `adjustments` folds in the real economic effect of any Return/Exchange
// in this same period (see getReturnExchangeAdjustments.js) into the
// four RAW base figures (sales/baseCost/gstCollected/inputGstCredit) -
// never into profitBeforeTax/gstTax/finalProfit directly. Those three
// stay fully DERIVED from the (now-adjusted) base figures via this
// function's own existing formula below, so the "GST is a pass-through
// by construction" reconciliation this file's top comment describes
// keeps holding exactly, adjusted or not - it's the same math, just
// fed slightly different inputs.
const getWaterfallTotals = async (match, adjustments = null) => {
  // The waterfall math lives in services/reports/profitCalculation.js -
  // the one definition the Dashboard and Analytics now use too.
  // totalDiscount rides along for the Discounts card only - it is never
  // part of the waterfall (Sales is already after discount).
  const [[agg], exchangeItcBySale] = await Promise.all([
    Sale.aggregate([{ $match: match }, { $group: { _id: null, ...saleComponentsGroup, totalDiscount: { $sum: "$totalDiscount" }, totalSpecialDiscount: { $sum: { $ifNull: ["$totalSpecialDiscount", 0] } } } }]),
    fetchExchangeItcBySale(match),
  ]);
  // Input GST stored on lines sold from customer-exchange stock was never
  // paid (services/sale/tradeInItc.js) - not counted as input credit.
  const exchangeItc = [...exchangeItcBySale.values()].reduce((t, v) => t + v, 0);
  const components = agg ? { ...agg, inputGstCredit: (agg.inputGstCredit || 0) - exchangeItc } : emptyComponents();
  const totals = composeProfit(components, adjustments);
  return {
    ...totals,
    discount: round2(agg?.totalDiscount || 0),
    // Customer special pricing part of `discount` (informational); the rest
    // is additional discount. specialDiscount + additionalDiscount === discount.
    specialDiscount: round2(agg?.totalSpecialDiscount || 0),
    additionalDiscount: round2((agg?.totalDiscount || 0) - (agg?.totalSpecialDiscount || 0)),
    // Margins are of Original Sales (never negative) - not of net sales,
    // which a returns-only period would push to zero or below.
    profitBeforeTaxMarginPercent: totals.originalSales > 0 ? round2((totals.profitBeforeTax / totals.originalSales) * 100) : 0,
    finalProfitMarginPercent: totals.originalSales > 0 ? round2((totals.finalProfit / totals.originalSales) * 100) : 0,
  };
};

// ============================================================
// ACTIVITY COUNTS - how many purchases/returns happened in a period,
// alongside the sales count already produced by getWaterfallTotals.
// Purchases follow the Dashboard's own period purchase count exactly
// (COMPLETED, trade-in receipts excluded, branch matched on the purchase
// or any of its items - see getDashboard.controller.js). Returns are
// counted when they HAPPENED (every non-deleted return whatever its EOD
// audit status - see effectiveSaleAdjustmentMatch - by createdAt -
// neither return model has a business date) - an activity count, unlike
// the profit adjustments, which follow the original sale's date.
// Purchase value is Σ Purchase.totalAmount over that same purchase set -
// the Dashboard's own period "Total Purchases" amount (getPeriodSections).
// Exchanges are counted the same way as returns, by when they happened
// (exchangedAt), every non-deleted one whatever its audit status.
// Purchase returns keep their own, unchanged filter (purchase-side
// review is out of scope here).
// ============================================================
// Business Overview + Returns & Adjustments figures for one period.
//   Purchases     - completed vendor purchases (trade-in pseudo-purchases
//                   excluded), attributed to a selected branch item by
//                   item (services/reports/financialSummary.js).
//   Sale devices  - units on the waterfall's own sale set (`saleMatch`).
//   Returns       - from the SAME event-dated adjustment rows the profit
//                   figures use, so the count and money always agree
//                   with Final Profit.
//   Exchange (Trade-in) / Showroom Replacement - credit activity (no
//                   profit impact).
const getActivityCounts = async (branchObjectId, start, end, saleMatch, adjustmentRows) => {
  // Unchanged purchase-return filter (previously shared with sale returns).
  const purchaseReturnMatch = { isDeleted: false, processStatus: { $ne: "REJECTED" }, createdAt: { $gte: start, $lte: end } };
  if (branchObjectId) purchaseReturnMatch.branchId = branchObjectId;
  // Post-sale SaleExchange records are deliberately not part of this
  // summary (business decision) - Exchange means Type 1 trade-in only.
  const [purchaseSummary, purchaseReturns, saleActivity] = await Promise.all([
    fetchPurchaseSummary(branchObjectId, start, end),
    PurchaseReturn.countDocuments(purchaseReturnMatch),
    fetchSaleActivity(saleMatch, branchObjectId, start, end),
  ]);
  const returns = summarizeImpact(adjustmentRows.filter((r) => r.type === "RETURN"));
  // Post-sale exchanges recorded in the period (same event-dated rows).
  const exchanges = summarizeImpact(adjustmentRows.filter((r) => r.type === "EXCHANGE"));

  return {
    purchases: purchaseSummary.count,
    purchaseAmount: purchaseSummary.amount,
    purchaseDevices: purchaseSummary.devices,
    saleDevices: saleActivity.saleDevices,
    discountAnalysis: saleActivity.discountAnalysis,
    saleReturns: returns.count,
    saleExchanges: exchanges.count,
    purchaseReturns,
    returns,
    exchanges,
    tradeIns: saleActivity.tradeIns,
    replacements: saleActivity.replacements,
  };
};

// Sale Details cards, per tab - plain sums of the per-unit / per-batch rows
// above (stored sale-line values of the same sales as the Summary):
//   saleAmount      Σ line finalAmount - what customers were charged, after
//                   discount (new stock: GST added on top, as in Sale
//                   Amount). Serialized + Non-Serialized = Summary Sale Amount.
//   purchaseAmount  Σ line purchasePrice x qty - the cost frozen on each line
//                   at sale (a Replacement unit resold carries its Current
//                   Value); input GST paid on purchases is not included.
//   discount        Σ line discount (reference price - actual price).
//   profit          Σ line Final profit (lineFinalProfit: used units after
//                   margin GST, new stock's GST passes through) - Serialized
//                   + Non-Serialized = the Summary's profit from sales.
//   profitPercent   profit / saleAmount x 100 (the Summary's margin rule).
// Trade-in / Replacement credit is never on a sale line, so never here.
const buildSaleDetailsTotals = (serializedRows, nonSerializedRows) => {
  const sum = (rows, fn) => round2(rows.reduce((t, r) => t + (Number(fn(r)) || 0), 0));
  const totals = {
    serialized: {
      saleAmount: sum(serializedRows, (r) => r.actualPrice),
      purchaseAmount: sum(serializedRows, (r) => r.purchasePrice),
      discount: sum(serializedRows, (r) => r.discount),
      profit: sum(serializedRows, (r) => r.finalProfit),
      units: serializedRows.length,
      // Units in this list that the customer later returned (display
      // only - they stay in the totals above because they were sold in
      // this period; the return is reported in Returns & Adjustments).
      returned: (() => {
        const list = serializedRows.filter((r) => r.returnInfo);
        return {
          units: list.length,
          saleAmount: sum(list, (r) => r.actualPrice),
          profit: sum(list, (r) => r.finalProfit),
          refundable: sum(list, (r) => r.returnInfo.refundableAmount),
          deduction: sum(list, (r) => r.returnInfo.returnDeduction),
        };
      })(),
    },
    nonSerialized: {
      saleAmount: sum(nonSerializedRows, (r) => r.saleAmount),
      purchaseAmount: sum(nonSerializedRows, (r) => r.cogs),
      discount: sum(nonSerializedRows, (r) => r.discount),
      // New stock: line profit is already its Final profit (lineFinalProfit).
      profit: sum(nonSerializedRows, (r) => r.profit),
      units: nonSerializedRows.reduce((t, r) => t + (Number(r.quantitySold) || 0), 0),
    },
  };
  for (const t of Object.values(totals)) t.profitPercent = t.saleAmount > 0 ? round2((t.profit / t.saleAmount) * 100) : 0;
  return totals;
};

const withComparison = (current, previous) => {
  const result = {};
  // Original Sales, Returns, Refunds and Profit Adjustment are separate
  // figures (never netted into one "sales" value - see profitCalculation.js).
  for (const key of ["originalSales", "returnValue", "refunds", "exchangeCollected", "productCost", "profitBeforeTax", "gstTax", "salesProfit", "profitAdjustment", "finalProfit", "returnsNetBeforeTax", "returnedStockCost", "exchangeSalesAdjustment", "stockLoss"]) {
    result[key] = {
      value: current[key],
      previousValue: previous[key],
      changePercent: changePercent(current[key], previous[key]),
    };
  }
  result.profitBeforeTaxMarginPercent = current.profitBeforeTaxMarginPercent;
  result.finalProfitMarginPercent = current.finalProfitMarginPercent;
  result.previousProfitBeforeTaxMarginPercent = previous.profitBeforeTaxMarginPercent;
  result.previousFinalProfitMarginPercent = previous.finalProfitMarginPercent;
  return result;
};

// All three granularities computed from one query, so the frontend's
// daily/weekly/monthly toggle is instant (client-side) instead of
// re-fetching per click. Bucketed straight off document-level totals
// (no item-level unwind) - same gross-Sales/gross-Cost math as
// getWaterfallTotals (see its comment for why), just grouped by
// day/week/month instead of the whole period.
const getTrend = async (match, adjustmentsDaily = []) => {
  const [sales, exchangeItcBySale] = await Promise.all([
    Sale.find(match).select(`saleDate ${SALE_COMPONENT_FIELDS}`).lean(),
    fetchExchangeItcBySale(match),
  ]);

  const ADJ_KEYS = ["salesAdjustment", "costAdjustment", "gstAdjustment", "purchaseGstAdjustment", "returnValue", "refunds", "exchangeCollected", "count", "returnSalesAdjustment", "returnCostAdjustment", "stockLoss"];
  const buildBuckets = (keyFn) => {
    const buckets = new Map();
    const bucket = (key) => {
      if (!buckets.has(key)) buckets.set(key, { period: key, components: emptyComponents(), adj: Object.fromEntries(ADJ_KEYS.map((k) => [k, 0])) });
      return buckets.get(key);
    };
    for (const s of sales) {
      const c = bucket(keyFn(s.saleDate)).components;
      addSaleComponents(c, s);
      // Never-paid input GST on customer-exchange stock (see getWaterfallTotals).
      c.inputGstCredit -= exchangeItcBySale.get(String(s._id)) || 0;
    }
    // Return/Exchange adjustments come pre-bucketed by the IST day of the
    // EVENT (see getReturnExchangeAdjustments.js) - re-keyed to this
    // granularity with the same IST key functions as the sales.
    for (const a of adjustmentsDaily) {
      const b = bucket(keyFn(a.date));
      for (const k of ADJ_KEYS) b.adj[k] += a[k] || 0;
    }
    return [...buckets.values()]
      .sort((a, b) => a.period.localeCompare(b.period))
      .map((b) => {
        const t = composeProfit(b.components, b.adj);
        return {
          period: b.period,
          originalSales: t.originalSales,
          returnValue: t.returnValue,
          refunds: t.refunds,
          productCost: t.productCost,
          profitBeforeTax: t.profitBeforeTax,
          gstTax: t.gstTax,
          salesProfit: t.salesProfit,
          profitAdjustment: t.profitAdjustment,
          stockLoss: t.stockLoss,
          finalProfit: t.finalProfit,
        };
      });
  };

  return {
    daily: buildBuckets(dayKey),
    weekly: buildBuckets(weekKey),
    monthly: buildBuckets(monthKey),
  };
};

// Serialized: one row per PHYSICAL UNIT sold (never grouped/collapsed
// by product) - each unit has its own serial number, its own purchase
// cost, and can legitimately differ from every other unit of the same
// model. inputGstAmount is always 0 (no lookup needed) - a second-hand
// unit sold under the margin scheme never carries an input GST/ITC
// value; createSale.controller.js's serialized branch stamps this
// explicitly at sale time.
// Calendar days between two instants by their IST dates (not elapsed
// hours): 31 Oct 23:00 IST -> 1 Nov 01:00 IST = 1 day. Never negative;
// null when either date is missing.
const istDayNumber = (d) => {
  const [y, m, day] = istDayKey(d).split("-").map(Number);
  return Date.UTC(y, m - 1, day) / 86400000;
};
export const istCalendarDaysBetween = (from, to) => {
  if (!from || !to || Number.isNaN(new Date(from).getTime()) || Number.isNaN(new Date(to).getTime())) return null;
  return Math.max(0, istDayNumber(to) - istDayNumber(from));
};

// Exported (unchanged) so the Vendor-wise Profit Analysis report reuses
// the exact same per-unit rows - see getVendorDeviceProfit.controller.js.
export const getSerializedUnitPL = async (match) => {
  const rows = await Sale.aggregate([
    { $match: match },
    { $unwind: "$items" },
    { $match: { "items.isSerialized": true } },
    {
      $lookup: {
        from: "products",
        localField: "items.productId",
        foreignField: "_id",
        as: "product",
      },
    },
    {
      $project: {
        _id: 0,
        saleId: "$_id",
        saleNumber: 1,
        saleDate: 1,
        createdAt: 1,
        // This sale's own customer: Sale.customerSnapshot first, else the
        // Customer this sale points to (customerId) - see customerOf below.
        customerId: 1,
        customerName: "$customerSnapshot.name",
        customerMobile: "$customerSnapshot.mobile",
        customerEmail: "$customerSnapshot.email",
        customerAddress: "$customerSnapshot.address",
        tradeInEnabled: 1,
        tradeInItems: 1,
        totalAmount: 1,
        tradeInTotalValue: 1,
        netPayableAmount: 1,
        tradeInSettlementDirection: 1,
        tradeInRefundAmount: 1,
        tradeInRefundDetails: 1,
        paidAmount: 1,
        pendingAmount: 1,
        paymentStatus: 1,
        paymentDetails: 1,
        productSerialId: "$items.productSerialId",
        productId: "$items.productId",
        productName: "$items.productName",
        productCode: "$items.productCode",
        modelNumber: "$items.modelNumber",
        serialNumber: "$items.serialNumber",
        category: { $ifNull: [{ $arrayElemAt: ["$product.category", 0] }, "UNCATEGORIZED"] },
        purchasePrice: "$items.purchasePrice",
        sellingPrice: "$items.sellingPrice",
        discount: "$items.discount",
        specialDiscount: { $ifNull: ["$items.pricing.specialDiscount", 0] },
        finalAmount: "$items.finalAmount",
        profitAfterGst: "$items.profitAfterGst",
        gstApplicable: "$items.gstApplicable",
        gstPercent: "$items.gstPercent",
        gstAmount: "$items.gstAmount",
        profit: "$items.profit",
      },
    },
    { $sort: { profit: -1 } },
  ]);
  // Same-bill Replacement (SaleExchange - DEV/CLAUDE.md "Naming
  // glossary"): the unit now on the bill is the replacement's newItem, not
  // the sale.items line it replaced. Shown in that line's place when the
  // replacement happened by the period's end - its +/- is in the summary of
  // the period it happened in, so rows and summary agree. lineGstAmount
  // keeps the bill line's own GST for the GST summary, which follows the
  // waterfall (sale lines; replacement rows carry no GST there).
  for (const r of rows) r.lineGstAmount = r.gstAmount;
  const periodEnd = match?.saleDate?.$lte;
  const rowSaleIds = [...new Set(rows.map((r) => String(r.saleId)))];
  const sameBillReplacements = rowSaleIds.length
    ? await SaleExchange.find({ saleId: { $in: rowSaleIds }, isDeleted: { $ne: true }, ...(periodEnd ? { exchangedAt: { $lte: periodEnd } } : {}) })
      .sort({ exchangedAt: 1, _id: 1 }).select("saleId exchangedAt oldItem newItem").lean()
    : [];
  if (sameBillReplacements.length) {
    const newProductIds = [...new Set(sameBillReplacements.map((x) => x.newItem?.productId).filter(Boolean).map(String))];
    const newProducts = newProductIds.length ? await Product.find({ _id: { $in: newProductIds } }).select("category").lean() : [];
    const categoryById = new Map(newProducts.map((p) => [String(p._id), p.category || "UNCATEGORIZED"]));
    for (const x of sameBillReplacements) {
      const n = x.newItem;
      const row = rows.find((r) => String(r.saleId) === String(x.saleId) && String(r.productSerialId) === String(x.oldItem?.productSerialId));
      if (!row || !n?.productSerialId) continue;
      const taxable = n.finalAmount ?? round2((n.sellingPrice || 0) - (n.discount || 0));
      const profit = round2(taxable - (n.purchasePrice || 0));
      Object.assign(row, {
        productSerialId: n.productSerialId,
        productId: n.productId,
        productName: n.productName,
        productCode: n.productCode,
        modelNumber: n.modelNumber,
        serialNumber: n.serialNumber,
        category: categoryById.get(String(n.productId)) || row.category,
        purchasePrice: n.purchasePrice,
        sellingPrice: n.sellingPrice,
        discount: n.discount || 0,
        finalAmount: taxable,
        gstApplicable: !!n.gstApplicable,
        gstPercent: n.gstPercent || 0,
        gstAmount: n.gstAmount || 0,
        profit,
        profitAfterGst: round2(profit - (n.gstAmount || 0)),
        replacedOnBill: { serialNumber: x.oldItem?.serialNumber || "", productName: x.oldItem?.productName || "", replacedAt: x.exchangedAt },
      });
    }
  }

  // Units taken back in an earlier Showroom Replacement (Type 2) - a
  // Replacement record for the same serial, from a DIFFERENT sale, made
  // before this sale was recorded.
  const serialIds = [...new Set(rows.map((r) => r.productSerialId).filter(Boolean).map(String))];
  const takenBack = serialIds.length
    ? await SaleShowroomExchange.find({ productSerialId: { $in: serialIds }, isDeleted: false }).select("productSerialId newSaleId exchangedAt").lean()
    : [];
  const wasTakenBackBefore = (r) => {
    const soldAt = new Date(r.createdAt || r.saleDate).getTime();
    return takenBack.some((x) => String(x.productSerialId) === String(r.productSerialId)
      && String(x.newSaleId) !== String(r.saleId)
      && new Date(x.exchangedAt).getTime() <= soldAt);
  };

  // Sale Details lifecycle: the unit's own original Purchase date
  // (ProductSerial.purchaseId -> Purchase.purchaseDate). Unknown -> null.
  // Also the serials of the trade-in items received on these sales (their
  // photo + condition note); one query, same lookup.
  const tradeInItemsOf = (r) => (r.tradeInEnabled ? r.tradeInItems || [] : []);
  const tradeInSerialIds = rows.flatMap((r) => tradeInItemsOf(r).map((it) => it.productSerialId).filter(Boolean).map(String));
  const allSerialIds = [...new Set([...serialIds, ...tradeInSerialIds])];
  const serials = allSerialIds.length
    ? await ProductSerial.find({ _id: { $in: allSerialIds } }).select("purchaseId images description").lean()
    : [];
  const serialById = new Map(serials.map((x) => [String(x._id), x]));
  const tradeInProductIds = [...new Set(rows.flatMap((r) => tradeInItemsOf(r).map((it) => it.productId).filter(Boolean).map(String)))];
  const tradeInProducts = tradeInProductIds.length
    ? await Product.find({ _id: { $in: tradeInProductIds } }).select("category images").lean()
    : [];
  const productById = new Map(tradeInProducts.map((x) => [String(x._id), x]));

  // Money movements recorded against these sales: the sale's own payments
  // (IN) plus refunds / settlements paid out or collected later.
  const saleIdList = [...new Set(rows.map((r) => String(r.saleId)))];
  const [returnDocs, exchangeDocs, tradeInDocs] = saleIdList.length
    ? await Promise.all([
        SaleReturn.find({ saleId: { $in: saleIdList }, isDeleted: false })
          .select("saleId refundDetails items reason processStatus createdAt refundAmount returnValue returnDeduction refundableAmount refundPayable refundStatus daysSinceSale returnPeriodDays deductionChoice")
          .lean(),
        SaleExchange.find({ saleId: { $in: saleIdList }, isDeleted: false }).select("saleId settlementType settlementDetails").lean(),
        SaleTradeIn.find({ saleId: { $in: saleIdList }, isDeleted: false }).select("saleId settlementDetails").lean(),
      ])
    : [[], [], []];
  const laterMovementsBySale = new Map();
  const addLater = (saleId, list) => {
    if (!list.length) return;
    const key = String(saleId);
    laterMovementsBySale.set(key, [...(laterMovementsBySale.get(key) || []), ...list]);
  };
  returnDocs.forEach((d) => addLater(d.saleId, movementsFromReturn(d)));
  // Sale Details "Returned" mark: the return (if any, at any date) of
  // this exact unit on this exact sale. Display only - the unit stays
  // listed and counted here because it was sold in this period; the
  // return is accounted for in Returns & Adjustments on its own date.
  const returnBySaleSerial = new Map();
  for (const d of returnDocs) {
    const lines = (d.items || []).filter((it) => it.isSerialized && it.productSerialId);
    const docValue = lines.reduce((t, it) => t + (Number(it.lineRefundAmount) || 0), 0)
      || (d.items || []).reduce((t, it) => t + (Number(it.lineRefundAmount) || 0), 0);
    const settled = d.refundableAmount !== null && d.refundableAmount !== undefined;
    for (const it of lines) {
      const share = docValue > 0 ? (Number(it.lineRefundAmount) || 0) / docValue : 1 / lines.length;
      returnBySaleSerial.set(`${d.saleId}:${it.productSerialId}`, {
        returnId: d._id,
        returnDate: d.createdAt,
        reason: d.reason || "",
        auditStatus: d.processStatus || null,
        daysSinceSale: d.daysSinceSale ?? null,
        returnPeriodDays: d.returnPeriodDays ?? null,
        deductionChoice: d.deductionChoice || null,
        returnValue: round2(it.lineRefundAmount || 0),
        returnDeduction: round2((settled ? d.returnDeduction || 0 : 0) * share),
        refundableAmount: round2((settled ? d.refundableAmount : d.refundAmount || 0) * share),
        refundPaid: round2((d.refundAmount || 0) * share),
        refundPayable: round2((settled ? d.refundPayable || 0 : 0) * share),
        refundStatus: settled ? d.refundStatus || null : "REFUNDED",
        complimentaryReturned: Object.entries(it.complimentaryReturned || {}).filter(([, v]) => v === true).map(([k]) => k),
      });
    }
  }
  exchangeDocs.forEach((d) => addLater(d.saleId, movementsFromExchange(d)));
  tradeInDocs.forEach((d) => addLater(d.saleId, movementsFromTradeIn(d)));
  const purchaseIdBySerial = new Map(serials.map((x) => [String(x._id), x.purchaseId ? String(x.purchaseId) : null]));
  const purchaseIds = [...new Set([...purchaseIdBySerial.values()].filter(Boolean))];
  const purchases = purchaseIds.length
    ? await Purchase.find({ _id: { $in: purchaseIds } }).select("purchaseDate").lean()
    : [];
  const purchaseDateById = new Map(purchases.map((x) => [String(x._id), x.purchaseDate || null]));
  const purchaseDateOf = (r) => {
    const pid = r.productSerialId ? purchaseIdBySerial.get(String(r.productSerialId)) : null;
    return pid ? purchaseDateById.get(pid) || null : null;
  };

  // Customer per field: the sale's snapshot when set, otherwise the
  // Customer linked by this sale's own customerId - the same
  // snapshot-first rule as the invoice and the In/Out report
  // (customerSnapshot is only stamped on a Sale Edit reassignment).
  const customerIds = [...new Set(rows.map((r) => r.customerId).filter(Boolean).map(String))];
  const customers = customerIds.length
    ? await Customer.find({ _id: { $in: customerIds } }).select("name mobile email address").lean()
    : [];
  const customerById = new Map(customers.map((c) => [String(c._id), c]));
  const customerOf = (r) => {
    const linked = (r.customerId && customerById.get(String(r.customerId))) || {};
    return {
      name: (r.customerName || "").trim() || linked.name || "",
      phone: (r.customerMobile || "").trim() || linked.mobile || "",
      email: (r.customerEmail || "").trim() || linked.email || "",
      address: (r.customerAddress || "").trim() || linked.address || "",
    };
  };

  return rows.map((r) => {
    const purchaseDate = purchaseDateOf(r);
    const customer = customerOf(r);
    return {
    saleId: r.saleId,
    saleNumber: r.saleNumber,
    saleDate: r.saleDate,
    customerName: customer.name,
    customerPhone: customer.phone,
    customerEmail: customer.email,
    customerAddress: customer.address,
    // Stable row identity for the Sale Details accordion (sale + unit).
    productSerialId: r.productSerialId || null,
    // Same-bill Replacement shown in this line's place (see above).
    replacedOnBill: r.replacedOnBill || null,
    lineGstAmount: round2(r.lineGstAmount || 0),
    // Customer return of this unit (any date), or null - see above.
    returnInfo: r.productSerialId ? returnBySaleSerial.get(`${r.saleId}:${r.productSerialId}`) || null : null,
    purchaseDate,
    daysToSell: istCalendarDaysBetween(purchaseDate, r.saleDate),
    // Sale Details "Type": DIRECT / EXCHANGE / REPLACEMENT (financialSummary.js).
    saleType: serializedSaleType({ ...saleCreditKinds(r), resoldReplacementUnit: wasTakenBackBefore(r) }),
    // Sale Details: this unit's own photo ("" when it has none - the UI shows a
    // category icon) and every stored payment / refund against the sale.
    productImage: serialCoverImage(r.productSerialId ? serialById.get(String(r.productSerialId)) : null),
    payments: sortMovements([
      ...movementsFromSalePayments(r.paymentDetails),
      ...movementsFromSaleExchangeRefund(r.tradeInRefundDetails),
      ...(laterMovementsBySale.get(String(r.saleId)) || []),
    ]),
    salePendingAmount: round2(r.pendingAmount || 0),
    salePaymentStatus: r.paymentStatus || "",
    // Sale Details > Exchange: what the customer handed in on this sale
    // (one entry per trade-in item - any number, serialized and/or
    // non-serialized) and the sale-level money figures, all stored values
    // read as-is. Empty / null for a sale with no trade-in credit.
    tradeInItems: r.tradeInEnabled ? (r.tradeInItems || []).map((it) => ({
      productName: it.productName || "",
      isSerialized: !!it.isSerialized,
      serialNumber: it.serialNumber || "",
      quantity: it.isSerialized ? 1 : Math.max(0, Number(it.quantity) || 0),
      unitValue: round2(it.purchasePrice || 0),
      // Same value rule as financialSummary.js tradeInItemValue.
      value: round2(it.isSerialized ? (it.purchasePrice || 0) : (it.purchasePrice || 0) * (Number(it.quantity) || 0)),
      isReplacementUnit: it.exchangeKind === "SHOWROOM_UNIT",
      // Stored sell price entered for the received item (0 = not entered).
      saleCost: round2(it.sellingPrice || 0),
      category: productById.get(String(it.productId))?.category || "",
      imageUrl: it.productSerialId
        ? serialCoverImage(serialById.get(String(it.productSerialId)))
        : (productById.get(String(it.productId))?.images || [])[0] || "",
      condition: it.productSerialId ? serialConditionNote(serialById.get(String(it.productSerialId))) : "",
    })) : [],
    saleSummary: r.tradeInEnabled ? {
      totalAmount: round2(r.totalAmount || 0),
      tradeInTotalValue: round2(r.tradeInTotalValue || 0),
      netPayableAmount: r.netPayableAmount === null || r.netPayableAmount === undefined ? null : round2(r.netPayableAmount),
      // Sale Create Exchange settlement (null on older sales / Replacement).
      settlementDirection: r.tradeInSettlementDirection || null,
      refundAmount: round2(r.tradeInRefundAmount || 0),
      paidAmount: round2(r.paidAmount || 0),
      pendingAmount: round2(r.pendingAmount || 0),
      paymentStatus: r.paymentStatus || "",
    } : null,
    productId: r.productId,
    productName: r.productName || "Unknown Product",
    productCode: r.productCode || "",
    modelNumber: r.modelNumber || "",
    serialNumber: r.serialNumber || "",
    category: r.category,
    purchasePrice: round2(r.purchasePrice || 0),
    sellingPrice: round2(r.sellingPrice || 0),
    discount: round2(r.discount || 0),
    // Customer special pricing split of `discount` (special + additional === discount).
    specialDiscount: round2(Math.min(r.discount || 0, r.specialDiscount || 0)),
    additionalDiscount: round2((r.discount || 0) - Math.min(r.discount || 0, r.specialDiscount || 0)),
    gstApplicable: !!r.gstApplicable,
    gstPercent: r.gstPercent || 0,
    gstAmount: round2(r.gstAmount || 0),
    inputGstAmount: 0,
    netGstPayable: round2(r.gstAmount || 0),
    profit: round2(r.profit || 0),
    marginPercent: r.sellingPrice > 0 ? round2((r.profit / r.sellingPrice) * 100) : 0,
    // Sale Details (Serialized): the price this unit actually sold for -
    // the stored line finalAmount (reference price minus discount; a
    // serialized unit's margin GST is never added on top) - and its
    // discount as a share of the reference price, the same rule as the
    // Summary's Discount Analysis (discount / reference value x 100).
    actualPrice: round2(r.finalAmount ?? ((r.sellingPrice || 0) - (r.discount || 0))),
    discountPercent: r.sellingPrice > 0 ? round2(((r.discount || 0) / r.sellingPrice) * 100) : 0,
    // The unit's Final profit - the shared lineFinalProfit rule (used
    // units pay margin GST out of the margin), so GST is deducted once.
    finalProfit: lineFinalProfit({ isSerialized: true, profit: r.profit, profitAfterGst: r.profitAfterGst, gstAmount: r.gstAmount }),
    };
  });
};

// Non-serialized: real inventory is tracked per-batch (different
// batches of the same product can carry different purchase costs), so
// each batch gets its own P&L row rather than collapsing every batch of
// a product together. inputGstAmount sums items.purchaseGstAmount - the
// batch's own real, frozen purchase-time input rate (captured by
// createSale.controller.js at sale time) - never re-derived from
// items.gstPercent, which is the sale's OUTPUT rate and can legitimately
// differ from the input rate if the standard GST rate changed between
// that batch's purchase and its sale. Sales made before this field
// existed default to 0 here (same effective behavior as before, not a
// regression - see Sale.modal.js's migration note).
const getNonSerializedBatchPL = async (match) => {
  const rows = await Sale.aggregate([
    { $match: match },
    { $unwind: "$items" },
    { $match: { "items.isSerialized": false } },
    ...EXCHANGE_BATCH_FLAG_STAGES,
    {
      $group: {
        _id: { productId: "$items.productId", batchNumber: "$items.batchNumber" },
        productName: { $first: "$items.productName" },
        productCode: { $first: "$items.productCode" },
        quantitySold: { $sum: { $ifNull: ["$items.quantity", 0] } },
        revenue: { $sum: "$items.subtotal" },
        cost: { $sum: { $multiply: ["$items.purchasePrice", { $ifNull: ["$items.quantity", 0] }] } },
        discount: { $sum: "$items.discount" },
        finalAmount: { $sum: "$items.finalAmount" },
        gstAmount: { $sum: "$items.gstAmount" },
        // No ITC on customer-exchange stock (services/sale/tradeInItc.js).
        inputGstAmount: { $sum: { $cond: ["$items.fromCustomerExchange", 0, { $ifNull: ["$items.purchaseGstAmount", 0] }] } },
        profit: { $sum: "$items.profit" },
      },
    },
    { $sort: { profit: -1 } },
  ]);

  return rows.map((r) => ({
    productId: r._id.productId,
    productName: r.productName || "Unknown Product",
    productCode: r.productCode || "",
    batchNumber: r._id.batchNumber || "—",
    quantitySold: r.quantitySold,
    purchaseRate: r.quantitySold > 0 ? round2(r.cost / r.quantitySold) : 0,
    saleRate: r.quantitySold > 0 ? round2(r.revenue / r.quantitySold) : 0,
    revenue: round2(r.revenue),
    cogs: round2(r.cost),
    discount: round2(r.discount),
    // What customers were charged for these lines (stored finalAmount:
    // after discount, plus the GST added on new stock) - Sale Details.
    saleAmount: round2(r.finalAmount),
    gstAmount: round2(r.gstAmount),
    inputGstAmount: round2(r.inputGstAmount),
    netGstPayable: round2(r.gstAmount - r.inputGstAmount),
    profit: round2(r.profit),
    marginPercent: r.revenue > 0 ? round2((r.profit / r.revenue) * 100) : 0,
  }));
};

// Simple owner-facing GST summary: Used Product Tax (serialized output,
// margin-scheme) / New Product GST (non-serialized output) / Purchase
// Tax Credit (input, non-serialized only) / Total (net payable).
// usedProductTax/newProductGst are summed straight from the already-
// fetched serializedUnitPL/nonSerializedBatchPL rows - no extra query.
// outputGst/inputGstCredit are passed in from the same document-level
// sums getWaterfallTotals already computed, so this always reconciles
// exactly with the waterfall's own GST/Tax step. Only the rate breakdown
// (for the "view details" modal) needs its own query.
const getGstPayableSummary = async (match, { outputGst, inputGstCredit, serializedRows, nonSerializedRows }) => {
  const usedProductTax = round2(serializedRows.reduce((sum, r) => sum + (r.lineGstAmount ?? r.gstAmount ?? 0), 0));
  const newProductGst = round2(nonSerializedRows.reduce((sum, r) => sum + (r.gstAmount || 0), 0));

  const rateBreakdownRows = await Sale.aggregate([
    { $match: match },
    { $unwind: "$items" },
    { $match: { "items.gstAmount": { $gt: 0 } } },
    { $group: { _id: "$items.gstPercent", amount: { $sum: "$items.gstAmount" } } },
    { $sort: { _id: 1 } },
  ]);

  return {
    usedProductTax,
    newProductGst,
    outputGst: round2(outputGst),
    purchaseTaxCredit: round2(inputGstCredit),
    netPayable: round2(outputGst - inputGstCredit),
    rateBreakdown: rateBreakdownRows.map((r) => ({ rate: r._id || 0, amount: round2(r.amount) })),
  };
};

// Serialized-vs-non-serialized comparison - built entirely from the
// already-fetched per-unit/per-batch rows (JS reduce), no extra query.
const buildTypeComparison = (serializedRows, nonSerializedRows) => {
  const serializedTotals = serializedRows.reduce(
    (acc, r) => {
      acc.unitsSold += 1;
      acc.revenue += r.sellingPrice - r.discount;
      acc.cost += r.purchasePrice;
      acc.profit += r.profit;
      return acc;
    },
    { unitsSold: 0, revenue: 0, cost: 0, profit: 0 }
  );

  const nonSerializedTotals = nonSerializedRows.reduce(
    (acc, r) => {
      acc.unitsSold += r.quantitySold || 0;
      acc.revenue += r.revenue;
      acc.cost += r.cogs;
      acc.profit += r.profit;
      return acc;
    },
    { unitsSold: 0, revenue: 0, cost: 0, profit: 0 }
  );

  const finalize = (t) => ({
    unitsSold: t.unitsSold,
    revenue: round2(t.revenue),
    cost: round2(t.cost),
    profit: round2(t.profit),
    marginPercent: t.revenue > 0 ? round2((t.profit / t.revenue) * 100) : 0,
  });

  return { serialized: finalize(serializedTotals), nonSerialized: finalize(nonSerializedTotals) };
};

// ============================================================
// RETURN / EXCHANGE EXPLANATION - presentation only. Every number here
// is read off the SAME adjustment rows the waterfall above is built from
// (getReturnExchangeAdjustmentRows) - no new financial formula. Each
// row's effect on Final Profit is exactly
//   salesAdjustment - costAdjustment - gstAdjustment   (adjustmentImpact)
// so Profit from sales + every row's effect = the reported Final Profit.
// The rows are the returns/exchanges RECORDED in this period (event
// date), whatever period their original sale was in. Return value,
// refund and exchange difference are shown as their own figures - never
// as a negative "sales" amount.
// ============================================================
const rowImpact = adjustmentImpact;

// Return settlement figures (plReturnAdjustments.js - RETURN SETTLEMENT):
//   returnDeduction         kept back from customers' refunds - shown on its
//                           own; it is part of the original sale that was
//                           not reversed, never an extra income line
//   originalProfitReversal  profit the returned goods had earned
//   profitAdjustment        = -originalProfitReversal + returnDeduction
//   refundPayable           refunds still owed (installments not yet paid)
//   saleBalanceOffset       refund value that only cancelled what the
//                           customer still owed on an unpaid sale
//   returnedStockCost       cost of the returned goods now back in stock
const SUMMARY_MONEY_KEYS = ["returnValue", "refunds", "exchangeCollected", "profitAdjustment", "returnDeduction", "refundPayable", "saleBalanceOffset", "originalProfitReversal", "returnedStockCost"];
const summarizeImpact = (rows) => {
  const t = { count: new Set(rows.map((r) => String(r._id))).size, units: 0, ...Object.fromEntries(SUMMARY_MONEY_KEYS.map((k) => [k, 0])) };
  for (const r of rows) {
    t.units += r.units || 0;
    t.returnValue += r.returnValue || 0;
    t.refunds += r.refunds || 0;
    t.exchangeCollected += r.exchangeCollected || 0;
    t.profitAdjustment += rowImpact(r).finalProfit;
    t.returnDeduction += r.returnDeduction || 0;
    t.refundPayable += r.refundPayable || 0;
    t.saleBalanceOffset += r.saleBalanceOffset || 0;
    t.originalProfitReversal += r.originalProfitReversal || 0;
    t.returnedStockCost -= r.returnCostAdjustment || 0;
  }
  for (const k of SUMMARY_MONEY_KEYS) t[k] = round2(t[k]);
  return t;
};

// One explained entry per adjustment row: the real return / exchange
// record behind it, its original sale, and that row's own numbers.
const buildAdjustmentDetails = async (rows) => {
  // Customer returns and post-sale exchanges (plReturnAdjustments.js).
  const returnIds = rows.filter((r) => r.type === "RETURN").map((r) => r._id);
  const exchangeCreatorIds = [...new Set(rows.filter((r) => r.type === "EXCHANGE" && r.exchange?.createdBy).map((r) => String(r.exchange.createdBy)))];
  const exchangeCreators = exchangeCreatorIds.length
    ? await User.find({ _id: { $in: exchangeCreatorIds } }).select("name").lean()
    : [];
  const creatorNameById = new Map(exchangeCreators.map((u) => [String(u._id), u.name || ""]));
  const saleIds = [...new Set(rows.map((r) => String(r.saleId)))].map((id) => new mongoose.Types.ObjectId(id));

  const [returns, sales] = await Promise.all([
    returnIds.length
      ? SaleReturn.find({ _id: { $in: returnIds } }).select("items reason refundAmount refundDetails.refundMethod processStatus createdAt createdBy returnValue daysSinceSale deductionChoice returnDeduction refundableAmount saleBalanceOffset cashRefundable refundPayable refundStatus").populate("createdBy", "name").lean()
      : [],
    saleIds.length
      ? Sale.find({ _id: { $in: saleIds } }).select("saleNumber saleDate items.isSerialized items.productSerialId items.batchId items.quantity items.finalAmount items.purchasePrice items.profit items.profitAfterGst items.gstAmount").lean()
      : [],
  ]);
  const returnById = new Map(returns.map((d) => [String(d._id), d]));
  const saleById = new Map(sales.map((d) => [String(d._id), d]));

  return rows
    .map((r) => {
      const impact = rowImpact(r);
      const sale = saleById.get(String(r.saleId));
      const base = {
        type: r.type,
        id: r._id,
        // When the return / exchange happened (its event date) - that is
        // why it counts in this report. The original sale may be from any
        // period (originalSaleDate) - see getReturnExchangeAdjustments.js.
        date: r.eventDate,
        saleId: r.saleId,
        saleNumber: r.saleNumber || sale?.saleNumber || "",
        originalSaleDate: r.originalSaleDate || sale?.saleDate || null,
        // Separate figures - never a negative "sales" amount.
        returnValue: round2(r.returnValue || 0),
        refund: round2(r.refunds || 0),
        exchangeCollected: round2(r.exchangeCollected || 0),
        // Existing composition (GST presentation unchanged).
        productCostImpact: round2(impact.productCost),
        gstTaxImpact: round2(impact.gstTax),
        // The real change to Final Profit.
        profitAdjustment: round2(impact.finalProfit),
        finalProfitImpact: round2(impact.finalProfit),
      };

      if (r.type === "RETURN") {
        const doc = returnById.get(String(r._id));
        // One returned item per return - the same assumption the
        // adjustment model makes (see getReturnExchangeAdjustments.js).
        const item = doc?.items?.[0] || null;
        const matched = (sale?.items || []).find((line) =>
          item?.productSerialId
            ? String(line.productSerialId) === String(item.productSerialId)
            : !!item?.batchId && String(line.batchId) === String(item.batchId)
        );
        const qty = item?.quantity || 1;
        const lineQty = matched?.quantity > 0 ? matched.quantity : 1;
        return {
          ...base,
          product: item ? { name: item.productName || "", serialNumber: item.serialNumber || "", batchNumber: item.batchNumber || "", quantity: qty } : null,
          reason: doc?.reason || "",
          status: doc?.processStatus || null,
          recordedBy: doc?.createdBy?.name || "",
          refundAmount: round2(doc?.refundAmount || 0),
          // Settlement (null on returns made before it existed).
          returnDeduction: round2(r.returnDeduction || 0),
          refundableAmount: doc?.refundableAmount ?? null,
          refundPaid: round2(doc?.refundAmount || 0),
          refundPayable: doc?.refundPayable ?? null,
          saleBalanceOffset: round2(doc?.saleBalanceOffset || 0),
          refundStatus: doc?.refundStatus || null,
          daysSinceSale: doc?.daysSinceSale ?? null,
          deductionChoice: doc?.deductionChoice || null,
          originalProfitReversal: round2(r.originalProfitReversal || 0),
          refundMethods: [...new Set((doc?.refundDetails || []).map((d) => d.refundMethod).filter(Boolean))],
          originalSaleValue: matched ? round2(((matched.finalAmount || 0) / lineQty) * qty) : null,
          originalCost: round2(-r.costAdjustment),
          // Where that cost came from (plReturnAdjustments.js cost fallback).
          costSource: r.costSource || "SALE_LINE",
          // The returned quantity's share of the line's own Final profit
          // (second-hand: after margin GST; new stock: profit) - the same
          // basis as profitAdjustment, so a full refund of a restocked item
          // shows originalProfit = -profitAdjustment.
          originalProfit: matched ? round2((lineFinalProfit(matched) / lineQty) * qty) : null,
        };
      }

      if (r.type === "EXCHANGE") {
        const x = r.exchange || {};
        return {
          ...base,
          // Old unit: the value credited to the customer (its original
          // sale-line value) and its cost basis back in stock; new unit:
          // its after-discount value and cost.
          oldItem: x.oldItem || null,
          newItem: x.newItem || null,
          priceDifference: x.priceDifference ?? null,
          settlementType: x.settlementType || null,
          settlementMethods: x.settlementMethods || [],
          status: x.status || null,
          recordedBy: x.createdBy ? creatorNameById.get(String(x.createdBy)) || "" : "",
          unverified: !!r.unverified,
          unverifiedReason: r.unverifiedReason || null,
        };
      }

      return base;
    })
    .sort((a, b) => new Date(b.date) - new Date(a.date));
};

export const getProfitLossController = async (req, res) => {
  try {
    const user = req.user;
    const isSuperAdmin = user.role === "SUPER_ADMIN";
    const { startDate, endDate, branchId } = req.query;

    // ============================================================
    // DATE RANGE - defaults to current month, inclusive of both ends.
    // ============================================================
    // IST calendar days (services/reports/istDate.js) - the same
    // boundaries as the Dashboard and Business Analytics, independent of
    // the server's own timezone.
    const start = startDate ? parseIstDate(startDate) || new Date(NaN) : startOfIstMonth();
    const end = endDate ? parseIstDate(endDate, true) || new Date(NaN) : endOfIstDay();

    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start > end) {
      return errorResponse(res, "Invalid date range", 400);
    }

    // Previous period of equal length, immediately preceding the
    // current one - the comparison baseline for every "% change" figure.
    const rangeMs = end.getTime() - start.getTime();
    const previousEnd = new Date(start.getTime() - 1);
    const previousStart = new Date(previousEnd.getTime() - rangeMs);

    // ============================================================
    // BRANCH SCOPING - same convention as getDashboard.controller.js.
    // ============================================================
    let branchObjectId = null;
    if (isSuperAdmin && branchId) {
      branchObjectId = new mongoose.Types.ObjectId(branchId);
    } else if (!isSuperAdmin) {
      if (!user.branchId) return errorResponse(res, "Branch not assigned to user", 400);
      branchObjectId = new mongoose.Types.ObjectId(user.branchId);
    }

    let branchInfo = null;
    if (branchObjectId) {
      const branch = await Branch.findById(branchObjectId).select("name code").lean();
      branchInfo = branch ? { id: branch._id, name: branch.name, code: branch.code } : null;
    }

    let branches = [];
    if (isSuperAdmin) {
      branches = await Branch.find({ isActive: true, isDeleted: false }).select("_id name code").sort({ name: 1 }).lean();
    }

    const baseMatch = { isDeleted: false, status: "COMPLETED" };
    if (branchObjectId) baseMatch.branchId = branchObjectId;

    const currentMatch = { ...baseMatch, saleDate: { $gte: start, $lte: end } };
    const previousMatch = { ...baseMatch, saleDate: { $gte: previousStart, $lte: previousEnd } };

    // ============================================================
    // RETURN/EXCHANGE ADJUSTMENTS - fetched once per period (current +
    // previous, matching how the waterfall itself already runs twice
    // for the % change comparison), then folded into both the waterfall
    // totals and the trend buckets below. See getReturnExchangeAdjustments.js
    // for the full financial model.
    // ============================================================
    // Current period keeps its raw rows (then sums + buckets them exactly
    // as the getReturnExchangeAdjustments wrapper does) so the
    // explanation below is built from the very rows the totals use.
    const [currentAdjustmentRows, previousAdjustmentRows, currentVendorLossRows, previousVendorLossRows] = await Promise.all([
      getReturnExchangeAdjustmentRows({ branchObjectId, start, end }),
      getReturnExchangeAdjustmentRows({ branchObjectId, start: previousStart, end: previousEnd }),
      // Vendor Return Loss (services/reports/plVendorReturnLoss.js): a
      // real loss, so it is deducted on the cards too - unlike customer
      // returns (see DISPLAY RULE below), nothing comes back into stock.
      getVendorReturnLossRows({ branchObjectId, start, end }),
      getVendorReturnLossRows({ branchObjectId, start: previousStart, end: previousEnd }),
    ]);
    const currentVendorLoss = sumVendorReturnLoss(currentVendorLossRows);
    const previousVendorLoss = sumVendorReturnLoss(previousVendorLossRows);
    // Same sums/buckets as the getReturnExchangeAdjustments wrapper; the
    // previous period keeps its rows too, for its activity counts.
    const currentAdjustments = { ...sumAdjustmentRows(currentAdjustmentRows), daily: bucketAdjustmentRowsByDay(currentAdjustmentRows), stockLoss: currentVendorLoss };
    const previousAdjustments = { ...sumAdjustmentRows(previousAdjustmentRows), daily: bucketAdjustmentRowsByDay(previousAdjustmentRows), stockLoss: previousVendorLoss };

    // ============================================================
    // DISPLAY RULE (business decision): customer returns are never shown
    // as a loss on the Financial Performance cards or the trend. The goods
    // came back into stock, so showing a period's profit falling (or going
    // negative) because of a return only alarms the user. The cards and
    // the trend therefore use the period's sales + post-sale exchanges
    // ("performance"); returns are reported on their own, as positive
    // amounts, in the Returns section (breakdown.returns / activity).
    // The full net figures - returns included - are still computed and
    // returned unchanged (waterfall / reconciliation), so the business
    // logic stays exact for anything that needs the net result.
    // ============================================================
    const currentNonReturnRows = currentAdjustmentRows.filter((r) => r.type !== "RETURN");
    const previousNonReturnRows = previousAdjustmentRows.filter((r) => r.type !== "RETURN");
    const currentPerformanceAdjustments = { ...sumAdjustmentRows(currentNonReturnRows), stockLoss: currentVendorLoss };
    const previousPerformanceAdjustments = { ...sumAdjustmentRows(previousNonReturnRows), stockLoss: previousVendorLoss };

    // ============================================================
    // RUN EVERYTHING IN PARALLEL
    // ============================================================
    const [currentWaterfallTotals, previousWaterfallTotals, trend, serializedUnitPL, nonSerializedBatchPL, currentCounts, previousCounts, salesOnlyTotals, adjustmentDetails, availableStock, currentPerformanceTotals, previousPerformanceTotals, productTypeInputs] = await Promise.all([
      getWaterfallTotals(currentMatch, currentAdjustments),
      getWaterfallTotals(previousMatch, previousAdjustments),
      // Trend follows the cards: sales + exchanges, returns shown separately.
      getTrend(currentMatch, [
        ...bucketAdjustmentRowsByDay(currentNonReturnRows),
        ...currentVendorLossRows.map((r) => ({ date: istDayKey(r.date), stockLoss: r.stockLoss })),
      ]),
      getSerializedUnitPL(currentMatch),
      getNonSerializedBatchPL(currentMatch),
      getActivityCounts(branchObjectId, start, end, currentMatch, currentAdjustmentRows),
      getActivityCounts(branchObjectId, previousStart, previousEnd, previousMatch, previousAdjustmentRows),
      // The same waterfall with no return/exchange adjustments - what
      // this period's own sales earned, before anything was undone.
      getWaterfallTotals(currentMatch, null),
      buildAdjustmentDetails(currentAdjustmentRows),
      // Expected Profit: today's available stock - not period-bound.
      fetchAvailableStockValuation(branchObjectId),
      // Financial Performance cards (see DISPLAY RULE above).
      getWaterfallTotals(currentMatch, currentPerformanceAdjustments),
      getWaterfallTotals(previousMatch, previousPerformanceAdjustments),
      // Serialized / Non-Serialized P&L inputs (plProductTypeSplit.js).
      fetchProductTypeInputs({ saleMatch: currentMatch, branchObjectId, start, end }),
    ]);

    // How Final Profit is made up: the period's own sales, plus the
    // returns/exchanges RECORDED in the period. Explanation only - the
    // figures are the waterfall's own (no new formula).
    const breakdown = {
      fromSales: { originalSales: salesOnlyTotals.originalSales, finalProfit: salesOnlyTotals.salesProfit },
      returns: summarizeImpact(currentAdjustmentRows.filter((r) => r.type === "RETURN")),
      exchanges: summarizeImpact(currentAdjustmentRows.filter((r) => r.type === "EXCHANGE")),
      vendorReturnLoss: { count: currentVendorLossRows.length, total: currentVendorLoss, finalProfitImpact: round2(-currentVendorLoss) },
      reported: {
        originalSales: currentWaterfallTotals.originalSales,
        salesProfit: currentWaterfallTotals.salesProfit,
        profitAdjustment: currentWaterfallTotals.profitAdjustment,
        finalProfit: currentWaterfallTotals.finalProfit,
      },
    };

    // Sales count comes from the waterfall's own sale set, so it always
    // agrees with the Sales figure above it.
    const countWithChange = (current, previous) => ({ value: current, previousValue: previous, changePercent: changePercent(current, previous) });
    const counts = {
      sales: countWithChange(currentWaterfallTotals.salesCount, previousWaterfallTotals.salesCount),
      purchases: countWithChange(currentCounts.purchases, previousCounts.purchases),
      saleDevices: countWithChange(currentCounts.saleDevices, previousCounts.saleDevices),
      purchaseDevices: countWithChange(currentCounts.purchaseDevices, previousCounts.purchaseDevices),
      tradeIns: countWithChange(currentCounts.tradeIns.count, previousCounts.tradeIns.count),
      replacements: countWithChange(currentCounts.replacements.count, previousCounts.replacements.count),
      saleReturns: countWithChange(currentCounts.saleReturns, previousCounts.saleReturns),
      saleExchanges: countWithChange(currentCounts.saleExchanges, previousCounts.saleExchanges),
      purchaseReturns: countWithChange(currentCounts.purchaseReturns, previousCounts.purchaseReturns),
    };

    // Summary-card figures that are not waterfall steps: discounts given
    // on this period's sales (already deducted from Sales) and the value
    // of stock purchased (not product cost - see getActivityCounts).
    const metrics = {
      discounts: countWithChange(currentWaterfallTotals.discount, previousWaterfallTotals.discount),
      // Breakdown of `discounts` (customer special pricing / additional).
      specialDiscounts: countWithChange(currentWaterfallTotals.specialDiscount, previousWaterfallTotals.specialDiscount),
      additionalDiscounts: countWithChange(currentWaterfallTotals.additionalDiscount, previousWaterfallTotals.additionalDiscount),
      purchases: countWithChange(currentCounts.purchaseAmount, previousCounts.purchaseAmount),
    };

    const waterfall = withComparison(currentWaterfallTotals, previousWaterfallTotals);
    // What the Financial Performance cards show (returns excluded).
    const performance = withComparison(currentPerformanceTotals, previousPerformanceTotals);
    //   Sale Amount - Purchase Cost + exchangeAdjustment = Profit Before Tax
    //   Profit Before Tax - GST Tax = Final Profit
    const performanceReconciliation = {
      saleAmount: currentPerformanceTotals.originalSales,
      purchaseCost: currentPerformanceTotals.productCost,
      exchangeAdjustment: currentPerformanceTotals.exchangeSalesAdjustment,
      profitBeforeTax: currentPerformanceTotals.profitBeforeTax,
      gstTax: currentPerformanceTotals.gstTax,
      finalProfit: currentPerformanceTotals.finalProfit,
      salesProfit: currentPerformanceTotals.salesProfit,
      vendorReturnLoss: currentPerformanceTotals.stockLoss,
      // Exchanges only: the vendor loss is its own line above.
      exchangeProfit: round2(currentPerformanceTotals.finalProfit - currentPerformanceTotals.salesProfit + currentPerformanceTotals.stockLoss),
      discount: currentPerformanceTotals.discount,
    };

    // Net Profit (after returns): the true profit of the period - the
    // full waterfall's Final Profit, customer returns included. The
    // Financial Performance cards keep the display rule above (returns
    // never shown as a loss there); this is shown as its own card, with
    // the bridge from the Final Profit card, so the page recomputes
    // nothing. Per return row, -originalProfitReversal + returnDeduction
    // = its profit effect (plReturnAdjustments.js), so bridgeExact holds
    // unless the rounding of the sums differs by a paisa.
    const returnsProfitEffect = round2(currentWaterfallTotals.finalProfit - currentPerformanceTotals.finalProfit);
    const earlierProfitAdjusted = round2(currentCounts.returns?.originalProfitReversal || 0);
    const returnDeductionKept = round2(currentCounts.returns?.returnDeduction || 0);
    const netProfit = {
      value: currentWaterfallTotals.finalProfit,
      finalProfitBeforeReturns: currentPerformanceTotals.finalProfit,
      returnsProfitEffect,
      earlierProfitAdjusted,
      returnDeduction: returnDeductionKept,
      bridgeExact: Math.abs(round2(returnDeductionKept - earlierProfitAdjusted) - returnsProfitEffect) < 0.005,
      // Sale Amount less what was refundable on the returns recorded in
      // the period (returnsNetBeforeTax - returnedStockCost = the returns'
      // sales effect). Shown as a hint under Sale Amount only - Sale
      // Amount itself is never reduced.
      saleAmountAfterReturns: round2(currentWaterfallTotals.originalSales + currentWaterfallTotals.returnsNetBeforeTax - currentWaterfallTotals.returnedStockCost),
    };

    // How the waterfall cards connect (all from the waterfall itself):
    //   Sale Amount - Purchase Cost (COGS) + returnsNetBeforeTax
    //     + exchangeAdjustment = Profit Before Tax
    //   Profit Before Tax - GST Tax = Final Profit
    // returnsNetBeforeTax = returns recorded in the period: -(final
    // refundable) + cost of the goods back in stock. Neither part is netted
    // into Sale Amount or Purchase Cost. returnsAdjustment (returns +
    // exchanges on sales only) is kept for older clients.
    const reconciliation = {
      saleAmount: currentWaterfallTotals.originalSales,
      returnsAdjustment: round2(currentWaterfallTotals.netSales - currentWaterfallTotals.originalSales),
      // Sale Amount + exchangeAdjustment + returnsNetBeforeTax - Purchase Cost
      //   = Profit Before Tax (returned stock's cost is inside
      //   returnsNetBeforeTax, never netted into Purchase Cost).
      returnsNetBeforeTax: currentWaterfallTotals.returnsNetBeforeTax,
      returnedStockCost: currentWaterfallTotals.returnedStockCost,
      exchangeAdjustment: currentWaterfallTotals.exchangeSalesAdjustment,
      vendorReturnLoss: currentWaterfallTotals.stockLoss,
      purchaseCost: currentWaterfallTotals.productCost,
      profitBeforeTax: currentWaterfallTotals.profitBeforeTax,
      gstTax: currentWaterfallTotals.gstTax,
      finalProfit: currentWaterfallTotals.finalProfit,
      salesProfit: currentWaterfallTotals.salesProfit,
      profitAdjustment: currentWaterfallTotals.profitAdjustment,
      discount: currentWaterfallTotals.discount,
      specialDiscount: currentWaterfallTotals.specialDiscount,
      additionalDiscount: currentWaterfallTotals.additionalDiscount,
    };

    // Returns & Adjustments detail for the selected period.
    const activity = {
      returns: currentCounts.returns,
      exchanges: currentCounts.exchanges,
      tradeIns: currentCounts.tradeIns,
      replacements: currentCounts.replacements,
    };

    const gstPayable = await getGstPayableSummary(currentMatch, {
      outputGst: currentWaterfallTotals.gstCollected,
      inputGstCredit: currentWaterfallTotals.inputGstCredit,
      serializedRows: serializedUnitPL,
      nonSerializedRows: nonSerializedBatchPL,
    });

    // Serialized / Non-Serialized P&L (services/reports/plProductTypeSplit.js):
    // each type calculated on its own - its own sale lines, return / swap
    // rows and vendor loss through the same waterfall - then Overall =
    // Serialized + Non-Serialized, checked figure by figure against this
    // report's own, independently computed figures below.
    const productTypePL = buildProductTypePL({
      inputs: productTypeInputs,
      adjustmentRows: currentAdjustmentRows,
      vendorLossRows: currentVendorLossRows,
      references: {
        saleDevices: currentCounts.saleDevices,
        referenceValue: currentCounts.discountAnalysis?.totals?.referenceValue,
        actualValue: currentCounts.discountAnalysis?.totals?.actualValue,
        discount: currentWaterfallTotals.discount,
        saleAmount: currentWaterfallTotals.originalSales,
        salesGstCollected: salesOnlyTotals.gstCollected,
        salesProductCost: salesOnlyTotals.productCost,
        salesInputGstCredit: salesOnlyTotals.inputGstCredit,
        serializedOutputGst: gstPayable.usedProductTax,
        swapImpact: performanceReconciliation.exchangeProfit,
        vendorReturnLoss: currentVendorLoss,
        profitBeforeReturns: currentPerformanceTotals.finalProfit,
        returnValue: currentCounts.returns.returnValue,
        refundable: round2(currentWaterfallTotals.returnedStockCost - currentWaterfallTotals.returnsNetBeforeTax),
        refunded: currentCounts.returns.refunds,
        returnedStockCost: currentCounts.returns.returnedStockCost,
        profitReversal: currentCounts.returns.originalProfitReversal,
        returnDeduction: currentCounts.returns.returnDeduction,
        returnImpact: netProfit.returnsProfitEffect,
        gstPosition: currentWaterfallTotals.gstTax,
        finalProfit: currentWaterfallTotals.finalProfit,
        tradeInCredit: currentCounts.tradeIns.credit,
        replacementCredit: currentCounts.replacements.credit,
        expectedProfit: availableStock.expectedProfit,
        stockPurchased: currentCounts.purchaseAmount,
      },
    });

    const typeComparison = buildTypeComparison(serializedUnitPL, nonSerializedBatchPL);

    const totalItemsSold = serializedUnitPL.length + nonSerializedBatchPL.reduce((sum, r) => sum + (r.quantitySold || 0), 0);

    return successResponse(res, "Profit & Loss report retrieved successfully", {
      period: { startDate: start, endDate: end },
      previousPeriod: { startDate: previousStart, endDate: previousEnd },
      branch: branchInfo,
      branches,
      waterfall,
      counts,
      metrics,
      reconciliation,
      performance,
      performanceReconciliation,
      netProfit,
      productTypePL,
      activity,
      expectedProfit: availableStock,
      // Discount breakdown of this period's sales (an explanation of Sale
      // Amount - never deducted from profit again).
      discountAnalysis: currentCounts.discountAnalysis,
      trend,
      typeComparison,
      serializedUnitPL,
      nonSerializedBatchPL,
      saleDetails: buildSaleDetailsTotals(serializedUnitPL, nonSerializedBatchPL),
      gstPayable,
      breakdown,
      adjustmentDetails,
      // Purchase returns the vendor did not fully pay back (loss rows).
      vendorReturnLosses: { count: currentVendorLossRows.length, total: currentVendorLoss, rows: currentVendorLossRows },
      summary: {
        totalSales: currentWaterfallTotals.salesCount,
        totalItemsSold,
        avgOrderValue: currentWaterfallTotals.salesCount > 0 ? round2(currentWaterfallTotals.originalSales / currentWaterfallTotals.salesCount) : 0,
        avgMarginPercent: currentWaterfallTotals.finalProfitMarginPercent,
      },
    });
  } catch (error) {
    console.error("Get Profit & Loss Error:", error);
    return errorResponse(res, error.message || "Failed to retrieve profit & loss report", 500);
  }
};
