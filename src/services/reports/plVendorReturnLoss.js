// services/reports/plVendorReturnLoss.js
//
// VENDOR RETURN LOSS - for the Profit & Loss report.
//
// A purchase return sends goods back to the vendor. When the vendor pays
// back LESS than what we had paid for those goods (handling charge, price
// drop...), and staff confirmed it at return time, the difference is a
// real loss: the goods are gone and the money is not coming back. It is
// stored on the return as PurchaseReturn.refundShortfall (see
// createPurchaseReturn.controller.js).
//
// Kept apart from the sale return / exchange rows (plReturnAdjustments.js):
// those all belong to a sale; this belongs to a purchase. Counted:
//   - by the return's own date (createdAt, IST range), like sale returns
//   - whatever its EOD review status - review never brings the goods back
//   - at the return's own branch
// In the waterfall it is deducted from Profit Before Tax (and so from
// Final Profit) as its own line - see profitCalculation.js `stockLoss`.

import PurchaseReturn from "../../models/PurchaseReturn.modal.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Splits one return's shortfall between its serialized and non-serialized
// goods, for the Serialized / Non-Serialized P&L (plProductTypeSplit.js).
// A one-type return (the usual case) puts it all on that type; a mixed
// return splits it by each type's share of the return value
// (lineReturnAmount), the non-serialized part taking the paisa remainder
// so the two always add up to the shortfall exactly.
export const splitShortfallByType = (shortfall, items) => {
  const total = round2(shortfall || 0);
  const list = items || [];
  const hasSerialized = list.some((it) => it?.isSerialized === true);
  const hasNonSerialized = list.some((it) => it?.isSerialized !== true);
  let serialized = 0;
  if (hasSerialized && !hasNonSerialized) serialized = total;
  else if (hasSerialized && hasNonSerialized) {
    let sValue = 0, nValue = 0;
    for (const it of list) {
      const v = Number(it?.lineReturnAmount) || 0;
      if (it?.isSerialized === true) sValue += v; else nValue += v;
    }
    serialized = sValue + nValue > 0 ? round2(total * (sValue / (sValue + nValue))) : 0;
  }
  return { serialized, nonSerialized: round2(total - serialized) };
};

export const getVendorReturnLossRows = async ({ branchObjectId, start, end } = {}) => {
  const match = { isDeleted: false, refundShortfall: { $gt: 0 } };
  if (branchObjectId) match.branchId = branchObjectId;
  if (start && end) match.createdAt = { $gte: start, $lte: end };
  const docs = await PurchaseReturn.find(match)
    .select("purchaseReturnNumber purchaseId purchaseNumber vendorSnapshot.name branchId branchName createdAt returnAmount cashRefundable refundAmount refundShortfall reason processStatus items.productName items.serialNumber items.batchNumber items.quantity items.isSerialized items.lineReturnAmount")
    .sort({ createdAt: 1 })
    .lean();
  return docs.map((d) => ({
    ...(() => {
      const split = splitShortfallByType(d.refundShortfall, d.items);
      return { stockLossSerialized: split.serialized, stockLossNonSerialized: split.nonSerialized };
    })(),
    type: "VENDOR_RETURN_LOSS",
    id: d._id,
    date: d.createdAt,
    purchaseReturnNumber: d.purchaseReturnNumber || "",
    purchaseId: d.purchaseId,
    purchaseNumber: d.purchaseNumber || "",
    vendorName: d.vendorSnapshot?.name || "",
    branchName: d.branchName || "",
    items: (d.items || []).map((it) => ({ productName: it.productName || "", serialNumber: it.serialNumber || "", batchNumber: it.batchNumber || "", quantity: it.quantity || 0 })),
    reason: d.reason || "",
    processStatus: d.processStatus || null,
    returnValue: round2(d.returnAmount || 0),
    paidForGoods: round2(d.cashRefundable || 0),
    refunded: round2(d.refundAmount || 0),
    stockLoss: round2(d.refundShortfall || 0),
  }));
};

export const sumVendorReturnLoss = (rows) => round2((rows || []).reduce((t, r) => t + (r.stockLoss || 0), 0));
