// services/sale/currentSaleUnits.js
//
// Which serialized unit the customer CURRENTLY holds on a sale, and which
// record put it there - the one rule same-bill Replacement (SaleExchange,
// "Replacement" for users) uses to decide what may be replaced next, and
// what the Sale Detail page offers Replace / Return for.
//
// A unit can change hands on the same bill more than once
// (A -> B -> A -> C), so "appears in an old replacement" never means
// "permanently replaced". For one unit X on one sale, the events are:
//   issue    X given to the customer: the sale's own line (sale.items), or
//            a replacement whose newItem is X
//   consume  X taken back: a replacement whose oldItem is X, a return, or
//            a new-bill Replacement (SaleShowroomExchange) that took X
//            back from this sale
// They must strictly alternate issue, consume, issue, ... in time. X is
// held now only if the sequence ends with an issue (and ProductSerial
// says SOLD on this sale) - that last issue is X's current line.
//
// Ordering: the sale's own line comes first. Replacements made since the
// chain fields existed carry an explicit link (previousExchangeId +
// originalProductSerialId); those links are checked against the sequence.
// Older records are ordered by event time (exchangedAt / createdAt). When
// two events of the same unit share the same timestamp and no link decides
// them, or the sequence does not alternate, the history is AMBIGUOUS and
// nothing is guessed: the caller refuses the operation.
//
// Pure functions + one loader; no writes.
import SaleExchange from "../../models/SaleExchange.modal.js";
import SaleReturn from "../../models/SaleReturn.modal.js";
import SaleShowroomExchange from "../../models/SaleShowroomExchange.modal.js";

const sid = (v) => (v === null || v === undefined ? null : String(v));
const time = (d) => {
  const t = d ? new Date(d).getTime() : NaN;
  return Number.isNaN(t) ? null : t;
};
const exchangeTime = (x) => time(x.exchangedAt) ?? time(x.createdAt);
// A replacement made since the chain fields existed (always has
// originalProductSerialId; previousExchangeId null = took the sale line).
export const isLinkedExchange = (x) => !!x && x.originalProductSerialId !== undefined && x.originalProductSerialId !== null;

// Ordered event list for one unit, or { ambiguous: reason }.
export const unitEvents = (serialId, { saleItems = [], exchanges = [], returns = [], showroomOut = [] }) => {
  const X = sid(serialId);
  const events = [];
  const saleLine = saleItems.find((it) => it?.isSerialized && sid(it.productSerialId) === X);
  if (saleLine) events.push({ kind: "issue", source: "SALE_LINE", t: -Infinity, line: saleLine, exchange: null });
  for (const x of exchanges) {
    const t = exchangeTime(x);
    if (sid(x.newItem?.productSerialId) === X) events.push({ kind: "issue", source: "REPLACEMENT", t, line: x.newItem, exchange: x });
    if (sid(x.oldItem?.productSerialId) === X) events.push({ kind: "consume", source: "REPLACEMENT", t, exchange: x });
  }
  for (const r of returns) {
    for (const it of r.items || []) {
      if (it?.isSerialized && sid(it.productSerialId) === X) events.push({ kind: "consume", source: "RETURN", t: time(r.createdAt), ret: r });
    }
  }
  for (const s of showroomOut) {
    if (sid(s.productSerialId) === X) events.push({ kind: "consume", source: "SHOWROOM_EXCHANGE", t: time(s.exchangedAt) ?? time(s.createdAt), showroom: s });
  }
  if (events.some((e) => e.t === null)) return { ambiguous: "an event of this unit has no date" };
  // Same record both issuing and taking back the unit (old = new) never happens.
  events.sort((a, b) => a.t - b.t);
  for (let i = 1; i < events.length; i++) {
    if (events[i].t === events[i - 1].t) {
      // Equal times: acceptable only when an explicit link fixes the order
      // (a linked consume names the issue it took back).
      const [a, b] = [events[i - 1], events[i]];
      const linkFixes = (issue, consume) =>
        issue.kind === "issue" && consume.kind === "consume" && isLinkedExchange(consume.exchange) &&
        sid(consume.exchange.previousExchangeId) === sid(issue.exchange?._id);
      if (linkFixes(a, b)) continue;
      if (linkFixes(b, a)) { events[i - 1] = b; events[i] = a; continue; }
      return { ambiguous: "two events of this unit have the same time" };
    }
  }
  // Strict alternation, starting with an issue.
  for (let i = 0; i < events.length; i++) {
    const want = i % 2 === 0 ? "issue" : "consume";
    if (events[i].kind !== want) return { ambiguous: "the unit's history does not alternate between given and taken back" };
    // A linked replacement must have taken back exactly the issue before it.
    if (want === "consume" && events[i].source === "REPLACEMENT" && isLinkedExchange(events[i].exchange)) {
      const prev = events[i - 1];
      const expected = prev.source === "SALE_LINE" ? null : sid(prev.exchange?._id);
      if (sid(events[i].exchange.previousExchangeId) !== expected) return { ambiguous: "a replacement's link does not match the unit's history" };
    }
  }
  return { events };
};

// The chain's first unit (the sale line the chain started from).
const chainOrigin = (issue, history, depth = 0) => {
  if (issue.source === "SALE_LINE") return sid(issue.line.productSerialId);
  const x = issue.exchange;
  if (isLinkedExchange(x)) return sid(x.originalProductSerialId);
  if (depth > 200) return null;
  // Legacy record: the issue of its old unit that it took back.
  const r = unitEvents(x.oldItem?.productSerialId, history);
  if (r.ambiguous) return null;
  const idx = r.events.findIndex((e) => e.kind === "consume" && e.exchange && sid(e.exchange._id) === sid(x._id));
  if (idx < 1) return null;
  return chainOrigin(r.events[idx - 1], history, depth + 1);
};

// Current state of one unit on the sale.
//   serial  the ProductSerial (status / saleId) - SOLD on this sale = held
// -> { held: false }
//  | { ambiguous: reason }
//  | { held: true, source, line, exchangeId, originalProductSerialId }
export const resolveCurrentUnit = (serialId, history, serial, saleId) => {
  const r = unitEvents(serialId, history);
  if (r.ambiguous) return { ambiguous: r.ambiguous };
  const { events } = r;
  const soldHere = serial && serial.status === "SOLD" && sid(serial.saleId) === sid(saleId);
  const endsIssued = events.length > 0 && events[events.length - 1].kind === "issue";
  if (!soldHere && !endsIssued) return { held: false };
  if (soldHere !== endsIssued) return { ambiguous: "the unit's stock status does not match its sale history" };
  const issue = events[events.length - 1];
  const originalProductSerialId = chainOrigin(issue, history);
  if (!originalProductSerialId) return { ambiguous: "the replacement chain's first unit can't be traced" };
  return {
    held: true,
    source: issue.source,
    line: issue.line,
    exchangeId: issue.exchange ? issue.exchange._id : null,
    originalProductSerialId,
  };
};

// Every serialized unit ever given on this sale (sale lines + replacement units).
export const candidateUnitIds = ({ saleItems = [], exchanges = [] }) => {
  const ids = new Set();
  for (const it of saleItems) if (it?.isSerialized && it.productSerialId) ids.add(sid(it.productSerialId));
  for (const x of exchanges) if (x.newItem?.productSerialId) ids.add(sid(x.newItem.productSerialId));
  return [...ids];
};

// Loads what the rule needs (same record filters as the rest of the sale
// flows: non-deleted replacements and returns).
export const loadSaleUnitHistory = async (sale, session = null) => {
  const [exchanges, returns, showroomOut] = await Promise.all([
    SaleExchange.find({ saleId: sale._id, isDeleted: { $ne: true } }).session(session).lean(),
    SaleReturn.find({ saleId: sale._id, isDeleted: { $ne: true } }).select("items createdAt").session(session).lean(),
    SaleShowroomExchange.find({ originalSaleId: sale._id, isDeleted: { $ne: true } }).select("productSerialId exchangedAt createdAt").session(session).lean(),
  ]);
  const saleItems = (sale.items || []).map((it) => (it?.toObject ? it.toObject() : it));
  return { saleItems, exchanges, returns, showroomOut };
};

// currentUnits for the Sale Detail page: [{ productSerialId, source,
// exchangeId, originalProductSerialId }] plus [{ productSerialId,
// ambiguous }] for units whose history can't be read safely.
export const listCurrentUnits = (history, serialsById, saleId) => {
  const out = [];
  for (const id of candidateUnitIds(history)) {
    const res = resolveCurrentUnit(id, history, serialsById.get(id) || null, saleId);
    if (res.ambiguous) out.push({ productSerialId: id, ambiguous: res.ambiguous });
    else if (res.held) out.push({ productSerialId: id, source: res.source, exchangeId: res.exchangeId ? String(res.exchangeId) : null, originalProductSerialId: res.originalProductSerialId });
  }
  return out;
};
