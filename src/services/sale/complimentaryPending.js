// services/sale/complimentaryPending.js
//
// Complimentary accessories on a serialized Sale line are tracked as two
// independent per-accessory flags:
//
//   items[].complimentary        - GIVEN to the customer (existing field,
//                                  meaning unchanged - Sale Return / Exchange
//                                  / P&L / Sale Edit all keep reading it)
//   items[].complimentaryPending - EXPLICITLY marked as owed to the customer
//                                  but not yet handed over (added later -
//                                  default false, so no old sale is pending)
//
// An accessory is pending only when it was explicitly marked pending AND it
// has not been given. An unchecked "given" box on its own never means
// pending (it can just as well mean "not part of this deal").
//
// Pure helpers only - no database access here.

export const COMPLIMENTARY_KEYS = ["bag", "hub", "msOffice", "case", "temperGlass", "cable", "adapter"];

export const COMPLIMENTARY_LABELS = {
    bag: "Bag",
    hub: "Hub",
    msOffice: "MS Office",
    case: "Case",
    temperGlass: "Tempered Glass",
    cable: "Cable",
    adapter: "Adapter",
};

export const isComplimentaryKey = (key) => COMPLIMENTARY_KEYS.includes(key);

// `only` = null (every accessory), one key, or an array of keys (OR).
const keysOf = (only) => (!only ? COMPLIMENTARY_KEYS : Array.isArray(only) ? only : [only]);

// complimentaryItem query value -> { keys } or { error }. Accepts "ALL" /
// empty (= every accessory, keys null), one key ("bag") or a comma list
// ("bag,hub" = OR). Duplicates and blanks are dropped.
export const parseComplimentaryItems = (value) => {
    if (value === undefined || value === null) return { keys: null };
    const parts = [...new Set(String(value).split(",").map((s) => s.trim()).filter(Boolean))];
    if (parts.length === 0 || (parts.length === 1 && parts[0] === "ALL")) return { keys: null };
    const bad = parts.filter((k) => !isComplimentaryKey(k));
    if (bad.length) return { error: `Invalid complimentaryItem: ${bad.join(", ")}. Allowed: ALL, or one or more (comma-separated) of ${COMPLIMENTARY_KEYS.join(", ")}` };
    return { keys: parts };
};

// Pending flags as stored on a new sale line. Only a real boolean `true`
// counts as "marked pending" (a string "true" / 1 / "yes" does not), and an
// accessory that is also being recorded as given is never stored as pending.
// `given` is read with the same truthiness createSale already uses for the
// complimentary (given) flags, so the two can never disagree.
export const sanitizePendingFlags = (pending, given) =>
    Object.fromEntries(COMPLIMENTARY_KEYS.map((k) => [k, pending?.[k] === true && !given?.[k]]));

// Accessories of one sale line that are still owed to the customer.
// Serialized lines only - complimentary items are never tracked on a
// non-serialized line.
export const pendingKeysOfLine = (line, onlyKey = null) => {
    if (!line || !line.isSerialized) return [];
    const keys = keysOf(onlyKey);
    return keys.filter((k) => line.complimentaryPending?.[k] === true && line.complimentary?.[k] !== true);
};

// $elemMatch body for "this sale line has at least one pending accessory"
// (optionally only some accessories - OR). Mirrors pendingKeysOfLine exactly.
export const pendingLineElemMatch = (onlyKey = null) => {
    const keys = keysOf(onlyKey);
    return {
        isSerialized: true,
        $or: keys.map((k) => ({ [`complimentaryPending.${k}`]: true, [`complimentary.${k}`]: { $ne: true } })),
    };
};

// ---------------------------------------------------------------
// GIVEN - the Sales List "Complimentary Given" filter. Source of truth is
// items[].complimentary (the Sale Detail checkboxes): an accessory counts
// only when complimentary.<key> === true on a serialized line.
// complimentaryPending is never read here.
// ---------------------------------------------------------------

// $elemMatch body: a serialized line with at least one of `only` given (OR).
export const givenLineElemMatch = (onlyKey = null) => ({
    isSerialized: true,
    $or: keysOf(onlyKey).map((k) => ({ [`complimentary.${k}`]: true })),
});

// Accessories of one line that were given (serialized lines only).
export const givenKeysOfLine = (line, onlyKey = null) => {
    if (!line || !line.isSerialized) return [];
    return keysOf(onlyKey).filter((k) => line.complimentary?.[k] === true);
};

// True when the sale still holds at least one unit (not returned /
// exchanged - see departedSaleUnits.js) with one of `onlyKey` given.
export const saleHasGivenUnit = (sale, departedUnitKeys = new Set(), onlyKey = null) =>
    (sale?.items || []).some((line) => {
        const serialId = line.productSerialId?._id || line.productSerialId;
        if (!serialId || departedUnitKeys.has(unitKey(sale._id, serialId))) return false;
        return givenKeysOfLine(line, onlyKey).length > 0;
    });

// ---------------------------------------------------------------
// NOT GIVEN - the Sales List "Complimentary Not Given" filter, also from
// items[].complimentary only. An accessory is NOT GIVEN only when it is
// stored as an explicit `false` (Sale Entry always saves all 7 flags, and
// Sale.modal.js documents an unchecked box as "still owed"). A MISSING
// value is unknown and never matches: sales made before complimentary
// tracking existed (no `complimentary` at all, before 2026-08-21) and the
// three accessories added later (temperGlass / cable / adapter, before
// 2026-09-16) were simply not recorded.
// ---------------------------------------------------------------

// $elemMatch body: a serialized line with at least one of `only` stored as
// false (OR). `{ field: false }` never matches a missing field.
export const notGivenLineElemMatch = (onlyKey = null) => ({
    isSerialized: true,
    $or: keysOf(onlyKey).map((k) => ({ [`complimentary.${k}`]: false })),
});

// Accessories of one line explicitly recorded as not given.
export const notGivenKeysOfLine = (line, onlyKey = null) => {
    if (!line || !line.isSerialized) return [];
    return keysOf(onlyKey).filter((k) => line.complimentary?.[k] === false);
};

// True when the sale still holds (not returned / exchanged) at least one
// unit with one of `onlyKey` explicitly not given.
export const saleHasNotGivenUnit = (sale, departedUnitKeys = new Set(), onlyKey = null) =>
    (sale?.items || []).some((line) => {
        const serialId = line.productSerialId?._id || line.productSerialId;
        if (!serialId || departedUnitKeys.has(unitKey(sale._id, serialId))) return false;
        return notGivenKeysOfLine(line, onlyKey).length > 0;
    });

// "saleId:productSerialId" - identifies one unit on one sale.
export const unitKey = (saleId, productSerialId) => `${String(saleId)}:${String(productSerialId)}`;

// Pending accessories of every still-held unit on a sale. `departedUnitKeys`
// is the set of unitKey()s that have left the sale through a Sale Return,
// Exchange or Replacement - their accessories are no longer owed.
export const pendingComplimentaryOfSale = (sale, departedUnitKeys = new Set(), onlyKey = null) => {
    const out = [];
    for (const line of sale?.items || []) {
        const serialId = line.productSerialId?._id || line.productSerialId;
        if (!serialId) continue;
        if (departedUnitKeys.has(unitKey(sale._id, serialId))) continue;
        const pendingItems = pendingKeysOfLine(line, onlyKey);
        if (pendingItems.length === 0) continue;
        out.push({
            productSerialId: String(serialId),
            serialNumber: line.serialNumber || line.productSerialId?.serialNumber || "",
            productName: line.productName || "",
            modelNumber: line.modelNumber || "",
            pendingItems,
            pendingLabels: pendingItems.map((k) => COMPLIMENTARY_LABELS[k]),
        });
    }
    return out;
};

// Validates the PATCH body's key lists. Returns { error } or { given,
// pending, notApplicable } with duplicates removed.
export const parseComplimentaryStatusChange = ({ given, pending, notApplicable } = {}) => {
    const lists = { given, pending, notApplicable };
    const out = {};
    for (const [name, value] of Object.entries(lists)) {
        if (value === undefined || value === null) { out[name] = []; continue; }
        if (!Array.isArray(value)) return { error: `${name} must be an array of accessory keys` };
        const bad = value.filter((k) => !isComplimentaryKey(k));
        if (bad.length) return { error: `Unknown complimentary item(s) in ${name}: ${bad.join(", ")}. Allowed: ${COMPLIMENTARY_KEYS.join(", ")}` };
        out[name] = [...new Set(value)];
    }
    const seen = new Map();
    for (const [name, keys] of Object.entries(out)) {
        for (const k of keys) {
            if (seen.has(k)) return { error: `${COMPLIMENTARY_LABELS[k]} cannot be both ${seen.get(k)} and ${name}` };
            seen.set(k, name);
        }
    }
    if (seen.size === 0) return { error: "Nothing to update - send at least one accessory in given, pending or notApplicable" };
    return out;
};

// New { complimentary, complimentaryPending } for a line after a status
// change. given -> given (and not pending); pending -> pending (and not
// given); notApplicable -> neither. Keys not mentioned keep their values.
export const applyComplimentaryStatusChange = (line, { given = [], pending = [], notApplicable = [] }) => {
    const complimentary = Object.fromEntries(COMPLIMENTARY_KEYS.map((k) => [k, !!line?.complimentary?.[k]]));
    const complimentaryPending = Object.fromEntries(COMPLIMENTARY_KEYS.map((k) => [k, line?.complimentaryPending?.[k] === true]));
    for (const k of given) { complimentary[k] = true; complimentaryPending[k] = false; }
    for (const k of pending) { complimentary[k] = false; complimentaryPending[k] = true; }
    for (const k of notApplicable) { complimentary[k] = false; complimentaryPending[k] = false; }
    return { complimentary, complimentaryPending };
};

// Human-readable summary for SaleEditHistory, e.g.
// "Given: Bag, Hub · Pending: Case" / "None".
export const describeComplimentaryStatus = (complimentary, complimentaryPending) => {
    const given = COMPLIMENTARY_KEYS.filter((k) => complimentary?.[k]).map((k) => COMPLIMENTARY_LABELS[k]);
    const pending = COMPLIMENTARY_KEYS.filter((k) => complimentaryPending?.[k] === true && !complimentary?.[k]).map((k) => COMPLIMENTARY_LABELS[k]);
    const parts = [];
    if (given.length) parts.push(`Given: ${given.join(", ")}`);
    if (pending.length) parts.push(`Pending: ${pending.join(", ")}`);
    return parts.length ? parts.join(" · ") : "None";
};
