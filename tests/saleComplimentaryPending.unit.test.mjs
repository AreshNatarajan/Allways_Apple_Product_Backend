// Unit tests for services/sale/complimentaryPending.js (pure helpers - no database).
//   npm run test:complimentary-pending-unit
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const here = path.dirname(fileURLToPath(import.meta.url));
const C = await import(pathToFileURL(path.resolve(here, "..", "src", "services", "sale", "complimentaryPending.js")).href);

const none = () => Object.fromEntries(C.COMPLIMENTARY_KEYS.map((k) => [k, false]));
const line = (given = {}, pending = {}, extra = {}) => ({
    isSerialized: true, productSerialId: "64b000000000000000000001", serialNumber: "SN1", productName: "MacBook", modelNumber: "M1",
    complimentary: { ...none(), ...given }, complimentaryPending: { ...none(), ...pending }, ...extra,
});

test("seven accessory keys, all labelled", () => {
    assert.deepEqual(C.COMPLIMENTARY_KEYS, ["bag", "hub", "msOffice", "case", "temperGlass", "cable", "adapter"]);
    for (const k of C.COMPLIMENTARY_KEYS) assert.ok(C.COMPLIMENTARY_LABELS[k]);
});

test("sanitizePendingFlags: only explicit boolean true counts, given wins, missing -> all false", () => {
    assert.deepEqual(C.sanitizePendingFlags(undefined, undefined), none());
    assert.deepEqual(C.sanitizePendingFlags({ bag: "true", hub: 1, case: "yes" }, {}), none());
    assert.deepEqual(C.sanitizePendingFlags({ bag: true, hub: true }, { hub: true }), { ...none(), bag: true });
    assert.deepEqual(C.sanitizePendingFlags({ bag: true, unknownKey: true }, {}), { ...none(), bag: true });
});

test("pendingKeysOfLine: unchecked given box alone is NOT pending", () => {
    assert.deepEqual(C.pendingKeysOfLine(line()), []);
    assert.deepEqual(C.pendingKeysOfLine(line({ bag: false })), []);
});

test("pendingKeysOfLine: explicit pending and not given", () => {
    assert.deepEqual(C.pendingKeysOfLine(line({}, { bag: true, case: true })), ["bag", "case"]);
    assert.deepEqual(C.pendingKeysOfLine(line({ bag: true }, { bag: true, case: true })), ["case"], "given (e.g. via Sale Edit) clears pending");
    assert.deepEqual(C.pendingKeysOfLine(line({}, { bag: true, case: true }), "case"), ["case"]);
    assert.deepEqual(C.pendingKeysOfLine(line({}, { bag: true }), "hub"), []);
});

test("pendingKeysOfLine: legacy line without complimentaryPending, and non-serialized lines, are never pending", () => {
    assert.deepEqual(C.pendingKeysOfLine({ isSerialized: true, complimentary: { bag: false } }), []);
    assert.deepEqual(C.pendingKeysOfLine({ isSerialized: false, complimentaryPending: { bag: true } }), []);
});

test("parseComplimentaryItems: ALL / empty / one key / comma list (OR) / invalid", () => {
    assert.deepEqual(C.parseComplimentaryItems(undefined), { keys: null });
    assert.deepEqual(C.parseComplimentaryItems("ALL"), { keys: null });
    assert.deepEqual(C.parseComplimentaryItems(" , "), { keys: null });
    assert.deepEqual(C.parseComplimentaryItems("bag"), { keys: ["bag"] });
    assert.deepEqual(C.parseComplimentaryItems("bag, hub,bag"), { keys: ["bag", "hub"] });
    assert.match(C.parseComplimentaryItems("bag,laptop").error, /Invalid complimentaryItem: laptop/);
    assert.match(C.parseComplimentaryItems("ALL,bag").error, /Invalid complimentaryItem: ALL/);
});

test("several keys are OR-ed", () => {
    assert.deepEqual(C.pendingKeysOfLine(line({}, { bag: true, case: true }), ["hub", "case"]), ["case"]);
    assert.deepEqual(C.pendingKeysOfLine(line({}, { bag: true }), ["hub", "case"]), []);
    assert.equal(C.pendingLineElemMatch(["hub", "case"]).$or.length, 2);
});

test("pendingLineElemMatch mirrors pendingKeysOfLine", () => {
    assert.deepEqual(C.pendingLineElemMatch("bag"), {
        isSerialized: true,
        $or: [{ "complimentaryPending.bag": true, "complimentary.bag": { $ne: true } }],
    });
    assert.equal(C.pendingLineElemMatch().$or.length, 7);
});

test("pendingComplimentaryOfSale skips departed units and handles populated productSerialId", () => {
    const sale = {
        _id: "64a000000000000000000001",
        items: [
            line({}, { bag: true }),
            line({}, { hub: true }, { productSerialId: { _id: "64b000000000000000000002", serialNumber: "SN2" }, serialNumber: undefined }),
            line({}, {}, { productSerialId: "64b000000000000000000003" }),
        ],
    };
    const all = C.pendingComplimentaryOfSale(sale);
    assert.equal(all.length, 2);
    assert.deepEqual(all[0].pendingItems, ["bag"]);
    assert.deepEqual(all[0].pendingLabels, ["Bag"]);
    assert.equal(all[1].serialNumber, "SN2");
    const departed = new Set([C.unitKey(sale._id, "64b000000000000000000001")]);
    const remaining = C.pendingComplimentaryOfSale(sale, departed);
    assert.deepEqual(remaining.map((r) => r.productSerialId), ["64b000000000000000000002"]);
    assert.deepEqual(C.pendingComplimentaryOfSale(sale, new Set(), "hub").map((r) => r.pendingItems), [["hub"]]);
});

test("parseComplimentaryStatusChange validation", () => {
    assert.match(C.parseComplimentaryStatusChange({}).error, /Nothing to update/);
    assert.match(C.parseComplimentaryStatusChange({ given: "bag" }).error, /must be an array/);
    assert.match(C.parseComplimentaryStatusChange({ given: ["bags"] }).error, /Unknown complimentary item/);
    assert.match(C.parseComplimentaryStatusChange({ given: ["bag"], pending: ["bag"] }).error, /cannot be both/);
    assert.deepEqual(C.parseComplimentaryStatusChange({ given: ["bag", "bag"], pending: ["hub"] }), { given: ["bag"], pending: ["hub"], notApplicable: [] });
});

test("applyComplimentaryStatusChange transitions; untouched keys keep their values", () => {
    const before = line({ cable: true }, { bag: true, hub: true });
    const r = C.applyComplimentaryStatusChange(before, { given: ["bag"], pending: ["case"], notApplicable: ["hub"] });
    assert.deepEqual(r.complimentary, { ...none(), bag: true, cable: true });
    assert.deepEqual(r.complimentaryPending, { ...none(), case: true });
    // pending on something that was recorded as given un-gives it
    const r2 = C.applyComplimentaryStatusChange(line({ adapter: true }), { pending: ["adapter"] });
    assert.equal(r2.complimentary.adapter, false);
    assert.equal(r2.complimentaryPending.adapter, true);
    // legacy line (no complimentaryPending at all)
    const r3 = C.applyComplimentaryStatusChange({ complimentary: { bag: true } }, { pending: ["hub"] });
    assert.deepEqual(r3.complimentary, { ...none(), bag: true });
    assert.deepEqual(r3.complimentaryPending, { ...none(), hub: true });
});

test("GIVEN: givenLineElemMatch / givenKeysOfLine read only complimentary === true", () => {
    assert.deepEqual(C.givenLineElemMatch("bag"), { isSerialized: true, $or: [{ "complimentary.bag": true }] });
    assert.deepEqual(C.givenLineElemMatch(["bag", "hub"]).$or, [{ "complimentary.bag": true }, { "complimentary.hub": true }]);
    assert.equal(C.givenLineElemMatch().$or.length, 7);
    assert.deepEqual(C.givenKeysOfLine(line({ bag: true, hub: true })), ["bag", "hub"]);
    assert.deepEqual(C.givenKeysOfLine(line({}, { bag: true })), [], "pending flags are ignored");
    assert.deepEqual(C.givenKeysOfLine({ isSerialized: true }), [], "complimentary field missing");
    assert.deepEqual(C.givenKeysOfLine({ isSerialized: false, complimentary: { bag: true } }), [], "non-serialized ignored");
    assert.deepEqual(C.givenKeysOfLine(line({ bag: "true" })), [], "only real true");
});

test("GIVEN: saleHasGivenUnit skips departed units", () => {
    const sale = { _id: "64a000000000000000000009", items: [line({ bag: true }), line({ hub: true }, {}, { productSerialId: "64b000000000000000000002" })] };
    assert.equal(C.saleHasGivenUnit(sale, new Set(), "bag"), true);
    assert.equal(C.saleHasGivenUnit(sale, new Set([C.unitKey(sale._id, "64b000000000000000000001")]), "bag"), false);
    assert.equal(C.saleHasGivenUnit(sale, new Set([C.unitKey(sale._id, "64b000000000000000000001")]), ["bag", "hub"]), true);
});

test("NOT GIVEN: only an explicit false counts; missing values are unknown", () => {
    assert.deepEqual(C.notGivenLineElemMatch("bag"), { isSerialized: true, $or: [{ "complimentary.bag": false }] });
    assert.equal(C.notGivenLineElemMatch(["bag", "hub"]).$or.length, 2);
    assert.deepEqual(C.notGivenKeysOfLine(line({ bag: true })), ["hub", "msOffice", "case", "temperGlass", "cable", "adapter"]);
    assert.deepEqual(C.notGivenKeysOfLine(line({}), ["bag", "hub"]), ["bag", "hub"]);
    assert.deepEqual(C.notGivenKeysOfLine({ isSerialized: true }), [], "no complimentary field = unknown");
    assert.deepEqual(C.notGivenKeysOfLine({ isSerialized: true, complimentary: { bag: true, hub: true, msOffice: false, case: false } }, ["adapter", "msOffice"]), ["msOffice"], "missing key = unknown");
    assert.deepEqual(C.notGivenKeysOfLine({ isSerialized: false, complimentary: { bag: false } }), [], "non-serialized ignored");
    assert.deepEqual(C.notGivenKeysOfLine(line({ bag: true }, { bag: false }), "bag"), [], "pending flags ignored");
    const sale = { _id: "64a000000000000000000009", items: [line({}), line({ bag: true }, {}, { productSerialId: "64b000000000000000000002" })] };
    assert.equal(C.saleHasNotGivenUnit(sale, new Set(), "bag"), true);
    assert.equal(C.saleHasNotGivenUnit(sale, new Set([C.unitKey(sale._id, "64b000000000000000000001")]), "bag"), false);
});

test("describeComplimentaryStatus", () => {
    assert.equal(C.describeComplimentaryStatus(none(), none()), "None");
    assert.equal(C.describeComplimentaryStatus({ bag: true, hub: true }, { case: true, bag: true }), "Given: Bag, Hub · Pending: Case");
});
