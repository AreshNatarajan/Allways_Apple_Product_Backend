import mongoose from "mongoose";
import { settlementDetailSchema as tradeInSettlementDetailSchema } from "./SaleTradeIn.modal.js";

// ============================================================
// PAYMENT DETAILS
// ============================================================

const paymentDetailSchema = new mongoose.Schema(
  {
    amount: {
      type: Number,
      required: true,
      min: 0,
    },

    paymentDate: {
      type: Date,
      default: Date.now,
    },

    paymentMethod: {
      type: String,
      enum: ["CASH", "UPI", "CARD", "NET_BANKING", "CHEQUE", "EMI"],
      default: "CASH",
    },

    // CARD rows only - the customer's card convenience fee, paid on top
    // of `amount`. Never counted in paidAmount (see
    // services/sale/cardCharges.js).
    cardCharge: {
      type: Number,
      default: 0,
      min: 0,
    },

    notes: {
      type: String,
      default: "",
      trim: true,
    },

    // Legacy single-file field - kept ONLY so a payment recorded before
    // multi-evidence support still reads back correctly (never written
    // to by new code; see `attachments` below, the current field).
    attachment: {
      type: String,
      default: null,
    },

    // Dynamic list of evidence files (0, 1, 2+) - a single logged
    // payment amount can legitimately be made up of more than one
    // transaction on the same method (e.g. two separate UPI transfers
    // that together equal this row's amount), so each gets its own
    // proof screenshot attached to this ONE row instead of forcing a
    // whole extra payment row per screenshot.
    attachments: {
      type: [
        {
          url: { type: String, required: true, trim: true },
          key: { type: String, default: null, trim: true },
          name: { type: String, default: "", trim: true },
          _id: false,
        },
      ],
      default: [],
    },

    // Who actually handled this specific payment - full audit trail
    // for multi-user cash handling. Optional/unset on payments
    // recorded before this field existed, and until the corresponding
    // controller work populates it from req.user - kept non-required
    // here so today's existing payment-recording flow (which doesn't
    // set this yet) isn't broken by this schema-only change. Never
    // affects freeze logic - paymentDetails stays outside
    // SALE_FROZEN_FIELDS regardless.
    handledBy: {
      userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      name: {
        type: String,
        default: "",
      },
      role: {
        type: String,
        default: "",
      },
    },
  },
  { _id: false },
);

// Customer-specific special pricing on a serial line (see
// services/sale/customerSpecialPricing.js). Informational snapshot frozen
// when the line is priced: the line's own sellingPrice / discount /
// finalAmount / profit stay the money fields, and
// specialDiscount + additionalDiscount === the line's discount.
// Absent on every line without special pricing (all older sales too).
const specialPricingLineSchema = new mongoose.Schema(
  {
    source: { type: String, enum: ["CUSTOMER_SPECIAL"], required: true },
    listPrice: { type: Number, default: 0, min: 0 },
    specialPrice: { type: Number, default: 0, min: 0 },
    // Margin used for this line - Super Admin only in API output.
    marginApplied: { type: Number, default: 0, min: 0 },
    specialDiscount: { type: Number, default: 0, min: 0 },
    additionalDiscount: { type: Number, default: 0, min: 0 },
  },
  { _id: false },
);

// ============================================================
// SALE ITEM
// ============================================================

const saleItemSchema = new mongoose.Schema(
  {
    // ----------------------------------------------------------
    // PRODUCT
    // ----------------------------------------------------------

    productId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Product",
      required: true,
    },

    productCode: {
      type: String,
      default: "",
      trim: true,
    },

    modelNumber: {
      type: String,
      default: "",
      trim: true,
    },

    productName: {
      type: String,
      default: "",
      trim: true,
    },

    isSerialized: {
      type: Boolean,
      required: true,
    },

    // ----------------------------------------------------------
    // SERIALIZED PRODUCT
    // ----------------------------------------------------------

    productSerialId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ProductSerial",
      default: null,
    },

    serialNumber: {
      type: String,
      default: "",
      trim: true,
    },

    // ----------------------------------------------------------
    // NON-SERIALIZED PRODUCT / BATCH
    // ----------------------------------------------------------

    // A non-serialized sale line always represents exactly one batch
    // (matches the barcode-scan-driven flow - scanning AAP20WCH-B001
    // identifies one specific batch; a second batch becomes a second
    // line, never merged into this one). These flat fields are what
    // new sales populate going forward.
    batchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Batch",
      default: null,
    },

    batchNumber: {
      type: String,
      default: "",
      trim: true,
    },

    barcode: {
      type: String,
      default: "",
      trim: true,
    },

    purchaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Purchase",
      default: null,
    },

    purchaseNumber: {
      type: String,
      default: "",
      trim: true,
    },

    // DEPRECATED - kept only so historical Sale documents created
    // before the one-batch-per-line change remain fully readable
    // through this model without a data migration. Never populated by
    // new sales; do not remove without a schema-version-aware read
    // path, since old financial records must never be rewritten to
    // fit a newer shape.
    batches: [
      {
        batchId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Batch",
          required: true,
        },

        batchNumber: {
          type: String,
          required: true,
          trim: true,
        },

        barcode: {
          type: String,
          required: true,
          trim: true,
        },

        purchaseId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Purchase",
          default: null,
        },

        purchaseNumber: {
          type: String,
          default: "",
          trim: true,
        },

        quantity: {
          type: Number,
          required: true,
          min: 1,
        },

        purchasePrice: {
          type: Number,
          required: true,
          min: 0,
        },

        sellingPrice: {
          type: Number,
          required: true,
          min: 0,
        },

        profit: {
          type: Number,
          default: 0,
          min: 0,
        },
      },
      { _id: false },
    ],

    // ----------------------------------------------------------
    // QUANTITY
    // ----------------------------------------------------------

    quantity: {
      type: Number,
      default: 1,
      min: 1,
    },

    // ----------------------------------------------------------
    // PRICE
    // ----------------------------------------------------------

    purchasePrice: {
      type: Number,
      default: 0,
      min: 0,
    },

    sellingPrice: {
      type: Number,
      required: true,
      min: 0,
    },

    // ----------------------------------------------------------
    // DISCOUNT
    // ----------------------------------------------------------

    discount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // ----------------------------------------------------------
    // GST
    // ----------------------------------------------------------

    gstApplicable: {
      type: Boolean,
      default: false,
    },

    gstPercent: {
      type: Number,
      default: 0,
      min: 0,
    },

    gstAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Real input GST credit (ITC) for THIS line, frozen at sale time -
    // non-serialized only, mirroring Purchase.items/BatchStock's own
    // purchaseGstPercent (the batch's genuine purchase-time rate).
    // Always 0 for a serialized line: second-hand purchases never carry
    // an input GST value under the margin scheme (see
    // ProductSerial.modal.js/createPurchase.controller.js). Distinct
    // from gstPercent/gstAmount above, which are the OUTPUT rate/amount
    // charged to the customer at sale time - this pair is never added
    // to what the customer pays, it only offsets what's owed to the
    // government (see getProfitLoss.controller.js's GST-payable math).
    purchaseGstPercent: {
      type: Number,
      default: 0,
      min: 0,
    },

    purchaseGstAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    hsnCode: {
      type: String,
      default: "",
      trim: true,
    },

    // ----------------------------------------------------------
    // AMOUNTS
    // ----------------------------------------------------------

    subtotal: {
      type: Number,
      default: 0,
      min: 0,
    },

    finalAmount: {
      type: Number,
      required: true,
      min: 0,
    },

    // ----------------------------------------------------------
    // PROFIT
    // ----------------------------------------------------------
    // Deliberately NOT min:0 - a genuine loss sale (clearance, damaged
    // stock, a bad buy) computes a negative profit in
    // createSale.controller.js and must still be allowed to save. A
    // min:0 constraint here would throw a ValidationError on any loss
    // sale and silently block it from being recorded at all.

    profit: {
      type: Number,
      default: 0,
    },

    profitAfterGst: {
      type: Number,
      default: 0,
    },

    // Customer-specific special pricing snapshot (serialized lines only).
    pricing: {
      type: specialPricingLineSchema,
      default: undefined,
    },

    // ----------------------------------------------------------
    // COMPLIMENTARY ITEMS (serialized only - never populated/shown
    // for a non-serialized line)
    // ----------------------------------------------------------
    // Tracks which of the standard complimentary accessories were
    // actually handed to the customer at sale time - staff sometimes
    // forget one at the counter, so unchecked means "still owed to
    // this customer", not "doesn't apply". Editable later via Sale
    // Edit once the missed item is actually given.
    complimentary: {
      bag: { type: Boolean, default: false },
      hub: { type: Boolean, default: false },
      msOffice: { type: Boolean, default: false },
      case: { type: Boolean, default: false },
      temperGlass: { type: Boolean, default: false },
      cable: { type: Boolean, default: false },
      adapter: { type: Boolean, default: false },
    },
    // Accessories EXPLICITLY marked as owed to the customer but not yet
    // handed over - tracked separately from `complimentary` (= given)
    // above, whose meaning is unchanged. An accessory is pending only
    // when complimentaryPending.<key> is true AND complimentary.<key> is
    // not; an unchecked given box on its own never means pending. Old
    // sales have no value here (= nothing pending). See
    // services/sale/complimentaryPending.js and
    // PATCH /sale/:id/complimentary.
    complimentaryPending: {
      bag: { type: Boolean, default: false },
      hub: { type: Boolean, default: false },
      msOffice: { type: Boolean, default: false },
      case: { type: Boolean, default: false },
      temperGlass: { type: Boolean, default: false },
      cable: { type: Boolean, default: false },
      adapter: { type: Boolean, default: false },
    },
  },
  { _id: false },
);

// ============================================================
// SALE
// ============================================================

const salesSchema = new mongoose.Schema(
  {
    saleNumber: {
      type: String,
      unique: true,
      required: true,
      trim: true,
    },

    // ----------------------------------------------------------
    // BRANCH
    // ----------------------------------------------------------

    branchId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Branch",
      required: true,
    },

    // ----------------------------------------------------------
    // CUSTOMER
    // ----------------------------------------------------------

    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Customer",
      required: true,
    },

    // Customer details exactly as they were at the moment of sale -
    // protects historical invoices from later Customer edits.
    // Optional/unset on documents created before this field existed.
    customerSnapshot: {
      name: { type: String, default: "" },
      mobile: { type: String, default: "" },
      email: { type: String, default: "" },
      address: { type: String, default: "" },
      gstNumber: { type: String, default: "" },
    },

    // Customer special pricing that applied to this sale when it was
    // created (or when Sale Edit changed the customer): later lines added
    // or swapped in by Sale Edit / Replacement follow this snapshot, never
    // today's settings, so a settings change never re-prices a sale.
    // Absent when the customer had no active special pricing.
    specialPricing: {
      type: new mongoose.Schema(
        {
          applied: { type: Boolean, default: false },
          customerId: { type: mongoose.Schema.Types.ObjectId, ref: "Customer", default: null },
          // Super Admin only in API output.
          marginApplied: { type: Number, default: 0, min: 0 },
          appliedAt: { type: Date, default: null },
        },
        { _id: false },
      ),
      default: undefined,
    },

    // ----------------------------------------------------------
    // DATE
    // ----------------------------------------------------------

    saleDate: {
      type: Date,
      default: Date.now,
    },

    // ----------------------------------------------------------
    // ITEMS
    // ----------------------------------------------------------

    items: {
      type: [saleItemSchema],
      required: true,
      validate: {
        validator: function (items) {
          return items.length > 0;
        },
        message: "Sale must contain at least one item",
      },
    },

    // ----------------------------------------------------------
    // TOTALS
    // ----------------------------------------------------------

    subtotalAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    totalDiscount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // The part of totalDiscount that came from customer special pricing
    // (Σ items[].pricing.specialDiscount). Informational: the rest of
    // totalDiscount is additional discount. 0 on every other sale.
    totalSpecialDiscount: {
      type: Number,
      default: 0,
      min: 0,
    },

    totalGstAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Sum of every non-serialized line's real input GST/ITC (see
    // saleItemSchema.purchaseGstAmount) - always 0 for a sale made up
    // entirely of serialized units. Lets reports (getProfitLoss's trend
    // bucketing in particular) compute a period's true net GST payable
    // without re-querying item-level detail.
    totalPurchaseGstAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Deliberately NOT min:0 - see the matching comment on
    // saleItemSchema.profit above. A sale can legitimately net to an
    // overall loss (e.g. every line sold at/below cost).
    totalProfit: {
      type: Number,
      default: 0,
    },

    totalProfitAfterGst: {
      type: Number,
      default: 0,
    },

    totalAmount: {
      type: Number,
      required: true,
      min: 0,
    },

    // ----------------------------------------------------------
    // PAYMENT
    // ----------------------------------------------------------

    paymentDetails: {
      type: [paymentDetailSchema],
      default: [],
    },

    // Sum of paymentDetails[].cardCharge - the card convenience fee. Kept
    // OUT of totalAmount (products only - P&L/GST/sales reports); the
    // customer pays totalAmount + convenienceFee. See
    // services/sale/cardCharges.js.
    convenienceFee: {
      type: Number,
      default: 0,
      min: 0,
    },

    // PAID / PARTIAL / UNPAID (never "PENDING" - "pending" is
    // ambiguous with pendingAmount, which is also >0 for PARTIAL).
    // UNPAID = paidAmount 0 and pendingAmount === totalAmount.
    paymentStatus: {
      type: String,
      enum: ["PAID", "PARTIAL", "UNPAID"],
      default: "UNPAID",
    },

    paidAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    pendingAmount: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Running total credited off pendingAmount by post-sale trade-ins
    // (see SaleTradeIn.modal.js/createSaleTradeIn.controller.js) - kept
    // for display/audit only, pendingAmount itself is what's actually
    // decremented. Deliberately separate from tradeInTotalValue below,
    // which is create-time-only and already folded into
    // netPayableAmount instead.
    tradeInCreditApplied: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Running total credited off pendingAmount by customer returns on an
    // unpaid / part-paid sale (SaleReturn.saleBalanceOffset - see
    // createSaleReturn.controller.js). Same pattern as
    // tradeInCreditApplied: pendingAmount itself is decremented, this
    // keeps the audit trail. A sale whose balance was cleared this way is
    // shown as "Settled by return" (display only; paymentStatus stays in
    // its PAID / PARTIAL / UNPAID enum).
    returnCreditApplied: {
      type: Number,
      default: 0,
      min: 0,
    },

    // ----------------------------------------------------------
    // TYPE 2 EXCHANGE (TRADE-IN) - customer gives us one or more old
    // products (never ones of ours, no prior history here) as part-
    // payment against this sale. Dynamic/Purchase-Entry-like: any
    // number of serialized and/or non-serialized items, each received
    // into real inventory via services/sale/tradeInProcessor.service.js
    // (which reuses purchaseItemProcessor.service.js's own item-
    // processing/inventory-creation code - see that file's own
    // comments). Deliberately NOT the same thing as Type 1 Exchange
    // (see SaleExchange.modal.js, a separate top-level collection for
    // swapping an already-sold unit of ours) or a Sale Return - neither
    // of those reads or writes these fields.
    //
    // totalAmount above always stays the raw, un-adjusted gross sale
    // value (P&L/GST reporting integrity, and so the original amount
    // is never lost) - netPayableAmount is the figure paidAmount/
    // pendingAmount/paymentStatus are actually computed against
    // whenever tradeInEnabled is true (see createSale.controller.js).
    tradeInEnabled: {
      type: Boolean,
      default: false,
    },
    // One entry per exchange item, each with its own agreed
    // purchasePrice (the acquisition/exchange value that becomes that
    // item's real ProductSerial/BatchStock.purchasePrice - its future
    // COGS basis) - productSerialId/batchStockId point at the actual
    // created inventory record.
    tradeInItems: {
      type: [
        {
          productId: { type: mongoose.Schema.Types.ObjectId, ref: "Product", required: true },
          productName: { type: String, default: "" },
          isSerialized: { type: Boolean, default: false },
          serialNumber: { type: String, default: "" },
          quantity: { type: Number, default: 1 },
          purchasePrice: { type: Number, default: 0, min: 0 },
          sellingPrice: { type: Number, default: 0, min: 0 },
          productSerialId: { type: mongoose.Schema.Types.ObjectId, ref: "ProductSerial", default: null },
          batchStockId: { type: mongoose.Schema.Types.ObjectId, ref: "BatchStock", default: null },
          // EXTERNAL (default, every existing entry) = Type 1: a customer's
          // item received into stock via a new CUSTOMER_EXCHANGE Purchase.
          // SHOWROOM_UNIT = Type 2: one of OUR OWN previously-sold serials
          // coming back - the existing ProductSerial is reused (no new
          // Purchase/serial); showroomExchangeId points at its
          // SaleShowroomExchange history record. purchasePrice on such an
          // entry is the staff-entered exchange value.
          exchangeKind: { type: String, enum: ["EXTERNAL", "SHOWROOM_UNIT"], default: "EXTERNAL" },
          showroomExchangeId: { type: mongoose.Schema.Types.ObjectId, ref: "SaleShowroomExchange", default: null },
          _id: false,
        },
      ],
      default: [],
    },
    // The one synthetic Purchase (source: "CUSTOMER_EXCHANGE") covering
    // every tradeInItems entry above - see tradeInProcessor.service.js.
    tradeInPurchaseId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Purchase",
      default: null,
    },
    // Sum of every tradeInItems entry's purchasePrice (x quantity for
    // non-serialized) - kept denormalized for quick reference/reporting
    // rather than re-summing tradeInItems every time it's needed.
    tradeInTotalValue: {
      type: Number,
      default: 0,
      min: 0,
    },

    // null when no trade-in - "0" would be indistinguishable from a
    // genuinely free sale, so absence is modeled as null, not 0.
    netPayableAmount: {
      type: Number,
      default: null,
      min: 0,
    },

    // ----------------------------------------------------------
    // SALE-TIME EXCHANGE SETTLEMENT (services/sale/tradeInSettlement.js)
    // Set only for an Exchange (Type 1 trade-in) at Sale Create; null on
    // every sale without one, on older sales and on a Replacement.
    //   CUSTOMER_PAYS  sale amount > trade-in value: the customer pays the
    //                  difference (netPayableAmount).
    //   SHOWROOM_PAYS  trade-in value > sale amount: the showroom pays the
    //                  customer tradeInRefundAmount, recorded in
    //                  tradeInRefundDetails (cash OUT). netPayableAmount 0.
    //   SETTLED        equal values: nothing to pay either way.
    // A post-sale trade-in keeps its own refund on SaleTradeIn - never here.
    tradeInSettlementDirection: {
      type: String,
      enum: ["CUSTOMER_PAYS", "SHOWROOM_PAYS", "SETTLED", null],
      default: null,
    },
    tradeInRefundAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    // Sums to exactly tradeInRefundAmount; empty unless SHOWROOM_PAYS.
    tradeInRefundDetails: {
      type: [tradeInSettlementDetailSchema],
      default: [],
    },

    // ----------------------------------------------------------
    // ACCOUNTABILITY: HANDLED-BY / SELFIE / EOD APPROVAL
    // ----------------------------------------------------------
    // Sale-level "who physically handled this at the counter" -
    // distinct from paymentDetailSchema.handledBy above (a per-payment
    // audit entry). Sale has no CENTRAL/BRANCH poType split like
    // Purchase - every sale ties to req.user.branchId regardless of
    // role, so the mandatory-vs-optional line is drawn purely on role
    // in createSale.controller.js (mandatory when the creator isn't
    // SUPER_ADMIN, optional/unset for SUPER_ADMIN). Never trusted as
    // raw name/role from the client - resolved server-side from a
    // submitted userId, same pattern as customerSnapshot.
    handledBy: {
      userId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
      },
      name: {
        type: String,
        default: "",
      },
      role: {
        type: String,
        default: "",
      },
    },
    // Camera-only proof-of-presence photo, mandatory whenever handledBy
    // is mandatory, unset for a SUPER_ADMIN-created sale. Uploaded to
    // S3 before this document exists (see uploadSaleSelfie.controller.js).
    selfie: {
      key: { type: String, default: "" },
      url: { type: String, default: "" },
      uploadedAt: { type: Date, default: null },
    },
    // EOD (End of Day) audit-only review status - SUPER_ADMIN reviews
    // a non-SUPER_ADMIN-created sale after the fact for fraud/
    // accountability verification, from the sale's own detail page
    // (see reviewSale.controller.js). Deliberately NEVER touches stock,
    // payment, invoice, or GST - those are already final by sale time.
    // Stays null for a SUPER_ADMIN-created sale, which is out of EOD
    // review's scope entirely (a trusted, direct entry).
    processStatus: {
      type: String,
      enum: ["PENDING_REVIEW", "APPROVED", "REJECTED"],
      default: null,
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    reviewedAt: {
      type: Date,
      default: null,
    },

    // ----------------------------------------------------------
    // SIGNATURE
    // ----------------------------------------------------------

    signatureFile: {
      type: String,
      default: null,
    },

    // ----------------------------------------------------------
    // SYSTEM INVOICE - generated CLIENT-SIDE now (the frontend renders
    // its own invoice template - src/utils/Template/Invoice.jsx - into a
    // PDF and uploads it), not server-side like Purchase's own
    // systemInvoiceFile still is. Set via PATCH /sale/:id/invoice (see
    // setSaleInvoiceFile.controller.js) - the first-time generation still
    // only ever happens once per sale; a later `regenerate: true` call on
    // that same endpoint is the one deliberate exception, letting staff
    // re-render an older sale's invoice against the CURRENT template
    // (e.g. after the template itself was updated) without touching any
    // other field on the sale. systemInvoiceUpdatedBy/At only ever get
    // stamped by that regenerate path - they stay null for a sale still
    // on its original, first-generated invoice.
    // ----------------------------------------------------------

    systemInvoiceFile: {
      type: String,
      default: null,
    },

    systemInvoiceUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    systemInvoiceUpdatedAt: {
      type: Date,
      default: null,
    },

    // Which Global Settings Terms & Conditions version the stored PDF
    // (systemInvoiceFile) carries: the GstConfig.invoice.termsUpdatedAt
    // that came in the SAME settings response the PDF's terms were taken
    // from, sent with the file by setSaleInvoiceFile.controller.js and
    // replaced together with it on every generation / regeneration, so it
    // always describes the PDF that is stored now. null = that PDF has no
    // Terms & Conditions page (none configured, or generated before this
    // field existed).
    invoiceTermsVersion: {
      type: Date,
      default: null,
    },

    // ----------------------------------------------------------
    // CUSTOMER-FACING ACCESS TOKEN - the customer-facing frontend
    // (shopping-commerce, /customer/:token) is the ONLY thing this
    // authorizes: read-only access to THIS one sale's own public-safe
    // fields (see getPublicSaleByToken.controller.js), nothing else -
    // never the ERP itself, never any other sale, never staff/branch-
    // management data. Generated once, lazily, the first time this
    // sale's invoice email is sent (setSaleInvoiceFile.controller.js) -
    // most sales are never emailed, so most sales never get one.
    // crypto.randomBytes, never derived from saleId/customerId/a
    // timestamp/an incrementing number - see that controller for the
    // generation itself.
    // ----------------------------------------------------------

    // No default: a stored null IS indexed by the unique+sparse index
    // below (sparse only skips a MISSING field), so every token-less sale
    // would collide with the first one ("Duplicate sale number" on a fresh
    // database). Left absent until setSaleInvoiceFile generates a token.
    customerAccessToken: {
      type: String,
    },

    // Short code for the "Copy Message" invoice link (<base>/i/<code>,
    // see services/sale/customerShortLink.js). Not a credential of its
    // own - it only ever resolves to THIS sale's current
    // customerAccessToken, so a deleted sale or a cleared token makes it
    // dead too. Set once, never re-pointed at another sale. No default:
    // the field is simply absent until staff first copy the message.
    customerShortCode: {
      type: String,
    },

    // ----------------------------------------------------------
    // STATUS
    // ----------------------------------------------------------

    status: {
      type: String,
      enum: ["DRAFT", "COMPLETED", "CANCELLED"],
      default: "COMPLETED",
    },

    // ----------------------------------------------------------
    // NOTES
    // ----------------------------------------------------------

    notes: {
      type: String,
      default: "",
      trim: true,
    },

    // ----------------------------------------------------------
    // AUDIT
    // ----------------------------------------------------------

    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },

    // ----------------------------------------------------------
    // FLAGS
    // ----------------------------------------------------------

    isCancelled: {
      type: Boolean,
      default: false,
    },

    isActive: {
      type: Boolean,
      default: true,
    },

    isDeleted: {
      type: Boolean,
      default: false,
    },

    deletedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

// ============================================================
// INDEXES
// ============================================================

// saleNumber already has unique: true (field-level) - no redundant
// explicit index() call for it (matches Purchase.modal.js's convention,
// which also relies solely on the field-level unique index).
// Every list/stats query filters on isDeleted first (see
// getAllSalesController), so every compound index leads with it -
// matches the convention already proven on Purchase.modal.js.
salesSchema.index({ isDeleted: 1, saleDate: -1 });
salesSchema.index({ isDeleted: 1, branchId: 1 });
salesSchema.index({ isDeleted: 1, customerId: 1 });
salesSchema.index({ isDeleted: 1, paymentStatus: 1 });
salesSchema.index({ isDeleted: 1, status: 1 });
// Supports the EOD review filter on a sale's own detail page.
salesSchema.index({ isDeleted: 1, processStatus: 1 });
// Supports getProfitLoss.controller.js's actual query shape - every
// aggregation there filters on all four of these together
// (isDeleted/status/branchId/saleDate-range), several times per
// request. None of the single-field indexes above cover this compound
// filter, so this is added specifically for that report's performance.
salesSchema.index({ isDeleted: 1, status: 1, branchId: 1, saleDate: -1 });
// Public customer-access lookup (getPublicSaleByToken.controller.js) -
// sparse since most sales never get emailed and so never get a token;
// unique as a hard backstop alongside the crypto-random generation
// itself, so a collision could never silently grant access to the
// wrong sale.
// Partial (not sparse): the field has `default: null`, and a sparse index
// still indexes explicit nulls - so a 2nd sale with a null token hit
// E11000 on { customerAccessToken: null }. Only real, non-empty string
// tokens are indexed/unique here ($type string + $gt "" keeps only
// non-empty strings, so null, missing and "" are all excluded). The explicit name
// differs from the old default "customerAccessToken_1" on purpose: it lets
// the new index be created alongside the old sparse one and the old one
// dropped afterwards - see the migration notes handed over with this fix.
salesSchema.index(
  { customerAccessToken: 1 },
  {
    name: "customerAccessToken_partial_unique",
    unique: true,
    partialFilterExpression: { customerAccessToken: { $type: "string", $gt: "" } },
  }
);
// Short-link lookup (resolveCustomerShortLink) - unique so two sales can
// never share a code (a generation collision fails the write and is
// retried with a fresh code). Partial on string values: only sales that
// actually have a code are indexed.
salesSchema.index(
  { customerShortCode: 1 },
  { unique: true, partialFilterExpression: { customerShortCode: { $type: "string" } } }
);

// ============================================================
// FIELD-LEVEL HISTORICAL FREEZE
// ============================================================
// A sale is editable while it's a DRAFT. Once it leaves DRAFT
// (COMPLETED or CANCELLED - anything other than DRAFT represents a
// finalized transaction, not a work-in-progress one), branchId can
// never be rewritten - a sale can't retroactively move to a different
// branch's stock. Payment collection and status transitions are real,
// legitimate workflows that continue after completion, so those stay
// mutable, as always.
//
// items/totals/customerId/customerSnapshot/saleDate used to be frozen
// here too, but Sale Edit (updateSale.controller.js) now needs to be
// able to genuinely correct an already-sold line (swap the wrong
// unit/batch, fix a price, reassign the customer, correct the date) -
// mirrors PURCHASE_FROZEN_FIELDS's identical collapse once Purchase
// Edit needed the same. updateSale.controller.js itself is the
// enforcement point now: every correction reverses the old unit/batch's
// stock effect and reapplies the new one in the same transaction (see
// that controller for the real guardrails - unit/batch availability
// re-validation, EOD re-review on every edit, full audit trail via
// SaleEditHistory).
const SALE_FROZEN_FIELDS = [
  "branchId",
];

// Captures the persisted status at load time, before any in-memory
// modification - post('init') fires only when a document is hydrated
// from the database (not on `new Sale()`/.create()), so this never
// runs for a genuinely new document.
salesSchema.post("init", function () {
  this.$locals.wasFrozen = this.status !== "DRAFT";
});

// Promise-style middleware (no `next` parameter) - Mongoose 9 removed
// callback-style hooks entirely; a `next` argument is simply never
// passed, regardless of function signature. Throwing rejects.
salesSchema.pre("save", function () {
  if (this.isNew) return;
  if (!this.$locals.wasFrozen) return;

  const modifiedFrozenFields = SALE_FROZEN_FIELDS.filter((field) => this.isModified(field));
  if (modifiedFrozenFields.length > 0) {
    throw new Error(
      `Cannot modify ${modifiedFrozenFields.join(", ")} on a sale that is no longer DRAFT - ` +
      `these fields are frozen once a sale is finalized. Payment fields and status remain editable.`
    );
  }
});

// ============================================================
// QUERY-LEVEL FREEZE PROTECTION
// ============================================================
// Same reasoning as Purchase: updateOne/updateMany/findOneAndUpdate
// never construct a Document and never trigger pre('save'), so they
// bypass the guard above entirely. No controller currently does this
// against Sale (confirmed by a full-backend search - there is no
// update route for Sale at all today), but the guard is added
// proactively here for the same reason it's needed on Purchase, so a
// future update-style Sale controller can't silently reintroduce the
// same bypass.
async function guardSaleQueryUpdate() {
  const update = this.getUpdate() || {};
  const touchedPaths = new Set();

  for (const key of Object.keys(update)) {
    if (key.startsWith("$")) {
      for (const path of Object.keys(update[key] || {})) {
        touchedPaths.add(path.split(".")[0]);
      }
    } else {
      touchedPaths.add(key.split(".")[0]);
    }
  }

  const touchedFrozen = SALE_FROZEN_FIELDS.filter((f) => touchedPaths.has(f));
  if (touchedFrozen.length === 0) return;

  const nonDraftMatchCount = await this.model.countDocuments({
    ...this.getQuery(),
    status: { $ne: "DRAFT" },
  });

  if (nonDraftMatchCount > 0) {
    throw new Error(
      `Cannot modify ${touchedFrozen.join(", ")} via a query-level update - this would affect ` +
      `at least one sale that is no longer DRAFT, where these fields are frozen.`
    );
  }
}

salesSchema.pre("updateOne", { document: false, query: true }, guardSaleQueryUpdate);
salesSchema.pre("updateMany", guardSaleQueryUpdate);
salesSchema.pre("findOneAndUpdate", guardSaleQueryUpdate);

// ============================================================
// HARD-DELETE PROTECTION
// ============================================================
// Soft-delete only (isDeleted/deletedAt) - no legitimate hard-delete
// workflow exists at any stage of a Sale's lifecycle.
const SALE_HARD_DELETE_ERROR = new Error(
  "Sale records cannot be hard-deleted - use the soft-delete (isDeleted/deletedAt) workflow instead."
);

salesSchema.pre("deleteOne", { document: false, query: true }, function () {
  throw SALE_HARD_DELETE_ERROR;
});
salesSchema.pre("deleteMany", function () {
  throw SALE_HARD_DELETE_ERROR;
});
salesSchema.pre("findOneAndDelete", function () {
  throw SALE_HARD_DELETE_ERROR;
});
salesSchema.pre("deleteOne", { document: true, query: false }, function () {
  throw SALE_HARD_DELETE_ERROR;
});

// ============================================================
// MODEL
// ============================================================

const Sale = mongoose.model("Sale", salesSchema);

export default Sale;


