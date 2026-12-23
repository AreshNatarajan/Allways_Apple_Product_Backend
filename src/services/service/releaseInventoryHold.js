// services/service/releaseInventoryHold.js
import ProductSerial from "../../models/ProductSerial.modal.js";
import { recordStockMovement } from "../purchase/recordStockMovement.js";

// Ends the hold on every INVENTORY-type item of a Service. Shared by the
// manual ORIGINAL_BRANCH_RECEIVE action, the automatic same-branch return
// cascade (sameBranchCascade.js) and CANCEL - the release must happen
// exactly once, regardless of which path got the ticket there.
//
// Where each held unit goes (IN_SERVICE -> ...):
//   - AVAILABLE, with an offsetting SERVICE_RELEASE (+1) ledger entry: a
//     REPAIRED ticket, a CANCELLED one (no outcome yet), or an
//     UNABLE_TO_REPAIR ticket whose Service branch explicitly chose - and
//     confirmed - MAKE_AVAILABLE at VENDOR_RETURN.
//   - DAMAGED, at the origin branch: every other UNABLE_TO_REPAIR ticket
//     (KEEP_UNAVAILABLE, or no decision at all on a ticket marked before
//     the decision existed) - an unrepaired unit is never put back on sale
//     automatically.
//     No StockMovement is written for IN_SERVICE -> DAMAGED: StockMovement
//     records changes to AVAILABLE stock (see StockMovement.model.js),
//     SERVICE_HOLD (-1) already took the unit out of it and it does not come
//     back - the same rule as a unit received DAMAGED on a purchase
//     (bulkReceive.controller.js). Every serialized stock figure is read from
//     ProductSerial.status, and the unit's ledger stays net 0, matching
//     DAMAGED - so a future recovery (DAMAGED -> AVAILABLE) records its own
//     +1. The reason and who/when go on the unit's remarks /
//     conditionUpdatedBy / conditionUpdatedAt, the fields a DAMAGED receive
//     fills in.
//
// Returns what was applied, for the caller's ServiceHistory entry -
// { stockDecision, defaulted, newStatus, serialNumbers }, where
// stockDecision is null unless the ticket is UNABLE_TO_REPAIR - or null
// for a non-INVENTORY ticket.
export const releaseInventoryHold = async (service, user, session) => {
  if (service.serviceType !== "INVENTORY") return null;

  const unrepaired = service.repairOutcome === "UNABLE_TO_REPAIR";
  const makeAvailable = unrepaired && service.unrepairedStockDecision === "MAKE_AVAILABLE";
  const keepUnavailable = unrepaired && !makeAvailable;
  const defaulted = unrepaired && !service.unrepairedStockDecision;

  // No decision on record (marked UNABLE_TO_REPAIR before the decision
  // existed): apply the safe default and record it on the ticket - the
  // caller saves the Service after this returns.
  if (defaulted) {
    service.unrepairedStockDecision = "KEEP_UNAVAILABLE";
    service.unrepairedStockDecisionBy = null;
    service.unrepairedStockDecisionByName = "Default (no decision was recorded)";
    service.unrepairedStockDecisionAt = new Date();
    service.unrepairedStockDecisionConfirmed = false;
  }

  const serialNumbers = [];
  for (const item of service.items) {
    if (!item.productSerialId) continue;
    const serial = await ProductSerial.findById(item.productSerialId).session(session);
    if (serial && serial.status === "IN_SERVICE") {
      serial.currentBranchId = service.originBranchId;

      if (keepUnavailable) {
        const remark = `Could not be repaired - service ${service.serviceNumber} (kept unavailable)`;
        serial.status = "DAMAGED";
        serial.remarks = serial.remarks ? `${serial.remarks} | ${remark}` : remark;
        serial.conditionUpdatedBy = user._id;
        serial.conditionUpdatedAt = new Date();
        await serial.save({ session });
      } else {
        serial.status = "AVAILABLE";
        await serial.save({ session });

        await recordStockMovement({
          type: "SERVICE_RELEASE",
          productId: serial.productId,
          branchId: service.originBranchId,
          serialId: serial._id,
          quantityDelta: 1,
          unitCost: serial.purchasePrice,
          gstApplicable: serial.gstApplicable,
          gstPercent: serial.purchaseGstPercent,
          referenceType: "Service",
          referenceId: service._id,
          performedBy: user._id,
          performedByName: user.name || "",
          notes: makeAvailable
            ? `Serial ${serial.serialNumber} released from service ${service.serviceNumber} - could not be repaired, made available (confirmed safe and suitable for sale)`
            : `Serial ${serial.serialNumber} released from service ${service.serviceNumber}`,
          session,
        });
      }
      serialNumbers.push(serial.serialNumber);
    }
  }

  return {
    stockDecision: unrepaired ? (makeAvailable ? "MAKE_AVAILABLE" : "KEEP_UNAVAILABLE") : null,
    defaulted,
    newStatus: keepUnavailable ? "DAMAGED" : "AVAILABLE",
    serialNumbers,
  };
};

// One-line ServiceHistory text for an UNABLE_TO_REPAIR release.
export const describeUnrepairedRelease = ({ stockDecision, defaulted, serialNumbers }) => {
  const units = serialNumbers.length > 0 ? serialNumbers.join(", ") : "no held unit";
  if (stockDecision === "MAKE_AVAILABLE") {
    return `Could not be repaired - made available as decided at vendor return: ${units} back to AVAILABLE stock`;
  }
  return `Could not be repaired - ${units} marked DAMAGED, kept unavailable (${defaulted ? "default - no decision was recorded" : "as decided at vendor return"})`;
};
