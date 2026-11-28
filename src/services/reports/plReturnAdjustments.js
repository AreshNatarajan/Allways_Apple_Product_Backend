// services/reports/plReturnAdjustments.js
//
// PROFIT & LOSS (Overall Financial Summary) ONLY. A P&L-specific copy of
// the return-adjustment model from the P&L work, kept separate so the
// shared services/reports/getReturnExchangeAdjustments.js - used by the
// Dashboard, Business Analytics, trend details and sale returns - keeps
// its current behaviour unchanged.
//
// Customer RETURNS and post-sale EXCHANGES (SaleExchange - Sale Detail >
// Exchange: the customer hands back a unit sold on that sale and takes a
// different unit) both produce adjustment rows here. Type 1 trade-ins and
// Type 2 Showroom Replacements made at Sale Create are credit on a NEW
// sale, not adjustments - see financialSummary.js.
//
// POST-SALE EXCHANGE (see exchangeAdjustmentRow below). Serialized only
// (createSaleExchange.controller.js rejects anything else). The original
// Sale is never rewritten, so the exchange restates it here, dated by
// SaleExchange.exchangedAt:
//   credited value  = what the customer was credited for the old unit =
//                     its original sale-line value (the exchange screen
//                     has no separate "current value"; the settlement is
//                     computed against this exact figure)
//   old cost basis  = the old line's cost - the unit goes back to stock
//                     at that same cost (its cost basis is not changed),
//                     so a later resale earns its profit once, there
//   new value/cost  = newItem's after-discount value / cost basis
//   salesAdjustment = new value - credited value
//   costAdjustment  = new cost  - old cost basis
//   profit effect   = salesAdjustment - costAdjustment
// Settlement cash (CUSTOMER_PAYS / COMPANY_REFUNDS) is the money side of
// the same price difference - shown as exchangeCollected / refunds, never
// added to profit. GST is excluded from the P&L for now: 0 on these rows.
//
// Original notes from the P&L work follow (its EXCHANGE notes are
// superseded by the above).
import SaleReturn from "../../models/SaleReturn.modal.js";
import SaleExchange from "../../models/SaleExchange.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import BatchStock from "../../models/BatchStock.model.js";
import Batch from "../../models/Batch.modal.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
import { istDayKey } from "./istDate.js";

// ============================================================
// Sale is a frozen historical record - a Return/Exchange never rewrites
// it (see Sale.modal.js's own frozen-fields design), so every P&L/
// Dashboard figure computed purely from Sale (as they all were before
// this file existed) overstates revenue/profit for anything later
// returned or exchanged. This is the ONE place that financial model
// lives - every report controller that needs it calls this and adds
// the numbers into sums it already computes, instead of re-deriving
// the model per-controller.
//
// RETURN - SaleReturn.items[] only stores unitPrice/lineRefundAmount
// (sellingPrice-based, no GST/discount awareness) and refundAmount is
// the real cash paid back (parent-doc level). Rather than adding new
// fields to SaleReturn (leaving every existing return without them),
// this does a live $lookup back to the original Sale, matching the
// specific line by productSerialId/batchId - the source of truth never
// changes, so this works identically for every return, old or new,
// with zero schema/migration risk. Assumes one item per return, which
// is how createSaleReturn.controller.js's only caller
// (SaleReturnModal.jsx) actually submits today (items: [oneItem]) -
// if that ever changes to genuinely multi-item, refundAmount would
// need per-line splitting, which it doesn't have.
//
// Per return line, for the returned quantity:
//   salesAdjustment   = -refundAmount (actual cash paid out)
//   costAdjustment    = -(matchedLine.purchasePrice * returnedQty) (stock
//                        is back in inventory, no longer COGS)
//   profitAdjustment  = (purchasePrice * qty) - refundAmount - a full
//                        refund nets that item's profit to exactly zero
//                        (as if never sold); a partial refund (restocking
//                        fee kept) leaves the fee as real profit.
//   gstAdjustment / purchaseGstAdjustment = matchedLine's own gstAmount/
//                        purchaseGstAmount, prorated to returnedQty
//                        (both are frozen LINE totals for the line's
//                        full original quantity), negated.
//
// EXCHANGE - SaleExchange.oldItem/newItem already carry complete frozen
// economics (purchasePrice/discount/gstAmount/finalAmount), enriched
// specifically for this - no live join needed, self-contained.
//   salesAdjustment  = newItem.finalAmount - oldItem.finalAmount
//                       (= the already-stored priceDifference)
//   costAdjustment   = newItem.purchasePrice - oldItem.purchasePrice
//   profitAdjustment = salesAdjustment - costAdjustment
//   gstAdjustment    = newItem.gstAmount - oldItem.gstAmount
//   The settlement cash itself needs no separate handling - the
//   backend already strictly enforces settlement total === |priceDifference|,
//   so it's fully captured by salesAdjustment above. purchaseGstAdjustment
//   is always 0 for an exchange - serialized-only phase, and a
//   serialized unit never carries input GST under the margin scheme.
//
// PERIOD (Phase 2, confirmed business rule) - every row is dated by the
// EVENT itself (`date` = `eventDate`): a return by SaleReturn.createdAt
// (the schema's only return timestamp - it has no separate business
// date), an exchange by SaleExchange.exchangedAt. A return created today
// counts in today's figures; the original sale's own period is never
// rewritten. `originalSaleDate` is carried for display only. Refund cash
// dates (refundDetails[].refundDate / settlement dates) are NOT used here
// - they belong to Cash Flow.
// Only adjustments on COMPLETED, non-deleted sales count - the same sale
// set every report sums - so a return can never reverse profit that was
// never counted. Branch is the return/exchange's own branchId, which is
// always the sale's branch.
//
// RETURN SETTLEMENT (returns created with the optional Return Deduction /
// installment refunds - see services/sale/saleReturnSettlement.js):
//   docValue        = SaleReturn.refundableAmount (Original Return Value -
//                     Return Deduction) when set; older returns have no
//                     refundableAmount and keep using refundAmount exactly
//                     as before, so their P&L does not move.
//   salesAdjustment = -docValue. NOT the cash paid so far: an installment
//                     plan or an offset against an unpaid sale still
//                     reverses the full refundable amount on the return
//                     date, once - later installments are cash movements
//                     only and never touch the P&L again (no double count).
//   Accounting treatment of the deduction: it is the part of the original
//   sale the business keeps (revenue retained). It is never added to
//   profit as a new income line - it simply is not reversed. So
//     Final Profit effect = -docValue + cost + gst
//                         = -(original profit on the item) + returnDeduction
//   and both parts are reported separately: originalProfitReversal
//   (value - cost - gst of the returned goods) and returnDeduction.
//   Multi-item returns (only possible on records made before returns were
//   limited to one item) split the document-level amounts by each line's
//   share of the return value instead of applying them to every line.
//
// Each row also carries the separate, non-netted figures the screens
// show (never subtracted from Sales):
//   returnValue        RETURN: the returned line's lineRefundAmount (value
//                      of the goods at their after-discount sale price)
//   refund             RETURN: SaleReturn.refundAmount (cash actually
//                      refunded); EXCHANGE: Σ settlementDetails.amount when
//                      settlementType is COMPANY_REFUNDS
//   exchangeCollected  EXCHANGE: Σ settlementDetails.amount when the
//                      customer paid the difference (CUSTOMER_PAYS)
// ============================================================

// ============================================================
// WHICH Return/Exchange/Trade-In records count financially.
//
// Every Return/Exchange/Trade-In moves stock and records its refund/
// settlement in the same transaction that creates it (createSaleReturn/
// createSaleExchange/createSaleTradeIn.controller.js). processStatus
// (PENDING_REVIEW / APPROVED / REJECTED) is ONLY the End-of-Day audit
// flag set by reviewSale.controller.js - it never reverses stock or
// payment (see that controller's own comment). There is no operational
// cancel/reject workflow, so an audit REJECTED must never make an
// already-applied return/exchange/trade-in disappear from reports, or
// make its returned quantity returnable again.
//
// So the only exclusion is a soft-deleted record. `$ne: true` (not
// `isDeleted: false`) so a legacy document with no isDeleted field at
// all is still counted - the same convention already used for
// Purchase/Branch/Transfer lookups elsewhere in this codebase.
// Never add a processStatus filter here.
// ============================================================
export const effectiveSaleAdjustmentMatch = () => ({ isDeleted: { $ne: true } });

const ADJ_KEYS = [
  "salesAdjustment", "costAdjustment", "profitAdjustment", "gstAdjustment", "purchaseGstAdjustment",
  "returnValue", "refunds", "exchangeCollected",
  // RETURN settlement figures (0 on exchanges and on older returns):
  "returnDeduction", "refundPayable", "saleBalanceOffset", "originalProfitReversal",
  // RETURN rows' own share of salesAdjustment and of product cost
  // (costAdjustment + purchaseGstAdjustment), so the P&L can show returns
  // as one separate line instead of netting their cost into Purchase Cost
  // (0 on exchange rows).
  "returnSalesAdjustment", "returnCostAdjustment",
];
const emptyTotals = () => ({ ...Object.fromEntries(ADJ_KEYS.map((k) => [k, 0])), count: 0 });


// Core fetch - one row per Return line / Exchange (any audit status - see
// effectiveSaleAdjustmentMatch above) whose EVENT falls in [start, end]
// (inclusive; omit both for all-time, branch-scoped only), each carrying
// its own event date + deltas. Deliberately NOT bucketed or summed here,
// so callers with one fixed period (P&L, Analytics) and callers juggling
// several windows (Dashboard today/week/month/year/trend) build on the
// exact same rows.
export const getReturnExchangeAdjustmentRows = async ({ branchObjectId, start, end } = {}) => {
  const branchMatch = branchObjectId ? { branchId: branchObjectId } : {};

  // The original sale must be one the reports count (any date).
  const saleMatch = { status: "COMPLETED", isDeleted: false, ...branchMatch };
  const prefixed = (prefix, match) => Object.fromEntries(Object.entries(match).map(([k, v]) => [`${prefix}.${k}`, v]));

  const returnMatch = { ...effectiveSaleAdjustmentMatch(), ...branchMatch };
  if (start && end) {
    returnMatch.createdAt = { $gte: start, $lte: end };
  }

  const exchangeMatch = { ...effectiveSaleAdjustmentMatch(), ...branchMatch };
  if (start && end) {
    exchangeMatch.exchangedAt = { $gte: start, $lte: end };
  }

  const [returnRows, exchangeRows] = await Promise.all([
    SaleReturn.aggregate([
      { $match: returnMatch },
      // Document-level totals, taken before $unwind, so document-level
      // money can be split across lines instead of repeated per line.
      {
        $addFields: {
          itemsValueTotal: { $sum: "$items.lineRefundAmount" },
          itemsCount: { $size: "$items" },
        },
      },
      { $unwind: "$items" },
      { $lookup: { from: "sales", localField: "saleId", foreignField: "_id", as: "sale" } },
      { $unwind: "$sale" },
      { $match: prefixed("sale", saleMatch) },
      // Same-bill Replacement (SaleExchange): a unit put on the bill by a
      // replacement is not in sale.items - its line (cost, GST) is the
      // latest replacement's newItem for that serial (createSaleReturn
      // values the return the same way). Batch lines never match here.
      {
        $lookup: {
          from: "saleexchanges",
          let: { saleId: "$saleId", serialId: "$items.productSerialId" },
          pipeline: [
            { $match: { $expr: { $and: [{ $eq: ["$saleId", "$$saleId"] }, { $eq: ["$newItem.productSerialId", "$$serialId"] }] }, isDeleted: { $ne: true } } },
            { $sort: { exchangedAt: -1, _id: -1 } },
            { $limit: 1 },
            { $project: { newItem: 1 } },
          ],
          as: "replacedIn",
        },
      },
      {
        $addFields: {
          matchedLine: {
            $ifNull: [
              { $cond: ["$items.isSerialized", { $first: "$replacedIn.newItem" }, null] },
              {
                $first: {
                  $filter: {
                    input: "$sale.items",
                    as: "it",
                    cond: {
                      $cond: [
                        "$items.isSerialized",
                        { $eq: ["$$it.productSerialId", "$items.productSerialId"] },
                        { $eq: ["$$it.batchId", "$items.batchId"] },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
      {
        $project: {
          _id: 1,
          saleId: 1,
          saleNumber: 1,
          branchId: 1,
          createdAt: 1,
          saleDate: "$sale.saleDate",
          refundAmount: 1,
          refundableAmount: 1,
          returnDeduction: 1,
          refundPayable: 1,
          saleBalanceOffset: 1,
          itemsValueTotal: 1,
          itemsCount: 1,
          quantity: "$items.quantity",
          lineRefundAmount: { $ifNull: ["$items.lineRefundAmount", 0] },
          matchedPurchasePrice: { $ifNull: ["$matchedLine.purchasePrice", 0] },
          // null when the sale line has no stored cost (very old sales) -
          // see the purchase-record fallback below.
          matchedPurchasePriceRaw: { $ifNull: ["$matchedLine.purchasePrice", null] },
          itemIsSerialized: "$items.isSerialized",
          itemProductSerialId: "$items.productSerialId",
          itemBatchId: "$items.batchId",
          matchedLineQuantity: { $ifNull: ["$matchedLine.quantity", 1] },
          matchedGstAmount: { $ifNull: ["$matchedLine.gstAmount", 0] },
          matchedPurchaseGstAmount: { $ifNull: ["$matchedLine.purchaseGstAmount", 0] },
        },
      },
    ]),
    // Post-sale exchanges on a counted sale, by exchange date. The
    // original sale line of the old unit rides along as a fallback
    // source for records that predate the stored values.
    SaleExchange.aggregate([
      { $match: exchangeMatch },
      { $lookup: { from: "sales", localField: "saleId", foreignField: "_id", as: "sale" } },
      { $unwind: "$sale" },
      { $match: prefixed("sale", saleMatch) },
      {
        $addFields: {
          matchedLine: {
            $first: {
              $filter: {
                input: "$sale.items",
                as: "it",
                cond: { $eq: ["$$it.productSerialId", "$oldItem.productSerialId"] },
              },
            },
          },
        },
      },
      {
        $project: {
          _id: 1,
          saleId: 1,
          saleNumber: 1,
          branchId: 1,
          exchangedAt: 1,
          processStatus: 1,
          createdBy: 1,
          saleDate: "$sale.saleDate",
          oldItem: 1,
          newItem: 1,
          priceDifference: 1,
          settlementType: 1,
          settlementDetails: 1,
          matchedLineFinalAmount: "$matchedLine.finalAmount",
          matchedLinePurchasePrice: "$matchedLine.purchasePrice",
        },
      },
    ]),
  ]);

  // ============================================================
  // COST FALLBACK - a return puts the goods back into stock at the cost
  // stored on the original sale line. A very old sale line may have no
  // stored cost; using 0 there would make the whole sale value look like
  // profit. Then the unit's own purchase record is used instead:
  //   serialized      ProductSerial.purchasePrice (the original purchase
  //                   cost - not a later Replacement cost basis)
  //   non-serialized  BatchStock.purchasePrice of that batch
  // The sale line's own cost always wins when it is stored.
  // ============================================================
  const hasStoredCost = (r) => typeof r.matchedPurchasePriceRaw === "number" && Number.isFinite(r.matchedPurchasePriceRaw);
  const missing = returnRows.filter((r) => !hasStoredCost(r));
  const serialIds = [...new Set(missing.filter((r) => r.itemIsSerialized && r.itemProductSerialId).map((r) => String(r.itemProductSerialId)))];
  const batchIds = [...new Set(missing.filter((r) => !r.itemIsSerialized && r.itemBatchId).map((r) => String(r.itemBatchId)))];
  const [fallbackSerials, fallbackBatches] = await Promise.all([
    serialIds.length ? ProductSerial.find({ _id: { $in: serialIds } }).select("purchasePrice").lean() : [],
    batchIds.length ? BatchStock.find({ batchId: { $in: batchIds } }).select("batchId purchasePrice").lean() : [],
  ]);
  const serialCostById = new Map(fallbackSerials.map((x) => [String(x._id), Number(x.purchasePrice)]));
  const batchCostById = new Map();
  for (const b of fallbackBatches) {
    const v = Number(b.purchasePrice);
    if (Number.isFinite(v) && !batchCostById.has(String(b.batchId))) batchCostById.set(String(b.batchId), v);
  }
  // Per-unit cost and where it came from.
  const unitCostOf = (r) => {
    if (hasStoredCost(r)) return { unitCost: r.matchedPurchasePriceRaw, costSource: "SALE_LINE" };
    const v = r.itemIsSerialized
      ? serialCostById.get(String(r.itemProductSerialId))
      : batchCostById.get(String(r.itemBatchId));
    if (Number.isFinite(v)) return { unitCost: v, costSource: "PURCHASE_RECORD" };
    return { unitCost: 0, costSource: "UNKNOWN" };
  };

  // No input tax credit on customer-exchange stock (services/sale/tradeInItc.js):
  // a returned line sold from such a batch reverses no purchase GST either,
  // whatever an older sale line stored.
  const itcBatchIds = [...new Set(returnRows.filter((r) => !r.itemIsSerialized && r.itemBatchId && (r.matchedPurchaseGstAmount || 0) > 0).map((r) => String(r.itemBatchId)))];
  const exchangeBatchIds = new Set(
    itcBatchIds.length
      ? (await Batch.find({ _id: { $in: itcBatchIds }, source: "CUSTOMER_EXCHANGE" }).select("_id").lean()).map((b) => String(b._id))
      : []
  );

  const rows = [];

  // `_id`/`saleId`/`saleNumber`/`branchId`/`type` let a caller attribute a
  // row back to its document (P&L explanation, trend drill-downs);
  // sumAdjustmentRows/bucketAdjustmentRowsByDay never read them.
  for (const r of returnRows) {
    // This line's share of the document-level amounts (1 for the normal
    // one-item return).
    const count = r.itemsCount > 0 ? r.itemsCount : 1;
    const share = r.itemsValueTotal > 0 ? (r.lineRefundAmount || 0) / r.itemsValueTotal : 1 / count;
    const isSettled = r.refundableAmount !== null && r.refundableAmount !== undefined;
    // What the return reverses from Sales (see RETURN SETTLEMENT above).
    const docValue = (isSettled ? r.refundableAmount : r.refundAmount || 0) * share;
    const refund = (r.refundAmount || 0) * share;
    const deduction = isSettled ? (r.returnDeduction || 0) * share : 0;
    const qty = r.quantity || 0;
    const { unitCost, costSource } = unitCostOf(r);
    const cost = (unitCost || 0) * qty;
    const lineQty = r.matchedLineQuantity > 0 ? r.matchedLineQuantity : 1;
    // GST proration unchanged (deferred for CA review).
    const gst = ((r.matchedGstAmount || 0) / lineQty) * qty;
    const lineItc = !r.itemIsSerialized && exchangeBatchIds.has(String(r.itemBatchId)) ? 0 : r.matchedPurchaseGstAmount || 0;
    const purchaseGst = (lineItc / lineQty) * qty;

    rows.push({
      type: "RETURN",
      _id: r._id,
      saleId: r.saleId,
      saleNumber: r.saleNumber,
      branchId: r.branchId,
      date: r.createdAt,
      eventDate: r.createdAt,
      originalSaleDate: r.saleDate,
      salesAdjustment: -docValue,
      costAdjustment: -cost,
      profitAdjustment: cost - docValue,
      gstAdjustment: -gst,
      purchaseGstAdjustment: -purchaseGst,
      returnValue: r.lineRefundAmount || 0,
      refunds: refund,
      exchangeCollected: 0,
      returnDeduction: deduction,
      refundPayable: isSettled ? (r.refundPayable || 0) * share : 0,
      saleBalanceOffset: isSettled ? (r.saleBalanceOffset || 0) * share : 0,
      // Profit the item had earned on the original sale that this return
      // takes back; with returnDeduction, Final Profit moves by
      // -originalProfitReversal + returnDeduction (= salesAdj - costAdj - gstAdj).
      originalProfitReversal: docValue + deduction - cost - gst,
      returnSalesAdjustment: -docValue,
      returnCostAdjustment: -cost - purchaseGst,
      // Units returned on this line (informational - never summed into
      // the money figures above).
      units: qty,
      // Product type of the returned line - the Serialized / Non-Serialized
      // P&L split (plProductTypeSplit.js) reads it; nothing else does.
      isSerialized: !!r.itemIsSerialized,
      // SALE_LINE (normal) / PURCHASE_RECORD (old sale line had no cost) /
      // UNKNOWN (no cost anywhere - counted as 0).
      costSource,
    });
  }

  for (const ex of exchangeRows) rows.push(exchangeAdjustmentRow(ex));

  return rows;
};

// ============================================================
// One post-sale exchange -> one adjustment row (pure; see the header).
// `ex` is a SaleExchange document plus, when found, the old unit's
// original sale line (matchedLineFinalAmount / matchedLinePurchasePrice).
//
// Values: the stored finalAmount is used when present (> 0). Records
// made before it was stored have 0 there; then the credited value falls
// back to the original sale line's finalAmount, and the new value to the
// record's own sellingPrice - discount. A fallback is accepted only when
// new - old still equals the record's stored priceDifference (what was
// actually settled). Anything unresolved is never counted as 0: the row
// keeps every money figure at 0 and is flagged `unverified` with the
// reason, so it shows in the breakdown instead of silently moving profit.
// ============================================================
const isNum = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
const positive = (v) => isNum(v) && Number(v) > 0;
const priceLessDiscount = (item) =>
  positive(item?.sellingPrice) ? round2(Number(item.sellingPrice) - (Number(item?.discount) || 0)) : null;

const resolveValue = (candidates) => {
  for (const c of candidates) {
    if (c.value !== null && c.value !== undefined && (c.allowZero ? isNum(c.value) && Number(c.value) >= 0 : positive(c.value))) {
      return { value: round2(Number(c.value)), source: c.source };
    }
  }
  return null;
};

const settlementTotal = (ex) =>
  round2((ex.settlementDetails || []).reduce((sum, s) => sum + (Number(s.amount) || 0), 0));

export const exchangeAdjustmentRow = (ex) => {
  const oldItem = ex.oldItem || {};
  const newItem = ex.newItem || {};

  const oldValue = resolveValue([
    { value: oldItem.finalAmount, source: "exchange record" },
    { value: ex.matchedLineFinalAmount, source: "original sale line" },
    { value: priceLessDiscount(oldItem), source: "exchange record price - discount", allowZero: true },
  ]);
  const newValue = resolveValue([
    { value: newItem.finalAmount, source: "exchange record" },
    { value: priceLessDiscount(newItem), source: "exchange record price - discount", allowZero: true },
  ]);
  const oldCost = isNum(oldItem.purchasePrice) ? Number(oldItem.purchasePrice)
    : isNum(ex.matchedLinePurchasePrice) ? Number(ex.matchedLinePurchasePrice) : null;
  const newCost = isNum(newItem.purchasePrice) ? Number(newItem.purchasePrice) : null;

  let unverifiedReason = null;
  if (!oldValue) unverifiedReason = "Old unit's credited value is missing";
  else if (!newValue) unverifiedReason = "New unit's value is missing";
  else if (oldCost === null) unverifiedReason = "Old unit's cost is missing";
  else if (newCost === null) unverifiedReason = "New unit's cost is missing";
  else if (
    (oldValue.source !== "exchange record" || newValue.source !== "exchange record")
    && isNum(ex.priceDifference)
    && Math.abs(round2(newValue.value - oldValue.value) - Number(ex.priceDifference)) > 0.01
  ) {
    unverifiedReason = "Recovered values do not match the exchange's recorded price difference";
  }

  const settled = settlementTotal(ex);
  const verified = !unverifiedReason;
  const salesAdjustment = verified ? round2(newValue.value - oldValue.value) : 0;
  const costAdjustment = verified ? round2(newCost - oldCost) : 0;

  return {
    type: "EXCHANGE",
    _id: ex._id,
    saleId: ex.saleId,
    saleNumber: ex.saleNumber,
    branchId: ex.branchId,
    date: ex.exchangedAt,
    eventDate: ex.exchangedAt,
    originalSaleDate: ex.saleDate,
    salesAdjustment,
    costAdjustment,
    profitAdjustment: round2(salesAdjustment - costAdjustment),
    // GST excluded from the P&L for now.
    gstAdjustment: 0,
    purchaseGstAdjustment: 0,
    returnValue: 0,
    // Cash side only - never part of profit.
    refunds: verified && ex.settlementType === "COMPANY_REFUNDS" ? settled : 0,
    exchangeCollected: verified && ex.settlementType === "CUSTOMER_PAYS" ? settled : 0,
    units: 1,
    // Post-sale exchanges are serialized only (see header).
    isSerialized: true,
    unverified: !verified,
    unverifiedReason,
    // For the P&L explanation (presentation only).
    exchange: {
      status: ex.processStatus || null,
      createdBy: ex.createdBy || null,
      priceDifference: isNum(ex.priceDifference) ? Number(ex.priceDifference) : null,
      settlementType: ex.settlementType || null,
      settlementMethods: [...new Set((ex.settlementDetails || []).map((s) => s.method).filter(Boolean))],
      settled,
      oldItem: {
        name: oldItem.productName || "",
        serialNumber: oldItem.serialNumber || "",
        value: oldValue ? oldValue.value : null,
        valueSource: oldValue ? oldValue.source : null,
        cost: oldCost,
      },
      newItem: {
        name: newItem.productName || "",
        serialNumber: newItem.serialNumber || "",
        value: newValue ? newValue.value : null,
        valueSource: newValue ? newValue.source : null,
        cost: newCost,
      },
    },
  };
};

// Sums an already-fetched row set (optionally re-filtered to a
// sub-window first) into one totals object. Never re-queries.
export const sumAdjustmentRows = (rows) => {
  const totals = emptyTotals();
  for (const r of rows) {
    for (const k of ADJ_KEYS) totals[k] += r[k] || 0;
    totals.count += 1;
  }
  for (const k of ADJ_KEYS) totals[k] = round2(totals[k]);
  return totals;
};

// Day-bucketed (IST calendar day of the EVENT) version of the same rows.
export const bucketAdjustmentRowsByDay = (rows) => {
  const buckets = new Map();
  for (const r of rows) {
    const key = istDayKey(r.date);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(r);
  }
  return [...buckets.entries()]
    .map(([date, list]) => ({ date, ...sumAdjustmentRows(list) }))
    .sort((a, b) => a.date.localeCompare(b.date));
};

// Convenience wrapper for a single fixed period - fetches, sums, and
// buckets in one call.
export const getReturnExchangeAdjustments = async ({ branchObjectId, start, end } = {}) => {
  const rows = await getReturnExchangeAdjustmentRows({ branchObjectId, start, end });
  return {
    ...sumAdjustmentRows(rows),
    daily: bucketAdjustmentRowsByDay(rows),
  };
};
