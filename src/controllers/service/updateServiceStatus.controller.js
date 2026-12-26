// controllers/service/updateServiceStatus.controller.js
import mongoose from "mongoose";
import Service from "../../models/Service.modal.js";
import Branch from "../../models/Branch.modal.js";
import ServiceHistory from "../../models/ServiceHistory.modal.js";
import ServiceVendor from "../../models/ServiceVendor.modal.js";
import { releaseInventoryHold, describeUnrepairedRelease } from "../../services/service/releaseInventoryHold.js";
import { cascadeReceiveIfSameBranch, cascadeReturnIfSameBranch } from "../../services/service/sameBranchCascade.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";

// ============================================================
// UPDATE SERVICE STATUS - the one action-based endpoint, mirroring
// updateTransferStatus.controller.js exactly: one PUT, an `action`
// string, an inline if/else-if chain per action with an explicit
// current-status guard, a branch-involvement + permission check, and
// the status write + ServiceHistory entry created atomically in one
// transaction. Service is NOT Transfer - no Transfer/TransferHistory
// document is ever touched by any action here.
//
// Actions, in lifecycle order:
//   SEND_TO_SERVICE_BRANCH   - origin branch     CUSTOMER_RECEIVED -> SENT_TO_SERVICE_BRANCH
//                              (route PENDING -> SERVICE_BRANCH; the central Service branch is
//                              checked now - it is optional when the ticket is created)
//   SEND_TO_OWN_SERVICE      - origin branch     CUSTOMER_RECEIVED -> SENT_TO_SERVICE_BRANCH ->
//                              SERVICE_BRANCH_RECEIVED (automatic). Own Branch Service: route
//                              PENDING -> OWN_BRANCH and the origin branch becomes the ticket's
//                              service branch, so it runs every service-side step below itself and
//                              the shipping steps complete automatically (sameBranchCascade.js).
//                              The route is chosen once - never switched afterwards.
//   SERVICE_BRANCH_RECEIVE   - service branch     SENT_TO_SERVICE_BRANCH -> SERVICE_BRANCH_RECEIVED
//   ALLOCATE_VENDOR          - service branch     SERVICE_BRANCH_RECEIVED -> VENDOR_ALLOCATED (needs serviceVendorId)
//   START_PROCESSING         - service branch     VENDOR_ALLOCATED -> VENDOR_PROCESSING
//   VENDOR_RETURN            - service branch     VENDOR_PROCESSING -> VENDOR_RETURNED
//                              (INVENTORY + UNABLE_TO_REPAIR: also the stock decision - KEEP_UNAVAILABLE by
//                              default, MAKE_AVAILABLE only with confirmMakeAvailable: true)
//   MARK_FINISHED            - service branch     VENDOR_RETURNED -> FINISHED
//   SEND_TO_ORIGINAL_BRANCH  - service branch     FINISHED -> SENT_TO_ORIGINAL_BRANCH
//   ORIGINAL_BRANCH_RECEIVE  - origin branch       SENT_TO_ORIGINAL_BRANCH -> ORIGINAL_BRANCH_RECEIVED
//                              (terminal for serviceType=INVENTORY - releases the held ProductSerial: back to
//                              AVAILABLE, or DAMAGED for UNABLE_TO_REPAIR unless MAKE_AVAILABLE was confirmed -
//                              see services/service/releaseInventoryHold.js)
//   CUSTOMER_RECEIVE         - origin branch       ORIGINAL_BRANCH_RECEIVED -> SERVICE_COMPLETED
//                              (NEW_CUSTOMER/OUT_CUSTOMER only - see Service.modal.js's status-enum comment)
//   CANCEL                   - origin branch       -> CANCELLED, reason required. Only while the item
//                              has not left the origin branch and no vendor is involved:
//                              CUSTOMER_RECEIVED, or SERVICE_BRANCH_RECEIVED when origin IS the
//                              Service branch (that ticket skipped shipping - see sameBranchCascade.js).
//                              Releases INVENTORY units back to AVAILABLE.
export const updateServiceStatusController = async (req, res) => {
  const session = await mongoose.startSession();
  session.startTransaction();

  const rollback = async (message, statusCode = 400) => {
    await session.abortTransaction();
    session.endSession();
    return errorResponse(res, message, statusCode);
  };

  try {
    const { id } = req.params;
    const { action, notes, serviceVendorId, repairOutcome, unrepairedStockDecision, confirmMakeAvailable } = req.body;
    const user = req.user;

    if (!mongoose.Types.ObjectId.isValid(id)) return rollback("Invalid service id", 400);

    const service = await Service.findById(id).session(session);
    if (!service || service.isDeleted) return rollback("Service not found", 404);

    const isSuperAdmin = user.role === "SUPER_ADMIN";
    const isOriginBranchUser = !!user.branchId && user.branchId.toString() === service.originBranchId.toString();
    // serviceBranchId is null while a ticket created without a central
    // Service branch is still PENDING - nobody is its service branch yet.
    const isServiceBranchUser = !!user.branchId && !!service.serviceBranchId && user.branchId.toString() === service.serviceBranchId.toString();
    const isOwnService = service.serviceRoute === "OWN_BRANCH";

    // An Own Service ticket is handled entirely at its origin branch. Any
    // other service branch on it means the data was changed outside this
    // workflow - refuse rather than act on it.
    if (isOwnService && service.serviceBranchId?.toString() !== service.originBranchId.toString()) {
      return rollback("This Own Service ticket's branch data is inconsistent - ask a Super Admin to check it", 409);
    }

    const requireOriginBranch = () => {
      if (!isSuperAdmin && !isOriginBranchUser) {
        throw { message: "Only the origin branch can perform this action", statusCode: 403 };
      }
    };
    const requireServiceBranch = () => {
      if (!isSuperAdmin && !isServiceBranchUser) {
        throw { message: "Only the Service branch can perform this action", statusCode: 403 };
      }
    };
    const requirePermissionGrant = () => {
      if (!isSuperAdmin && user.permissions?.["service.manage"] !== true) {
        throw { message: "You don't have permission to perform this action", statusCode: 403 };
      }
    };
    const requireStatus = (expected) => {
      if (service.status !== expected) {
        throw { message: `Only ${expected} services can do this. Current: ${service.status}`, statusCode: 400 };
      }
    };
    // The workflow is chosen once, at CUSTOMER_RECEIVED, while the route is
    // PENDING - or on a ticket saved before routes existed (no serviceRoute)
    // that has not been sent anywhere yet. Never switched afterwards: cancel
    // and recreate instead.
    const requireRouteChoice = () => {
      requireStatus("CUSTOMER_RECEIVED");
      if (service.serviceRoute && service.serviceRoute !== "PENDING") {
        throw {
          message: `This service is already routed to ${isOwnService ? "Own Service" : "the Service branch"} - the workflow can't be switched. Cancel and recreate it instead.`,
          statusCode: 400,
        };
      }
    };
    const setRoute = (route) => {
      service.serviceRoute = route;
      service.serviceRouteSetBy = user._id;
      service.serviceRouteSetByName = user.name;
      service.serviceRouteSetAt = new Date();
    };
    // Own Service never ships anything: its shipping steps are completed
    // automatically, so the manual ones are refused.
    const refuseForOwnService = () => {
      if (isOwnService) {
        throw { message: "Own Service tickets stay at the origin branch - this shipping step is completed automatically", statusCode: 400 };
      }
    };

    let fromStatus = service.status;
    let toStatus = service.status;
    let historyAction = "";
    let historyBranchId = null;
    let historyServiceVendorId = null;
    // Set only where an entry needs more than the default note below.
    let historyNotes = null;
    let historyStockDecision = null;

    try {
      if (action === "SEND_TO_SERVICE_BRANCH") {
        requireOriginBranch();
        requirePermissionGrant();
        requireRouteChoice();
        // The central Service branch is required only now, when it is
        // chosen. A ticket created while one was configured keeps the
        // branch it was given then (unchanged behaviour).
        if (!service.serviceBranchId) {
          const central = await Branch.findOne({ isServiceBranch: true, isActive: true, isDeleted: false }).session(session);
          if (!central) {
            throw {
              message: "No central Service branch is configured. Ask a Super Admin to mark one branch as the Service branch, or use Send to Own Service.",
              statusCode: 400,
            };
          }
          service.serviceBranchId = central._id;
          service.serviceBranchName = central.name;
        }
        setRoute("SERVICE_BRANCH");
        toStatus = "SENT_TO_SERVICE_BRANCH";
        historyAction = "SENT_TO_SERVICE_BRANCH";
        historyBranchId = service.originBranchId;
        service.sentToServiceBranchBy = user._id;
        service.sentToServiceBranchByName = user.name;
        service.sentToServiceBranchAt = new Date();
      } else if (action === "SEND_TO_OWN_SERVICE") {
        requireOriginBranch();
        requirePermissionGrant();
        requireRouteChoice();
        setRoute("OWN_BRANCH");
        service.serviceBranchId = service.originBranchId;
        service.serviceBranchName = service.originBranchName;
        toStatus = "SENT_TO_SERVICE_BRANCH";
        historyAction = "SENT_TO_SERVICE_BRANCH";
        historyBranchId = service.originBranchId;
        historyNotes = `Own Service selected by ${user.name} - stays at ${service.originBranchName}, nothing shipped${notes?.trim() ? ` | ${notes.trim()}` : ""}`;
        service.sentToServiceBranchBy = user._id;
        service.sentToServiceBranchByName = user.name;
        service.sentToServiceBranchAt = new Date();
      } else if (action === "SERVICE_BRANCH_RECEIVE") {
        requireServiceBranch();
        requirePermissionGrant();
        refuseForOwnService();
        requireStatus("SENT_TO_SERVICE_BRANCH");
        toStatus = "SERVICE_BRANCH_RECEIVED";
        historyAction = "SERVICE_BRANCH_RECEIVED";
        historyBranchId = service.serviceBranchId;
        service.serviceBranchReceivedBy = user._id;
        service.serviceBranchReceivedByName = user.name;
        service.serviceBranchReceivedAt = new Date();
      } else if (action === "ALLOCATE_VENDOR") {
        requireServiceBranch();
        requirePermissionGrant();
        requireStatus("SERVICE_BRANCH_RECEIVED");
        if (!serviceVendorId || !mongoose.Types.ObjectId.isValid(serviceVendorId)) {
          throw { message: "A valid service vendor is required", statusCode: 400 };
        }
        const vendor = await ServiceVendor.findOne({ _id: serviceVendorId, isActive: true, isDeleted: false }).session(session);
        if (!vendor) throw { message: "Service vendor not found or inactive", statusCode: 404 };
        toStatus = "VENDOR_ALLOCATED";
        historyAction = "VENDOR_ALLOCATED";
        historyBranchId = service.serviceBranchId;
        historyServiceVendorId = vendor._id;
        service.serviceVendorId = vendor._id;
        service.allocatedBy = user._id;
        service.allocatedByName = user.name;
        service.allocatedAt = new Date();
      } else if (action === "START_PROCESSING") {
        requireServiceBranch();
        requirePermissionGrant();
        requireStatus("VENDOR_ALLOCATED");
        toStatus = "VENDOR_PROCESSING";
        historyAction = "VENDOR_PROCESSING_STARTED";
        historyBranchId = service.serviceBranchId;
        historyServiceVendorId = service.serviceVendorId;
        service.processingStartedBy = user._id;
        service.processingStartedByName = user.name;
        service.processingStartedAt = new Date();
      } else if (action === "VENDOR_RETURN") {
        requireServiceBranch();
        requirePermissionGrant();
        requireStatus("VENDOR_PROCESSING");
        // Two possible outcomes when the vendor hands the item(s) back
        // (spec: "1 product unable to repair, 2 product is repaired") -
        // both proceed through the same remaining steps (FINISHED ->
        // SEND_TO_ORIGINAL_BRANCH -> ...) to return the item(s), no
        // separate status path - only the recorded outcome + reason differ.
        if (!["REPAIRED", "UNABLE_TO_REPAIR"].includes(repairOutcome)) {
          throw { message: "repairOutcome must be REPAIRED or UNABLE_TO_REPAIR", statusCode: 400 };
        }
        if (repairOutcome === "UNABLE_TO_REPAIR" && !notes?.trim()) {
          throw { message: "A reason is required when the item could not be repaired", statusCode: 400 };
        }

        // INVENTORY + UNABLE_TO_REPAIR: what happens to the unit(s) at the
        // origin branch (releaseInventoryHold.js). KEEP_UNAVAILABLE (-> DAMAGED)
        // is the default; MAKE_AVAILABLE only with the explicit confirmation.
        // Any user who may record the outcome may choose either. Ignored for
        // REPAIRED and for customer tickets, which keep their behaviour.
        let stockDecision = null;
        if (service.serviceType === "INVENTORY" && repairOutcome === "UNABLE_TO_REPAIR") {
          stockDecision = unrepairedStockDecision ?? "KEEP_UNAVAILABLE";
          if (!["KEEP_UNAVAILABLE", "MAKE_AVAILABLE"].includes(stockDecision)) {
            throw { message: "unrepairedStockDecision must be KEEP_UNAVAILABLE or MAKE_AVAILABLE", statusCode: 400 };
          }
          if (stockDecision === "MAKE_AVAILABLE" && confirmMakeAvailable !== true) {
            throw {
              message: "Making an unrepaired device available needs confirmation that it has been inspected and is safe and suitable for sale",
              statusCode: 400,
            };
          }
        }

        toStatus = "VENDOR_RETURNED";
        historyAction = "VENDOR_RETURNED";
        historyBranchId = service.serviceBranchId;
        historyServiceVendorId = service.serviceVendorId;
        service.repairOutcome = repairOutcome;
        service.repairOutcomeNotes = repairOutcome === "UNABLE_TO_REPAIR" ? notes.trim() : "";
        service.vendorReturnedBy = user._id;
        service.vendorReturnedByName = user.name;
        service.vendorReturnedAt = new Date();

        if (stockDecision) {
          service.unrepairedStockDecision = stockDecision;
          service.unrepairedStockDecisionBy = user._id;
          service.unrepairedStockDecisionByName = user.name;
          service.unrepairedStockDecisionAt = new Date();
          service.unrepairedStockDecisionConfirmed = stockDecision === "MAKE_AVAILABLE";
          historyStockDecision = stockDecision;
          historyNotes =
            `Unable to repair: ${notes.trim()} | Stock decision: ` +
            (stockDecision === "MAKE_AVAILABLE"
              ? `Make Available - ${user.name} confirmed the device has been inspected and is safe and suitable for sale; the unit(s) return to AVAILABLE stock when received at the origin branch`
              : "Keep Unavailable - the unit(s) will be marked DAMAGED (not for sale) when received at the origin branch");
        }
      } else if (action === "MARK_FINISHED") {
        requireServiceBranch();
        requirePermissionGrant();
        requireStatus("VENDOR_RETURNED");
        toStatus = "FINISHED";
        historyAction = "FINISHED";
        historyBranchId = service.serviceBranchId;
        service.finishedBy = user._id;
        service.finishedByName = user.name;
        service.finishedAt = new Date();
      } else if (action === "SEND_TO_ORIGINAL_BRANCH") {
        requireServiceBranch();
        requirePermissionGrant();
        refuseForOwnService();
        requireStatus("FINISHED");
        toStatus = "SENT_TO_ORIGINAL_BRANCH";
        historyAction = "SENT_TO_ORIGINAL_BRANCH";
        historyBranchId = service.serviceBranchId;
        service.sentToOriginalBranchBy = user._id;
        service.sentToOriginalBranchByName = user.name;
        service.sentToOriginalBranchAt = new Date();
      } else if (action === "ORIGINAL_BRANCH_RECEIVE") {
        requireOriginBranch();
        requirePermissionGrant();
        refuseForOwnService();
        requireStatus("SENT_TO_ORIGINAL_BRANCH");
        toStatus = "ORIGINAL_BRANCH_RECEIVED";
        historyAction = "ORIGINAL_BRANCH_RECEIVED";
        historyBranchId = service.originBranchId;
        service.originalBranchReceivedBy = user._id;
        service.originalBranchReceivedByName = user.name;
        service.originalBranchReceivedAt = new Date();

        // INVENTORY has no customer at the end, so this is its terminal
        // transition. Release the hold on every item row - AVAILABLE (plus
        // an offsetting SERVICE_RELEASE), or DAMAGED for an UNABLE_TO_REPAIR
        // ticket unless MAKE_AVAILABLE was confirmed (releaseInventoryHold.js).
        const released = await releaseInventoryHold(service, user, session);
        if (released?.stockDecision) {
          historyStockDecision = released.stockDecision;
          historyNotes = `${notes?.trim() || `Service original branch received by ${user.name}`} | ${describeUnrepairedRelease(released)}`;
        }
      } else if (action === "CUSTOMER_RECEIVE") {
        requireOriginBranch();
        requirePermissionGrant();
        requireStatus("ORIGINAL_BRANCH_RECEIVED");
        if (service.serviceType === "INVENTORY") {
          throw { message: "INVENTORY services complete at Original Branch Received - there is no customer handover", statusCode: 400 };
        }
        toStatus = "SERVICE_COMPLETED";
        historyAction = "CUSTOMER_RECEIVED";
        historyBranchId = service.originBranchId;
        service.completedBy = user._id;
        service.completedByName = user.name;
        service.completedAt = new Date();
      } else if (action === "CANCEL") {
        requireOriginBranch();
        requirePermissionGrant();
        const sameBranch = !!service.serviceBranchId && service.originBranchId.toString() === service.serviceBranchId.toString();
        const cancellable = service.status === "CUSTOMER_RECEIVED" || (sameBranch && service.status === "SERVICE_BRANCH_RECEIVED");
        if (!cancellable) {
          throw {
            message: "A service can only be cancelled before the item leaves the origin branch. Once it has been sent, it must come back through the normal steps.",
            statusCode: 400,
          };
        }
        if (!notes?.trim()) {
          throw { message: "A reason is required to cancel a service", statusCode: 400 };
        }
        toStatus = "CANCELLED";
        historyAction = "CANCELLED";
        historyBranchId = service.originBranchId;
        service.cancelledBy = user._id;
        service.cancelledByName = user.name;
        service.cancelledAt = new Date();
        service.cancelReason = notes.trim();

        // INVENTORY units were held (IN_SERVICE) at creation - put them
        // straight back on sale (AVAILABLE) with a SERVICE_RELEASE entry.
        await releaseInventoryHold(service, user, session);
      } else {
        throw {
          message: `Invalid action: ${action}. Allowed: SEND_TO_SERVICE_BRANCH, SEND_TO_OWN_SERVICE, SERVICE_BRANCH_RECEIVE, ALLOCATE_VENDOR, START_PROCESSING, VENDOR_RETURN, MARK_FINISHED, SEND_TO_ORIGINAL_BRANCH, ORIGINAL_BRANCH_RECEIVE, CUSTOMER_RECEIVE, CANCEL`,
          statusCode: 400,
        };
      }
    } catch (transitionError) {
      if (transitionError?.statusCode) {
        return rollback(transitionError.message, transitionError.statusCode);
      }
      throw transitionError;
    }

    service.status = toStatus;
    await service.save({ session });

    await ServiceHistory.logHistory({
      service,
      action: historyAction,
      fromStatus,
      toStatus,
      branchId: historyBranchId,
      serviceVendorId: historyServiceVendorId,
      notes:
        historyNotes ??
        ((action === "CANCEL" ? `Cancelled by ${user.name}: ${notes.trim()}` : notes?.trim()) ||
          (action === "VENDOR_RETURN"
            ? `Vendor returned item(s) - ${repairOutcome === "REPAIRED" ? "repaired" : "unable to repair"}, by ${user.name}`
            : `Service ${historyAction.toLowerCase().replace(/_/g, " ")} by ${user.name}`)),
      stockDecision: historyStockDecision,
      performedBy: user._id,
      performedByName: user.name,
      session,
    });

    // Origin branch === Service branch: "send back to original branch"
    // is physically meaningless (see services/service/sameBranchCascade.js) -
    // complete it automatically right here, still writing its own
    // history entries, so the ticket lands straight on
    // ORIGINAL_BRANCH_RECEIVED (or SERVICE_COMPLETED-ready) without a
    // separate manual click for a shipment that never happens.
    if (action === "MARK_FINISHED") {
      await cascadeReturnIfSameBranch(service, user, session);
    }
    // Own Service (always), or Send to Service Branch when the central
    // branch chosen just now is the origin itself: nothing to ship, so the
    // receive step completes automatically too (sameBranchCascade.js).
    if (action === "SEND_TO_OWN_SERVICE" || action === "SEND_TO_SERVICE_BRANCH") {
      await cascadeReceiveIfSameBranch(service, user, session);
    }

    await session.commitTransaction();
    session.endSession();

    const populatedService = await Service.findById(service._id)
      .populate("customerId", "name mobile email")
      .populate("items.productId", "name category modelNumber")
      .populate("items.productSerialId", "serialNumber status")
      .populate("originBranchId", "name code")
      .populate("serviceBranchId", "name code")
      .populate("serviceVendorId", "name phone email")
      .populate("createdBy", "name email");

    return successResponse(res, `Service updated successfully`, { service: populatedService });
  } catch (error) {
    // Roll back only a transaction that is still open. After a successful
    // commit the data is already saved: aborting then would throw and hide
    // the original error.
    if (session.inTransaction()) {
      await session.abortTransaction().catch((abortError) => {
        console.error("Abort Transaction Error:", abortError);
      });
    }
    session.endSession();
    console.error("Update Service Status Error:", error);
    return errorResponse(res, error.message || "Failed to update service status", 500);
  }
};
