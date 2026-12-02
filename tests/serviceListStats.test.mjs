// Unit tests for src/services/service/serviceListStats.js (Service list
// summary cards). No database: the $group stage is evaluated by the small
// evaluator below, which implements exactly the operators that stage uses
// ($sum, $cond, $eq, $in, $and, $or, $not, $type, $lt).
//
// The SLA parity test imports the frontend's own serviceSla.js (the rule
// the Age badge uses) when the sibling shopping-frontend repo is present,
// and checks both sides decide "overdue" identically; it is skipped
// otherwise.
//
//   node --test tests/serviceListStats.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import {
  buildServiceStatsGroup, shapeServiceStats, SERVICE_SLA_RULES, STAT_KEYS,
} from "../src/services/service/serviceListStats.js";

const bsonType = (v) => (v === undefined ? "missing" : v === null ? "null" : v instanceof Date ? "date" : typeof v);
const evaluate = (expr, doc) => {
  if (typeof expr === "string" && expr.startsWith("$")) return doc[expr.slice(1)];
  if (expr === null || typeof expr !== "object" || expr instanceof Date || Array.isArray(expr)) return expr;
  const [op] = Object.keys(expr);
  const a = expr[op];
  const ev = (x) => evaluate(x, doc);
  switch (op) {
    case "$cond": return ev(a[0]) ? ev(a[1]) : ev(a[2]);
    case "$eq": { const x = ev(a[0]), y = ev(a[1]); return x instanceof Date && y instanceof Date ? x.getTime() === y.getTime() : x === y; }
    case "$in": return ev(a[1]).includes(ev(a[0]));
    case "$and": return a.every((x) => !!ev(x));
    case "$or": return a.some((x) => !!ev(x));
    case "$not": return !ev(a[0]);
    case "$type": return bsonType(ev(a));
    case "$lt": {
      const x = ev(a[0]), y = ev(a[1]);
      assert.ok(x instanceof Date && y instanceof Date, "$lt is only ever reached with two dates");
      return x.getTime() < y.getTime();
    }
    default: throw new Error(`evaluator: unsupported operator ${op}`);
  }
};
// Runs a $group spec ({ _id: null, key: { $sum: expr } }) over docs.
const runGroup = (group, docs) => {
  const out = {};
  for (const [key, acc] of Object.entries(group)) {
    if (key === "_id") continue;
    out[key] = docs.reduce((n, d) => n + Number(evaluate(acc.$sum, d)), 0);
  }
  return out;
};

const STATUSES = [
  "CUSTOMER_RECEIVED", "SENT_TO_SERVICE_BRANCH", "SERVICE_BRANCH_RECEIVED", "VENDOR_ALLOCATED",
  "VENDOR_PROCESSING", "VENDOR_RETURNED", "FINISHED", "SENT_TO_ORIGINAL_BRANCH",
  "ORIGINAL_BRANCH_RECEIVED", "SERVICE_COMPLETED", "CANCELLED",
];
const TYPES = ["NEW_CUSTOMER", "OUT_CUSTOMER", "INVENTORY"];
const BUCKETS = ["pending", "withVendor", "returning", "readyForPickup", "completed", "cancelled"];
const NOW = new Date("2026-12-02T06:00:00.000Z");

const expectedBucket = (status, type) => {
  if (["CUSTOMER_RECEIVED", "SENT_TO_SERVICE_BRANCH", "SERVICE_BRANCH_RECEIVED"].includes(status)) return "pending";
  if (["VENDOR_ALLOCATED", "VENDOR_PROCESSING"].includes(status)) return "withVendor";
  if (["VENDOR_RETURNED", "FINISHED", "SENT_TO_ORIGINAL_BRANCH"].includes(status)) return "returning";
  if (status === "ORIGINAL_BRANCH_RECEIVED") return type === "INVENTORY" ? "completed" : "readyForPickup";
  if (status === "SERVICE_COMPLETED") return "completed";
  return "cancelled";
};

test("every status x type lands in exactly the agreed bucket (buckets partition total)", () => {
  const group = buildServiceStatsGroup(NOW);
  for (const status of STATUSES) {
    for (const serviceType of TYPES) {
      const r = runGroup(group, [{ status, serviceType }]);
      assert.equal(r.total, 1);
      const hit = BUCKETS.filter((b) => r[b] === 1);
      assert.deepEqual(hit, [expectedBucket(status, serviceType)], `${status} / ${serviceType}`);
      assert.equal(BUCKETS.reduce((n, b) => n + r[b], 0), r.total);
    }
  }
});

test("overdue follows the two SLA windows exactly (boundary, missing / null start, other statuses)", () => {
  const group = buildServiceStatsGroup(NOW);
  for (const [status, rule] of Object.entries(SERVICE_SLA_RULES)) {
    const at = (ms) => ({ status, serviceType: "NEW_CUSTOMER", [rule.startField]: new Date(NOW.getTime() - ms) });
    assert.equal(runGroup(group, [at(rule.limitMs + 1)]).overdue, 1, `${status}: 1 ms past the deadline`);
    assert.equal(runGroup(group, [at(rule.limitMs)]).overdue, 0, `${status}: exactly at the deadline`);
    assert.equal(runGroup(group, [at(rule.limitMs - 1)]).overdue, 0, `${status}: before the deadline`);
    assert.equal(runGroup(group, [{ status, serviceType: "NEW_CUSTOMER" }]).overdue, 0, `${status}: start missing`);
    assert.equal(runGroup(group, [{ status, serviceType: "NEW_CUSTOMER", [rule.startField]: null }]).overdue, 0, `${status}: start null`);
  }
  const old = new Date("2020-01-01T00:00:00.000Z");
  for (const status of STATUSES.filter((s) => !SERVICE_SLA_RULES[s])) {
    const doc = { status, serviceType: "NEW_CUSTOMER", serviceBranchReceivedAt: old, processingStartedAt: old };
    assert.equal(runGroup(group, [doc]).overdue, 0, `${status} has no SLA window`);
  }
});

test("SLA windows are 24 hours and 3 days on the documented start fields", () => {
  assert.deepEqual(SERVICE_SLA_RULES, {
    SERVICE_BRANCH_RECEIVED: { startField: "serviceBranchReceivedAt", limitMs: 24 * 60 * 60 * 1000 },
    VENDOR_PROCESSING: { startField: "processingStartedAt", limitMs: 3 * 24 * 60 * 60 * 1000 },
  });
});

const frontendSla = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../shopping-frontend/src/pages/service/shared/utils/serviceSla.js");
test("overdue matches the frontend serviceSla.js (Age badge) decision", { skip: !existsSync(frontendSla) && "shopping-frontend repo not found next to this one" }, async () => {
  const { getServiceSlaStatus } = await import(pathToFileURL(frontendSla).href);
  const group = buildServiceStatsGroup(NOW);
  const offsets = [-5, 0, 1, 60e3, 23 * 3600e3, 24 * 3600e3 - 1, 24 * 3600e3, 24 * 3600e3 + 1, 2.5 * 86400e3, 3 * 86400e3, 3 * 86400e3 + 1, 30 * 86400e3];
  let checked = 0;
  for (const status of STATUSES) {
    for (const field of ["serviceBranchReceivedAt", "processingStartedAt", null]) {
      for (const ms of offsets) {
        const doc = { status, serviceType: "OUT_CUSTOMER", ...(field ? { [field]: new Date(NOW.getTime() - ms) } : {}) };
        const frontendOverdue = !!getServiceSlaStatus(doc, NOW.getTime())?.isOverdue;
        assert.equal(runGroup(group, [doc]).overdue === 1, frontendOverdue, `${status} ${field} -${ms}ms`);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 300);
});

test("shapeServiceStats: every key present, numbers only, zeros when nothing matched", () => {
  assert.deepEqual(Object.keys(shapeServiceStats(undefined)), STAT_KEYS);
  assert.ok(Object.values(shapeServiceStats(undefined)).every((v) => v === 0));
  assert.deepEqual(shapeServiceStats({ _id: null, total: 5, overdue: 1, completed: 2, pending: 1, withVendor: 1, returning: 0, readyForPickup: 0, cancelled: 1 }),
    { total: 5, overdue: 1, completed: 2, pending: 1, withVendor: 1, returning: 0, readyForPickup: 0, cancelled: 1 });
});

test("one mixed set adds up", () => {
  const h = 3600e3;
  const docs = [
    { status: "CUSTOMER_RECEIVED", serviceType: "NEW_CUSTOMER" },
    { status: "SERVICE_BRANCH_RECEIVED", serviceType: "OUT_CUSTOMER", serviceBranchReceivedAt: new Date(NOW - 30 * h) }, // overdue
    { status: "VENDOR_PROCESSING", serviceType: "INVENTORY", processingStartedAt: new Date(NOW - 80 * h) }, // overdue
    { status: "VENDOR_PROCESSING", serviceType: "NEW_CUSTOMER", processingStartedAt: new Date(NOW - 10 * h) },
    { status: "FINISHED", serviceType: "NEW_CUSTOMER" },
    { status: "ORIGINAL_BRANCH_RECEIVED", serviceType: "NEW_CUSTOMER" },
    { status: "ORIGINAL_BRANCH_RECEIVED", serviceType: "INVENTORY" },
    { status: "SERVICE_COMPLETED", serviceType: "OUT_CUSTOMER" },
    { status: "CANCELLED", serviceType: "NEW_CUSTOMER" },
  ];
  assert.deepEqual(shapeServiceStats(runGroup(buildServiceStatsGroup(NOW), docs)),
    { total: 9, overdue: 2, completed: 2, pending: 2, withVendor: 2, returning: 1, readyForPickup: 1, cancelled: 1 });
});
