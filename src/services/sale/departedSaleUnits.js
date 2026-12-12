// services/sale/departedSaleUnits.js
//
// Units that have LEFT a sale after it was made. Sale.items[] is a frozen
// snapshot (returns / exchanges never remove a line), so whether a unit is
// still with the customer is answered by the after-sale collections:
//
//   SaleReturn            items[].productSerialId   (saleId)
//   SaleExchange          oldItem.productSerialId   (saleId)
//   SaleShowroomExchange  productSerialId           (originalSaleId) - "Replacement"
//
// Returns a Set of unitKey(saleId, productSerialId). Used to stop a returned /
// exchanged unit's complimentary accessories from showing as still owed.
import SaleReturn from "../../models/SaleReturn.modal.js";
import SaleExchange from "../../models/SaleExchange.modal.js";
import SaleShowroomExchange from "../../models/SaleShowroomExchange.modal.js";
import { unitKey } from "./complimentaryPending.js";

export const loadDepartedUnitKeys = async (saleIds = [], { session = null } = {}) => {
    const keys = new Set();
    if (!saleIds.length) return keys;

    const withSession = (q) => (session ? q.session(session) : q);
    const [returns, exchanges, replacements] = await Promise.all([
        withSession(SaleReturn.find({ isDeleted: false, saleId: { $in: saleIds } }).select("saleId items.productSerialId").lean()),
        withSession(SaleExchange.find({ isDeleted: false, saleId: { $in: saleIds } }).select("saleId oldItem.productSerialId").lean()),
        withSession(SaleShowroomExchange.find({ isDeleted: false, originalSaleId: { $in: saleIds } }).select("originalSaleId productSerialId").lean()),
    ]);

    for (const r of returns) {
        for (const it of r.items || []) if (it.productSerialId) keys.add(unitKey(r.saleId, it.productSerialId));
    }
    for (const x of exchanges) {
        if (x.oldItem?.productSerialId) keys.add(unitKey(x.saleId, x.oldItem.productSerialId));
    }
    for (const x of replacements) {
        if (x.productSerialId) keys.add(unitKey(x.originalSaleId, x.productSerialId));
    }
    return keys;
};
