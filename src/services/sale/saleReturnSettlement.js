// services/sale/saleReturnSettlement.js
//
// The money side of a customer Sale Return, kept in one place so the
// return controller, the refund-installment controller and the tests all
// use the same rules. Pure functions only - no database access.
//
//   Original Return Value   value of the goods coming back at the price the
//                           customer was charged (Σ items[].lineRefundAmount:
//                           the sale line's after-discount amount, GST
//                           included for new stock, prorated per unit)
//   Return Deduction        an amount staff choose to keep back from that
//                           value - ONLY on a return more than
//                           RETURN_PERIOD_DAYS after the sale, and only when
//                           staff explicitly choose to (the period alone
//                           never deducts anything)
//   Final Refundable        Original Return Value - Return Deduction: what
//                           the customer is owed back for the goods
//   Sale balance offset     the part of Final Refundable that simply cancels
//                           what the customer still owes on the sale (an
//                           unpaid / part-paid sale) - never paid out as cash
//   Cash refundable         Final Refundable - offset: the most that can be
//                           paid back in cash/UPI/... (in one go or in
//                           installments)
//   Refund paid             Σ refundDetails[].amount (SaleReturn.refundAmount)
//   Refund payable          Cash refundable - Refund paid: still owed to the
//                           customer (a real unpaid refund, not a deduction)

import { istDayKey } from "../reports/istDate.js";

// Fallback only - the real period is Global Settings
// (GstConfig.salesReturn.returnPeriodDays, SUPER_ADMIN-managed).
export const RETURN_PERIOD_DAYS = 15;

// The configured return period, falling back to the default.
export const resolveReturnPeriodDays = (config) => {
  const n = Number(config?.salesReturn?.returnPeriodDays);
  return Number.isInteger(n) && n >= 0 ? n : RETURN_PERIOD_DAYS;
};

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Whole IST calendar days from the sale date to the return date
// (sold 1 Nov, returned 16 Nov = 15 days). Never negative.
export const istDaysSinceSale = (saleDate, returnDate = new Date()) => {
  if (!saleDate) return 0;
  const toDayNumber = (d) => {
    const [y, m, day] = istDayKey(d).split("-").map(Number);
    return Date.UTC(y, m - 1, day) / 86400000;
  };
  return Math.max(0, Math.round(toDayNumber(returnDate) - toDayNumber(saleDate)));
};

// A Return Deduction may be applied only after the return period.
export const isDeductionEligible = (daysSinceSale, periodDays = RETURN_PERIOD_DAYS) => Number(daysSinceSale) > Number(periodDays);

// Validates the staff's deduction choice against the return value and the
// sale's age. `deduction` is { apply: boolean, amount } from the request
// (absent = no deduction, the behaviour of every older client).
// Returns { error } or { deductionChoice, returnDeduction }.
export const resolveReturnDeduction = ({ deduction, returnValue, daysSinceSale, periodDays = RETURN_PERIOD_DAYS }) => {
  const eligible = isDeductionEligible(daysSinceSale, periodDays);
  const apply = deduction?.apply === true;
  const amount = round2(Number(deduction?.amount) || 0);

  if (!eligible) {
    if (apply || amount !== 0) {
      return { error: `A return deduction is only allowed after ${periodDays} days from the sale (this sale is ${daysSinceSale} day(s) old)` };
    }
    return { deductionChoice: "NOT_ELIGIBLE", returnDeduction: 0 };
  }
  if (!apply) {
    if (amount !== 0) return { error: "Choose 'Apply Return Deduction' to enter a deduction amount" };
    return { deductionChoice: "FULL_REFUND", returnDeduction: 0 };
  }
  if (!Number.isFinite(Number(deduction?.amount)) || amount < 0) {
    return { error: "Return deduction cannot be negative" };
  }
  if (amount > round2(returnValue)) {
    return { error: `Return deduction (${amount}) cannot exceed the original return value (${round2(returnValue)})` };
  }
  return { deductionChoice: "DEDUCTION", returnDeduction: amount };
};

// Splits Final Refundable into the part that cancels the customer's
// remaining balance on the sale and the part payable in cash.
//   salePending   Sale.pendingAmount (the sale document is never rewritten
//                 by a return, so it still includes earlier returns)
//   priorOffsets  Σ saleBalanceOffset of this sale's earlier returns
export const computeReturnSettlement = ({ returnValue, returnDeduction = 0, salePending = 0, priorOffsets = 0 }) => {
  const refundableAmount = round2(Math.max(0, Number(returnValue) - Number(returnDeduction || 0)));
  const remainingBalance = round2(Math.max(0, Number(salePending || 0) - Number(priorOffsets || 0)));
  const saleBalanceOffset = round2(Math.min(refundableAmount, remainingBalance));
  const cashRefundable = round2(refundableAmount - saleBalanceOffset);
  return { refundableAmount, saleBalanceOffset, cashRefundable };
};

// Refund status from what has been paid against what is payable in cash.
export const refundStatusFor = (refundPaid, cashRefundable) => {
  const paid = round2(refundPaid);
  const due = round2(cashRefundable);
  if (due <= 0) return "NONE_DUE";
  if (paid >= due) return "REFUNDED";
  return paid > 0 ? "PARTIAL" : "PENDING";
};

const ATTACHMENT_LIMIT = 200;
// One refund payment entry from a request body (shared by return creation
// and later installments). Throws a validation error via `fail`.
export const buildRefundEntry = (r, user, fail) => {
  const amount = round2(Number(r?.amount));
  if (!Number.isFinite(amount) || amount <= 0) fail("Each refund entry needs an amount greater than 0");
  const refundDate = r?.refundDate ? new Date(r.refundDate) : new Date();
  if (Number.isNaN(refundDate.getTime())) fail("Invalid refund date");
  return {
    amount,
    refundDate,
    refundMethod: r?.refundMethod || "CASH",
    notes: typeof r?.notes === "string" ? r.notes : "",
    attachments: Array.isArray(r?.attachments)
      ? r.attachments
          .filter((a) => a && typeof a.url === "string" && a.url.trim())
          .map((a) => ({
            url: a.url.trim(),
            key: typeof a.key === "string" ? a.key.trim() : null,
            name: typeof a.name === "string" ? a.name.trim().slice(0, ATTACHMENT_LIMIT) : "",
          }))
      : [],
    clientRequestId: typeof r?.clientRequestId === "string" && r.clientRequestId.trim() ? r.clientRequestId.trim().slice(0, 100) : null,
    handledBy: { userId: user?._id || null, name: user?.name || "", role: user?.role || "" },
  };
};
