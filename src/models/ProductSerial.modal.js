// models/ProductSerial.modal.js
import mongoose from "mongoose";

const productSerialSchema = new mongoose.Schema(
  {
    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },
    purchaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Purchase",
      required: true,
    },

    // Copied from Purchase.source at creation - see Purchase.modal.js's
    // comment for the full rationale. Lets this physical unit's own
    // record identify whether it came from a real vendor purchase or a
    // Type 2 Exchange customer trade-in, not just its Purchase ancestor.
    source: {
      type: String,
      enum: ["VENDOR_PURCHASE", "CUSTOMER_EXCHANGE"],
      default: "VENDOR_PURCHASE",
    },
    serialNumber: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
    },
    // Current branch where the serial is physically located
    currentBranchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
    },
    // Assigned branch (for pending receive/transfer)
    assignedBranchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      default: null,
    },
    status: {
      type: String,
      enum: [
        "AVAILABLE",    // Received at branch, ready for sale
        "ASSIGNED",     // Assigned to branch, waiting for receive
        "RESERVED",     // Packed for an outbound branch-to-branch transfer, still physically at the source branch, not yet dispatched
        "IN_TRANSIT",   // Dispatched in a branch-to-branch transfer, not yet received
        "SOLD",         // Sold
        "DAMAGED",      // Damaged
        "MISSING",      // Reported missing at receive time (never entered available stock)
        "IN_SERVICE",   // Held by the Service module - see Service.modal.js. Not sellable.
        "RETURNED_TO_VENDOR", // Sent back to the vendor via Purchase Return - see PurchaseReturn.modal.js. Permanently out of sellable stock.
      ],
      default: "ASSIGNED",
    },

    // ============================================================
    // PER-UNIT PRICING
    // ============================================================
    // Each physical serialized unit is independent - two units of the
    // same product can legitimately differ in the price they were
    // bought/will sell for (e.g. condition-based grading on second-hand
    // stock). These must never be assumed equal across serials sharing
    // one purchase line.
    //
    // Model Number is deliberately NOT stored here - it always comes
    // live from Product.modelNumber (the master), so a correction to
    // the master is instantly reflected on every unit with no
    // possibility of drift. A per-unit copy used to exist but was
    // removed: nothing on the frontend ever actually let it diverge
    // from the master (every entry/edit table only ever displayed it
    // read-only, auto-filled from the selected product), so the
    // "flexibility" was unused complexity that just went stale whenever
    // the master was corrected.
    purchasePrice: {
      type: Number,
      required: true,
      min: 0,
    },

    // CURRENT inventory acquisition cost - see
    // services/inventory/serialCostBasis.js. null = never re-acquired,
    // effective cost is purchasePrice. Set ONLY by a Type 2 (showroom
    // product re-exchange) to the staff-entered exchange value;
    // purchasePrice above is the original historical purchase cost and
    // is never rewritten by it. Admin-only, like purchasePrice.
    currentCostBasis: {
      type: Number,
      default: null,
      min: 0,
    },

    sellingPrice: {
      type: Number,
      required: true,
      min: 0,
    },

    // Ceiling on how much a branch user may discount this specific unit
    // at Sale time - set/edited by SUPER_ADMIN only (see
    // updateMaxDiscount.controller.js). A plain currency amount, same
    // typing as purchasePrice/sellingPrice, not a percentage. Not
    // enforced anywhere yet (Sale creation doesn't read this field) -
    // this is purely the inventory-side value SUPER_ADMIN sets; Sale-time
    // enforcement is a separate, not-yet-requested piece of work.
    maxDiscount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // ============================================================
    // GST (purchase-time decision, persisted so Sale never has to
    // trust a client-supplied value)
    // ============================================================
    // Second-hand serialized products carry no purchase-time GST -
    // this is a manual per-unit toggle set when the purchase is
    // entered, deciding whether GST is charged when THIS specific
    // unit is later sold. Never means sale-eligibility, internal-use,
    // or anything about the customer - only whether GST applies.
    gstApplicable: {
      type: Boolean,
      default: false,
    },
    // Second-hand serialized purchases never carry an input GST value -
    // createPurchase.controller.js always writes 0 here for every
    // serialized unit, regardless of client input. GST on a serialized
    // unit is margin-scheme, computed only at sale time from
    // (sellingPrice - purchasePrice) x the current global rate (see
    // createSale.controller.js) - it is never a purchase-time input tax
    // the way it genuinely is for BatchStock's non-serialized purchases.
    // Fields kept (not removed) only for historical records created
    // before this rule, and for schema-shape parity with BatchStock.
    purchaseGstPercent: {
      type: Number,
      default: 0,
    },
    purchaseGstAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // HSN/SAC as it was on the Product master at the moment this unit
    // was purchased - a permanent snapshot (same pattern as
    // vendorSnapshot/customerSnapshot elsewhere), so a later edit to
    // the product's HSN never rewrites this unit's own historical record.
    hsnCode: {
      type: String,
      default: "",
      trim: true,
    },

    // ============================================================
    // PER-UNIT DESCRIPTION & IMAGES (source of truth for a serialized
    // physical unit)
    // ============================================================
    // Every serialized unit is an independent physical item - condition,
    // cosmetic notes, and photos genuinely differ unit-to-unit even for
    // the same Product/model (e.g. one has a scratch, another doesn't).
    // Product.description/Product.images remain correct ONLY for
    // non-serialized products (shared across every batch); they are
    // NEVER the source of truth for a serialized unit - this is that
    // source of truth instead. Entered at Purchase time (see
    // createPurchase.controller.js), one row per physical unit.
    // Two free-text slots per unit - main (primary condition/cosmetic
    // note) and second (supplementary note) - both customer-relevant,
    // entered together via the same Purchase Entry description modal.
    description: {
      main: { type: String, default: "", trim: true },
      second: { type: String, default: "", trim: true },
    },

    // Self-contained per-image objects (not parallel arrays like
    // Product.images/imageKeys) - deliberately chosen so a single image
    // can be added/removed without keeping two arrays index-synced,
    // since this array is edited more dynamically (add/remove one at a
    // time via the Purchase Entry image modal) than Product's. Same S3
    // architecture as Product images (putObject/deleteObject) - never
    // raw/base64 image data stored in Mongo. Genuinely dynamic length:
    // 0, 1, 2, 10+ images, no fixed image1/image2/image3 slots.
    // `position` is a manually-entered, explicit 1-based display order
    // (staff types "1", "2", "3"... at Purchase Create/Edit time to say
    // which photo the storefront shows first) - NOT derived from array
    // index or upload order. The array itself is always kept sorted by
    // `position` ascending (see SerialImageModal.jsx), so images[0] is
    // always position 1, but `position` is still stored explicitly per
    // the storefront/e-commerce app's own contract for ordering photos.
    images: {
      type: [
        {
          url: { type: String, required: true, trim: true },
          key: { type: String, required: true, trim: true },
          name: { type: String, default: "", trim: true },
          position: { type: Number, default: 1, min: 1 },
          _id: false,
        },
      ],
      default: [],
    },

    // Separate from `description` above by design - description is
    // meant as the unit's condition/cosmetic note (customer-relevant,
    // e.g. "small scratch"), notes is free-form internal/staff-facing
    // text (e.g. "warranty transferred from previous owner", "customer
    // requested faster shipping") - two distinct fields, not aliases of
    // each other. Same per-unit ownership rule as description/images:
    // entered at Purchase time, one row per physical unit, never a
    // Product-level field.
    notes: {
      type: String,
      default: "",
      trim: true,
    },

    // Per-unit checkbox toggle, entered at Purchase time alongside
    // description/images/notes above - same ownership rule (this
    // physical unit's own record, never a Product-level field).
    mdm: {
      type: Boolean,
      default: false,
    },

    // Per-unit iCloud checkbox - same rules as mdm above (entered at
    // Purchase time, this physical unit's own record).
    icloud: {
      type: Boolean,
      default: false,
    },

    // E-commerce website visibility only (ERP Inventory always shows the
    // unit). Units created before this field existed have no value and
    // stay visible - public queries match `showOnStorefront: { $ne: false }`.
    showOnStorefront: {
      type: Boolean,
      default: true,
    },

    // Output GST (margin-scheme) is NOT decided or stored at purchase
    // time - it's a different concept from purchaseGstPercent above,
    // read fresh from GstConfig.marginSchemeRate at the moment of sale
    // and stamped onto the Sale document itself (Sale.items[].gstPercent),
    // never onto this record. This field is intentionally left
    // unpopulated/vestigial as of the GST redesign - createSale no
    // longer reads it (see createSale.controller.js).
    saleGstPercent: {
      type: Number,
      default: 0,
    },

    soldAt: {
      type: Date,
      default: null,
    },
    saleId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Sale",
      default: null,
    },
    transferredAt: {
      type: Date,
      default: null,
    },
    receivedAt: {
      type: Date,
      default: null,
    },
    // ============================================================
    // RECEIVE CONDITION AUDIT (DAMAGED / MISSING)
    // ============================================================
    // Free-text reason captured at receive time when this unit is
    // marked DAMAGED or MISSING instead of AVAILABLE - never set for a
    // GOOD receive.
    remarks: {
      type: String,
      default: "",
      trim: true,
    },
    // Who/when recorded the current status (GOOD/DAMAGED/MISSING) at
    // receive time - separate from receivedAt so a future correction
    // (via a new movement, never an edit) still has its own trail.
    conditionUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    conditionUpdatedAt: {
      type: Date,
      default: null,
    },
    isDeleted: {
      type: Boolean,
      default: false,
    },

    // ============================================================
    // PURCHASE RETURN (vendor return) - set only when status flips to
    // RETURNED_TO_VENDOR, at the moment a PurchaseReturn is APPROVED
    // (never at request time - see PurchaseReturn.modal.js). Mirrors
    // soldAt/saleId's own pairing above.
    // ============================================================
    returnedToVendorAt: {
      type: Date,
      default: null,
    },
    purchaseReturnId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PurchaseReturn",
      default: null,
    },

    // ============================================================
    // SERIAL REPURCHASE - the same physical unit bought again after it
    // was RETURNED_TO_VENDOR. Every purchase keeps its own record (so the
    // earlier purchase / purchase-return history is never rewritten);
    // only ONE record per serial is the current one. When a repurchase
    // happens, the earlier record is marked isCurrentRecord: false with
    // supersededAt / supersededByPurchaseId, inside the purchase's own
    // transaction (purchaseItemProcessor.service.js). Records created
    // before this field existed have no value and count as current
    // (queries use { isCurrentRecord: { $ne: false } }).
    // ============================================================
    isCurrentRecord: {
      type: Boolean,
      default: true,
    },
    supersededAt: {
      type: Date,
      default: null,
    },
    supersededByPurchaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Purchase",
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

// ============================================================
// INDEXES
// ============================================================
// A physical serial number can have only ONE current record. Earlier
// records of the same unit (vendor-returned, then purchased again) are
// kept as history with isCurrentRecord: false and are not part of this
// index. Partial on isDeleted:false as before, so a soft-deleted record's
// serial doesn't permanently block reuse.
//
// MIGRATION: this replaces the old index "serialNumber_1" (partial on
// isDeleted:false only). Records created before isCurrentRecord existed
// must be backfilled with isCurrentRecord: true, and the old index must
// be dropped by hand - until it is dropped, a repurchase is still
// rejected by the database. See the migration notes for this change.
productSerialSchema.index(
  { serialNumber: 1 },
  {
    name: "serialNumber_current_unique",
    unique: true,
    partialFilterExpression: { isDeleted: false, isCurrentRecord: true },
  }
);

// Keep these for query performance (no explicit indexes per requirement)
// productSerialSchema.index({ productId: 1, status: 1 });
// productSerialSchema.index({ currentBranchId: 1, status: 1 });
// productSerialSchema.index({ purchaseId: 1 });

// Powers the Pending Receive list's serialized-side aggregation (grouped
// by purchase + assigned branch) and the receive-detail/validation
// lookups (purchase + branch scoped serial fetch) - added for the
// Pending Receive backend enhancement.
productSerialSchema.index({ purchaseId: 1, assignedBranchId: 1 });

const ProductSerial = mongoose.model("ProductSerial", productSerialSchema);

export default ProductSerial;


