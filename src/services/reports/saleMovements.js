// services/reports/saleMovements.js
//
// Sale Details (P&L) helpers: the real money movements recorded against a
// sale, plus the stored photo / condition note of a unit. Pure functions -
// every value is read as stored, nothing is recalculated or estimated.
//
// A "movement" is one stored payment/refund entry:
//   { direction: "IN" | "OUT", source, method, amount, date, notes, cardCharge }
// IN  = money received from the customer, OUT = money paid back to them.
// Sources (each a real stored record):
//   SALE_PAYMENT         Sale.paymentDetails[]                  IN
//   SALE_RETURN_REFUND   SaleReturn.refundDetails[]             OUT
//   EXCHANGE_SETTLEMENT  SaleExchange.settlementDetails[]       IN when CUSTOMER_PAYS, OUT when COMPANY_REFUNDS
//   TRADE_IN_SETTLEMENT  SaleTradeIn.settlementDetails[]        OUT (company refund only)
//   SALE_EXCHANGE_REFUND Sale.tradeInRefundDetails[]            OUT (Sale Create Exchange,
//                        showroom paid the customer the difference)

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const entry = (direction, source, method, amount, date, notes, cardCharge = 0) => ({
  direction,
  source,
  method: method || "",
  amount: round2(amount || 0),
  date: date || null,
  notes: notes || "",
  cardCharge: round2(cardCharge || 0),
});

export const movementsFromSalePayments = (paymentDetails) =>
  (paymentDetails || []).map((p) => entry("IN", "SALE_PAYMENT", p.paymentMethod, p.amount, p.paymentDate, p.notes, p.cardCharge));

export const movementsFromReturn = (doc) =>
  (doc?.refundDetails || []).map((p) => entry("OUT", "SALE_RETURN_REFUND", p.refundMethod, p.amount, p.refundDate, p.notes));

export const movementsFromExchange = (doc) => {
  const direction = doc?.settlementType === "CUSTOMER_PAYS" ? "IN" : doc?.settlementType === "COMPANY_REFUNDS" ? "OUT" : null;
  if (!direction) return [];
  return (doc.settlementDetails || []).map((p) => entry(direction, "EXCHANGE_SETTLEMENT", p.method, p.amount, p.date, p.notes));
};

export const movementsFromSaleExchangeRefund = (refundDetails) =>
  (refundDetails || []).map((p) => entry("OUT", "SALE_EXCHANGE_REFUND", p.method, p.amount, p.date, p.notes));

export const movementsFromTradeIn = (doc) =>
  (doc?.settlementDetails || []).map((p) => entry("OUT", "TRADE_IN_SETTLEMENT", p.method, p.amount, p.date, p.notes));

// Oldest first; entries without a date keep their recorded order at the end.
export const sortMovements = (list) =>
  list
    .map((m, i) => ({ m, i, t: m.date ? new Date(m.date).getTime() : Infinity }))
    .sort((a, b) => (a.t === b.t ? a.i - b.i : a.t - b.t))
    .map((x) => x.m);

// First photo of a serialized unit by its explicit 1-based `position`.
export const serialCoverImage = (serial) => {
  const imgs = (serial?.images || []).filter((x) => x && x.url);
  if (!imgs.length) return "";
  return [...imgs].sort((a, b) => (a.position || 1) - (b.position || 1))[0].url;
};

// The unit's own condition/cosmetic note (ProductSerial.description main + second).
export const serialConditionNote = (serial) =>
  [serial?.description?.main, serial?.description?.second]
    .map((s) => String(s || "").trim())
    .filter(Boolean)
    .join(" · ");
