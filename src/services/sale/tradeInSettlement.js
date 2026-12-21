// services/sale/tradeInSettlement.js
//
// Exchange (trade-in) settlement - who pays whom, and by how much, when a
// customer's own product is traded in against a showroom sale.
//
//   difference = sale amount (Sale.totalAmount) - trade-in value
//   > 0  CUSTOMER_PAYS  the customer pays the showroom the difference
//   < 0  SHOWROOM_PAYS  the showroom pays (refunds) the customer the difference
//   = 0  SETTLED        nothing more to pay either way
//
// Used at Sale Create for an Exchange (Type 1 trade-in) only. A
// Replacement (our own sold unit coming back - exchangeKind SHOWROOM_UNIT)
// keeps its own rules in createSale.controller.js and never reaches the
// SHOWROOM_PAYS path.
//
// validateRefundSettlementDetails() is the refund-entry validation the
// post-sale trade-in (createSaleTradeIn.controller.js) already used,
// moved here unchanged so Sale Create applies the exact same rules. Each
// caller passes its own messages.

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

export const SETTLEMENT_DIRECTIONS = ["CUSTOMER_PAYS", "SHOWROOM_PAYS", "SETTLED"];

/**
 * @returns {{ direction, difference, customerPays, showroomPays }}
 *   customerPays - what the customer owes the showroom (0 unless CUSTOMER_PAYS)
 *   showroomPays - what the showroom owes the customer (0 unless SHOWROOM_PAYS)
 */
export const computeTradeInSettlement = (saleAmount, tradeInValue) => {
    const difference = round2((Number(saleAmount) || 0) - (Number(tradeInValue) || 0));
    if (difference > 0) return { direction: "CUSTOMER_PAYS", difference, customerPays: difference, showroomPays: 0 };
    if (difference < 0) return { direction: "SHOWROOM_PAYS", difference, customerPays: 0, showroomPays: round2(-difference) };
    return { direction: "SETTLED", difference: 0, customerPays: 0, showroomPays: 0 };
};

// Messages of the post-sale trade-in, kept word for word.
export const POST_SALE_REFUND_MESSAGES = {
    notNeeded: () => "No refund settlement is needed when the trade-in doesn't exceed the pending amount",
    required: () => "Refund details are required since the trade-in value exceeds the pending amount",
    badAmount: () => "Each refund entry needs an amount greater than 0",
    mismatch: (sum, expected) => `Refund total (${sum}) must exactly match the overage amount (${expected})`,
};

export const SALE_CREATE_REFUND_MESSAGES = {
    notNeeded: () => "No refund is needed: the showroom does not owe the customer anything on this sale",
    required: (expected) => `Refund details are required: the showroom pays the customer ${expected}`,
    badAmount: () => "Each refund entry needs an amount greater than 0",
    mismatch: (sum, expected) => `Refund total (${sum}) must exactly match the amount the showroom pays the customer (${expected})`,
};

/**
 * Validates the refund entries for a refund of exactly `refundAmount`
 * (0 = no refund allowed). Never trusts a client-supplied handler: every
 * entry is stamped with the authenticated user.
 * @returns {{ details: object[] } | { error: string }}
 */
export const validateRefundSettlementDetails = ({ settlementDetails, refundAmount, user, messages = POST_SALE_REFUND_MESSAGES }) => {
    const expected = round2(refundAmount);
    const list = Array.isArray(settlementDetails) ? settlementDetails : [];
    if (expected <= 0) {
        if (list.length > 0) return { error: messages.notNeeded() };
        return { details: [] };
    }
    if (list.length === 0) return { error: messages.required(expected) };

    const details = [];
    for (const s of list) {
        const amount = Number(s?.amount);
        if (!amount || amount <= 0) return { error: messages.badAmount() };
        details.push({
            amount,
            date: s.date ? new Date(s.date) : new Date(),
            method: s.method || "CASH",
            notes: s.notes || "",
            attachments: Array.isArray(s.attachments)
                ? s.attachments
                    .filter((a) => a && typeof a.url === "string" && a.url.trim())
                    .map((a) => ({
                        url: a.url.trim(),
                        key: typeof a.key === "string" ? a.key.trim() : null,
                        name: typeof a.name === "string" ? a.name.trim().slice(0, 200) : "",
                    }))
                : [],
            handledBy: {
                userId: user._id,
                name: user.name || "",
                role: user.role || "",
            },
        });
    }
    const sum = round2(details.reduce((t, s) => t + s.amount, 0));
    if (sum !== expected) return { error: messages.mismatch(sum, expected) };
    return { details };
};
