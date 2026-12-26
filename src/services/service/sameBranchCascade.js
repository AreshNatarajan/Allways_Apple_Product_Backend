// services/service/sameBranchCascade.js
import ServiceHistory from "../../models/ServiceHistory.modal.js";
import { releaseInventoryHold, describeUnrepairedRelease } from "./releaseInventoryHold.js";

// When a Service's origin branch IS the Service branch (e.g. the
// Service branch itself creates a ticket, or handles a Chennai-direct-
// acquisition unit), the "send it to the Service branch" / "send it
// back to the origin branch" steps are physically meaningless - there
// is nothing to actually ship. Rather than making staff click through
// two no-op confirmations for a move that never happens, these two
// pairs of transitions are completed automatically the moment they
// become reachable, still writing one ServiceHistory entry per step
// (never skipped from the audit trail - just not a manual action) so
// the timeline stays complete and every stage remains visible.
//
// This intentionally departs from "do not skip statuses" only in the
// sense that no separate button-click is required per hop - every
// status in the lifecycle is still entered and still recorded.
//
// Own Branch Service (serviceRoute OWN_BRANCH) uses exactly this: the
// origin branch becomes the ticket's service branch, so both shipping
// pairs complete automatically and only the history wording differs.
// A ticket still PENDING without a central branch has no serviceBranchId
// yet - it is never "same branch" and nothing cascades.

const isSameBranch = (service) =>
  !!service.serviceBranchId && service.originBranchId.toString() === service.serviceBranchId.toString();
const isOwnService = (service) => service.serviceRoute === "OWN_BRANCH";

// SENT_TO_SERVICE_BRANCH -> SERVICE_BRANCH_RECEIVED (the second intake hop).
const autoReceiveAtServiceBranch = async (service, user, session) => {
  service.status = "SERVICE_BRANCH_RECEIVED";
  service.serviceBranchReceivedBy = user._id;
  service.serviceBranchReceivedByName = user.name;
  service.serviceBranchReceivedAt = new Date();
  await service.save({ session });
  await ServiceHistory.logHistory({
    service,
    action: "SERVICE_BRANCH_RECEIVED",
    fromStatus: "SENT_TO_SERVICE_BRANCH",
    toStatus: "SERVICE_BRANCH_RECEIVED",
    branchId: service.serviceBranchId,
    notes: isOwnService(service)
      ? `Own Service - handled at ${service.originBranchName}, received automatically, nothing to physically ship`
      : "Origin branch is the Service branch - received automatically, nothing to physically ship",
    performedBy: user._id,
    performedByName: user.name,
    session,
  });
};

// After SEND_TO_OWN_SERVICE (always) or SEND_TO_SERVICE_BRANCH (when the
// central branch chosen at that moment is the origin itself): the ticket
// is already SENT_TO_SERVICE_BRANCH, so only the receive hop remains -
// it lands on SERVICE_BRANCH_RECEIVED, ready for ALLOCATE_VENDOR.
export const cascadeReceiveIfSameBranch = async (service, user, session) => {
  if (!isSameBranch(service) || service.status !== "SENT_TO_SERVICE_BRANCH") return;
  await autoReceiveAtServiceBranch(service, user, session);
};

// CUSTOMER_RECEIVED -> SENT_TO_SERVICE_BRANCH -> SERVICE_BRANCH_RECEIVED,
// run immediately after a Service is created, so origin===service-branch
// tickets land straight on SERVICE_BRANCH_RECEIVED - ready for
// ALLOCATE_VENDOR right away.
//
// Such a ticket (created AT the central Service branch) is created PENDING
// like every other one, but there is no workflow to choose: the route
// becomes SERVICE_BRANCH here, in the same transaction, and the first
// history entry says so.
export const cascadeIntakeIfSameBranch = async (service, user, session) => {
  if (!isSameBranch(service)) return;

  const routeSetHere = !service.serviceRoute || service.serviceRoute === "PENDING";
  if (routeSetHere) {
    service.serviceRoute = "SERVICE_BRANCH";
    service.serviceRouteSetBy = user._id;
    service.serviceRouteSetByName = user.name;
    service.serviceRouteSetAt = new Date();
  }
  service.status = "SENT_TO_SERVICE_BRANCH";
  service.sentToServiceBranchBy = user._id;
  service.sentToServiceBranchByName = user.name;
  service.sentToServiceBranchAt = new Date();
  await service.save({ session });
  await ServiceHistory.logHistory({
    service,
    action: "SENT_TO_SERVICE_BRANCH",
    fromStatus: "CUSTOMER_RECEIVED",
    toStatus: "SENT_TO_SERVICE_BRANCH",
    branchId: service.originBranchId,
    notes: routeSetHere
      ? "Origin branch is the Service branch - route set to Service Branch automatically, sent automatically, nothing to physically ship"
      : "Origin branch is the Service branch - sent automatically, nothing to physically ship",
    performedBy: user._id,
    performedByName: user.name,
    session,
  });

  await autoReceiveAtServiceBranch(service, user, session);
};

// FINISHED -> SENT_TO_ORIGINAL_BRANCH -> ORIGINAL_BRANCH_RECEIVED, run
// immediately after MARK_FINISHED for an origin===service-branch
// ticket, landing on ORIGINAL_BRANCH_RECEIVED - ready for
// CUSTOMER_RECEIVE (or already terminal for INVENTORY) right away.
export const cascadeReturnIfSameBranch = async (service, user, session) => {
  if (!isSameBranch(service)) return;
  const own = isOwnService(service);

  service.status = "SENT_TO_ORIGINAL_BRANCH";
  service.sentToOriginalBranchBy = user._id;
  service.sentToOriginalBranchByName = user.name;
  service.sentToOriginalBranchAt = new Date();
  await service.save({ session });
  await ServiceHistory.logHistory({
    service,
    action: "SENT_TO_ORIGINAL_BRANCH",
    fromStatus: "FINISHED",
    toStatus: "SENT_TO_ORIGINAL_BRANCH",
    branchId: service.serviceBranchId,
    notes: own
      ? "Own Service - already at the origin branch, sent back automatically, nothing to physically ship"
      : "Service branch is the origin branch - sent automatically, nothing to physically ship",
    performedBy: user._id,
    performedByName: user.name,
    session,
  });

  service.status = "ORIGINAL_BRANCH_RECEIVED";
  service.originalBranchReceivedBy = user._id;
  service.originalBranchReceivedByName = user.name;
  service.originalBranchReceivedAt = new Date();

  // Same release-on-arrival rule as the manual ORIGINAL_BRANCH_RECEIVE
  // action, cascade or not: AVAILABLE, or DAMAGED for an UNABLE_TO_REPAIR
  // ticket unless MAKE_AVAILABLE was confirmed (releaseInventoryHold.js).
  // Runs before the save below, so a default decision it records on the
  // ticket is saved with it, and its result goes into the history entry.
  const released = await releaseInventoryHold(service, user, session);
  await service.save({ session });
  const receivedNote = own
    ? "Own Service - received back at the origin branch automatically, nothing to physically ship"
    : "Service branch is the origin branch - received automatically, nothing to physically ship";
  await ServiceHistory.logHistory({
    service,
    action: "ORIGINAL_BRANCH_RECEIVED",
    fromStatus: "SENT_TO_ORIGINAL_BRANCH",
    toStatus: "ORIGINAL_BRANCH_RECEIVED",
    branchId: service.originBranchId,
    notes: released?.stockDecision ? `${receivedNote} | ${describeUnrepairedRelease(released)}` : receivedNote,
    stockDecision: released?.stockDecision || null,
    performedBy: user._id,
    performedByName: user.name,
    session,
  });
};
