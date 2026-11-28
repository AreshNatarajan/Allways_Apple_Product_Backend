// services/sale/tradeInItc.js
//
// NO INPUT TAX CREDIT ON CUSTOMER EXCHANGE (TRADE-IN) STOCK.
//
// Business GST rule (non-serialized products only): input tax credit (ITC)
// comes from a vendor's GST invoice at purchase; output GST is charged at
// sale at the Global Settings standard rate. A customer handing us their
// own goods in an exchange gives no GST invoice, so that stock carries NO
// ITC - ever.
//
// Before 23 Nov 2026 the trade-in screens saved non-serialized trade-in
// items with a default 18% purchase GST, so older trade-in batches (and
// sales already made from them) carry a purchase GST that was never paid.
// Stored records are not rewritten; instead:
//   - new trade-ins save 0% (tradeInProcessor.service.js)
//   - selling from a trade-in batch takes 0% ITC (isCustomerExchangeBatch,
//     used by createSale / updateSale)
//   - the P&L ignores ITC stored on sale lines sold from a trade-in batch
//     (fetchExchangeItcBySale / EXCHANGE_BATCH_FLAG_STAGES)
// A batch is recognised by its Batch record's `source` (copied from the
// Purchase at creation). A transferred batch keeps the same Batch id, so
// this holds after a branch transfer too.
import Batch from "../../models/Batch.modal.js";
import Sale from "../../models/Sale.modal.js";

export const CUSTOMER_EXCHANGE = "CUSTOMER_EXCHANGE";

// True when this BatchStock's stock came from a customer exchange.
export const isCustomerExchangeBatch = async (batchStock, session = null) => {
  if (!batchStock) return false;
  if (batchStock.source === CUSTOMER_EXCHANGE) return true;
  if (!batchStock.batchId) return false;
  const batch = await Batch.findById(batchStock.batchId).select("source").session(session).lean();
  return batch?.source === CUSTOMER_EXCHANGE;
};

// Purchase GST % to use as ITC when selling from this BatchStock.
export const itcPercentForBatchStock = async (batchStock, session = null) =>
  (await isCustomerExchangeBatch(batchStock, session)) ? 0 : Number(batchStock?.purchaseGstPercent) || 0;

// Aggregation stages (after `$unwind: "$items"`) that add
// `items.fromCustomerExchange` - true for a non-serialized line sold from a
// customer-exchange batch.
export const EXCHANGE_BATCH_FLAG_STAGES = [
  { $lookup: { from: "batches", localField: "items.batchId", foreignField: "_id", as: "__exchangeBatch" } },
  {
    $addFields: {
      "items.fromCustomerExchange": {
        $and: [
          { $eq: ["$items.isSerialized", false] },
          { $eq: [{ $first: "$__exchangeBatch.source" }, CUSTOMER_EXCHANGE] },
        ],
      },
    },
  },
  { $project: { __exchangeBatch: 0 } },
];

// Sale id -> purchase GST stored on that sale's lines sold from a
// customer-exchange batch (ITC that was never paid). P&L subtracts it from
// the sale's input GST credit. Only sales that actually have such ITC are
// returned.
export const fetchExchangeItcBySale = async (match) => {
  const rows = await Sale.aggregate([
    { $match: match },
    { $unwind: "$items" },
    { $match: { "items.isSerialized": false, "items.purchaseGstAmount": { $gt: 0 } } },
    ...EXCHANGE_BATCH_FLAG_STAGES,
    { $match: { "items.fromCustomerExchange": true } },
    { $group: { _id: "$_id", amount: { $sum: "$items.purchaseGstAmount" } } },
  ]);
  return new Map(rows.map((r) => [String(r._id), Number(r.amount) || 0]));
};
