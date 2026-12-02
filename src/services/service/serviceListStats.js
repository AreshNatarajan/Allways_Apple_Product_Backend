// services/service/serviceListStats.js
//
// Summary-card counts for the Service list (getAllServices.controller.js
// returns them as `stats`, next to `services` and `pagination`). One
// $group over the list's own filter set - see the controller for which
// filters apply (all of them except Status, so the cards always show the
// whole status breakdown of what the other filters select).
//
// Every service lands in exactly ONE of these status buckets, so
//   total = pending + withVendor + returning + readyForPickup
//         + completed + cancelled
// `overdue` is a separate attention count that overlaps pending /
// withVendor (an overdue service is still in its stage).
//
//   pending         CUSTOMER_RECEIVED, SENT_TO_SERVICE_BRANCH,
//                   SERVICE_BRANCH_RECEIVED (not yet with a vendor)
//   withVendor      VENDOR_ALLOCATED, VENDOR_PROCESSING
//   returning       VENDOR_RETURNED, FINISHED, SENT_TO_ORIGINAL_BRANCH
//   readyForPickup  ORIGINAL_BRANCH_RECEIVED of a customer service
//                   (NEW_CUSTOMER / OUT_CUSTOMER) - back at the origin
//                   branch, waiting for the customer
//   completed       SERVICE_COMPLETED (customer received it back), and
//                   ORIGINAL_BRANCH_RECEIVED of an INVENTORY service - its
//                   terminal status (Service.modal.js status comment)
//   cancelled       CANCELLED
//
// Read-only: nothing here writes, and no status / SLA rule changes.

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// SLA windows - the SAME two rules as the frontend's
// shopping-frontend/src/pages/service/shared/utils/serviceSla.js
// (SLA_RULES), which drives the Age badge on every row. The backend needs
// its own copy only to COUNT overdue services across the whole filtered
// set; a change to either window must be made in both files.
//   SERVICE_BRANCH_RECEIVED  24 hours from serviceBranchReceivedAt
//   VENDOR_PROCESSING        3 days from processingStartedAt
// Overdue exactly as serviceSla.js decides it: now > start + limit
// (i.e. start < now - limit), and never when the start time is not set.
export const SERVICE_SLA_RULES = {
  SERVICE_BRANCH_RECEIVED: { startField: "serviceBranchReceivedAt", limitMs: 24 * HOUR_MS },
  VENDOR_PROCESSING: { startField: "processingStartedAt", limitMs: 3 * DAY_MS },
};

export const SERVICE_STAT_STATUSES = {
  pending: ["CUSTOMER_RECEIVED", "SENT_TO_SERVICE_BRANCH", "SERVICE_BRANCH_RECEIVED"],
  withVendor: ["VENDOR_ALLOCATED", "VENDOR_PROCESSING"],
  returning: ["VENDOR_RETURNED", "FINISHED", "SENT_TO_ORIGINAL_BRANCH"],
};

const countIf = (condition) => ({ $sum: { $cond: [condition, 1, 0] } });
const statusIs = (status) => ({ $eq: ["$status", status] });
const statusIn = (statuses) => ({ $in: ["$status", statuses] });
const isInventory = { $eq: ["$serviceType", "INVENTORY"] };

export const overdueCondition = (now) => ({
  $or: Object.entries(SERVICE_SLA_RULES).map(([status, rule]) => ({
    $and: [
      statusIs(status),
      // A missing/null start time is never overdue ($lt would treat null
      // as smaller than any date).
      { $eq: [{ $type: `$${rule.startField}` }, "date"] },
      { $lt: [`$${rule.startField}`, new Date(now.getTime() - rule.limitMs)] },
    ],
  })),
});

// The $group stage. `now` is passed in so one request uses one clock.
export const buildServiceStatsGroup = (now = new Date()) => ({
  _id: null,
  total: { $sum: 1 },
  overdue: countIf(overdueCondition(now)),
  completed: countIf({
    $or: [statusIs("SERVICE_COMPLETED"), { $and: [statusIs("ORIGINAL_BRANCH_RECEIVED"), isInventory] }],
  }),
  pending: countIf(statusIn(SERVICE_STAT_STATUSES.pending)),
  withVendor: countIf(statusIn(SERVICE_STAT_STATUSES.withVendor)),
  returning: countIf(statusIn(SERVICE_STAT_STATUSES.returning)),
  readyForPickup: countIf({ $and: [statusIs("ORIGINAL_BRANCH_RECEIVED"), { $not: [isInventory] }] }),
  cancelled: countIf(statusIs("CANCELLED")),
});

export const STAT_KEYS = ["total", "overdue", "completed", "pending", "withVendor", "returning", "readyForPickup", "cancelled"];

// Aggregate result row (or undefined when nothing matches) -> the plain
// `stats` object the API returns; every key is always present.
export const shapeServiceStats = (row) =>
  Object.fromEntries(STAT_KEYS.map((key) => [key, Number(row?.[key]) || 0]));
