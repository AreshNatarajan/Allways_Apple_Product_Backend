// controllers/sale/createSale.controller.js
import { itcPercentForBatchStock } from "../../services/sale/tradeInItc.js";
import { effectiveSerialCost } from "../../services/inventory/serialCostBasis.js";
import { normalizeCardCharge, validateCardCharge, sumConvenienceFee } from "../../services/sale/cardCharges.js";
import mongoose from "mongoose";
import Sale from "../../models/Sale.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import Inventory from "../../models/Inventory.modal.js";
import Product from "../../models/Product.modal.js";
import Purchase from "../../models/Purchase.modal.js";
import BatchStock from "../../models/BatchStock.model.js";
import User from "../../models/User.js";
import Customer from "../../models/Customer.modal.js";
import { recordStockMovement } from "../../services/purchase/recordStockMovement.js";
import { getOrCreateGstConfig } from "../../services/gstConfig/getOrCreateGstConfig.js";
import { generateDocumentNumber } from "../../services/documentNumber.service.js";
import { processTradeIn } from "../../services/sale/tradeInProcessor.service.js";
import { computeTradeInSettlement, validateRefundSettlementDetails, SALE_CREATE_REFUND_MESSAGES } from "../../services/sale/tradeInSettlement.js";
import { sanitizePendingFlags } from "../../services/sale/complimentaryPending.js";
import { loadCustomerSpecialPricing, checkCustomerBranch } from "../../services/sale/customerPricingRule.service.js";
import {
    isSpecialPricingEligibleSerial,
    checkSpecialLine,
    totalSpecialDiscountOf,
    hideSpecialPricingMargins,
} from "../../services/sale/customerSpecialPricing.js";
import {
    isShowroomUnitItem,
    resolveShowroomUnits,
    commitShowroomExchange,
    buildShowroomEmbed,
} from "../../services/sale/showroomExchangeProcessor.service.js";
import {
    successResponse,
    errorResponse,
} from "../../utils/responseHandler.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

// Business rule: a product is never sold below its purchase price. The
// actual price per unit (selling price - discount, before GST) must be at
// least the unit's cost (a Replacement unit: its Current Value).
const fmtAmount = (n) => (Math.round((Number(n) || 0) * 100) / 100).toLocaleString("en-IN", { maximumFractionDigits: 2 });
// The cost figure itself is not put in the message - staff see it.
// eslint-disable-next-line no-unused-vars
const belowCostMessage = (label, actualPerUnit, costPerUnit) =>
    `${label}: the price after discount (${fmtAmount(actualPerUnit)}) is below the purchase price. A product cannot be sold below its purchase price - reduce the discount.`;
const isBelowCost = (actualPerUnit, costPerUnit) => Math.round(Number(actualPerUnit) * 100) < Math.round(Number(costPerUnit) * 100);

export const createSaleController = async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    const user = req.user;
    const branchId = user?.branchId;

    try {
        // ============================================================
        // 1. EXTRACT PAYLOAD
        // ============================================================
        
        const {
            customerId,
            saleDate,
            items,
            paymentDetails = [],
            notes,
            signatureFile,
            status = "COMPLETED",
            // Accountability fields - required whenever the creator isn't
            // SUPER_ADMIN (see §2.5 below), optional for SUPER_ADMIN.
            handledByUserId = null,
            selfie = null,
            // Type 2 Exchange (trade-in) - optional, dynamic (any number
            // of serialized/non-serialized items, Purchase-Entry-like -
            // see tradeInProcessor.service.js). Never confused with Sale
            // Return or Type 1 Exchange (SaleExchange collection),
            // neither of which this payload shape touches.
            tradeInEnabled = false,
            tradeInItems = [],
            // Exchange where the trade-in is worth more than the sale: the
            // refund the showroom pays the customer (same entry shape as a
            // post-sale trade-in's settlementDetails). See
            // services/sale/tradeInSettlement.js.
            tradeInRefundDetails = [],
        } = req.body;

        // ============================================================
        // 2. VALIDATE REQUIRED FIELDS
        // ============================================================
        
        if (!branchId) {
            await session.abortTransaction();
            session.endSession();
            return errorResponse(res, "Branch ID is required", 400);
        }

        if (!customerId) {
            await session.abortTransaction();
            session.endSession();
            return errorResponse(res, "Customer is required", 400);
        }

        if (!items || items.length === 0) {
            await session.abortTransaction();
            session.endSession();
            return errorResponse(res, "Sale items are required", 400);
        }

        const rollback = async (message, statusCode = 400) => {
            await session.abortTransaction();
            session.endSession();
            return errorResponse(res, message, statusCode);
        };

        // ============================================================
        // 2.5 HANDLED-BY / SELFIE VALIDATION (accountability)
        // ============================================================
        // Sale has no CENTRAL/BRANCH poType split like Purchase - every
        // sale ties to req.user.branchId regardless of role, so the
        // mandatory-vs-optional line is drawn on role alone: a
        // SUPER_ADMIN entry is trusted/direct, everyone else (BRANCH_ADMIN,
        // STAFF) is a counter transaction that needs accountability.
        // Never trust a client-submitted name/role - always re-resolved
        // fresh from the DB (same rule as customerSnapshot).
        const isBranchFlow = user?.role !== "SUPER_ADMIN";
        let handledBySnapshot = null;
        let selfieSnapshot = null;
        // Every newly created sale starts pending review, regardless of
        // creator role (including SUPER_ADMIN - no one's own sale is
        // auto-approved on creation anymore). Only reviewSaleController
        // transitions this to APPROVED/REJECTED.
        let processStatus = "PENDING_REVIEW";

        if (isBranchFlow) {
            if (!handledByUserId) {
                return rollback("Handled By user is required for this sale");
            }
            if (!selfie || !selfie.key || !selfie.url) {
                return rollback("A selfie capture is required for this sale");
            }
        }

        if (handledByUserId) {
            if (!mongoose.Types.ObjectId.isValid(handledByUserId)) {
                return rollback("Invalid Handled By user ID");
            }
            const handledByUser = await User.findOne({
                _id: handledByUserId,
                isDeleted: false,
            }).session(session);

            if (!handledByUser || !handledByUser.isActive) {
                return rollback("Handled By user not found or inactive", 404);
            }
            if (
                isBranchFlow &&
                (!handledByUser.branchId || handledByUser.branchId.toString() !== branchId.toString())
            ) {
                return rollback("Handled By user does not belong to this branch");
            }

            handledBySnapshot = {
                userId: handledByUser._id,
                name: handledByUser.name || "",
                role: handledByUser.role || "",
            };
        }

        if (selfie && selfie.key && selfie.url) {
            selfieSnapshot = {
                key: selfie.key,
                url: selfie.url,
                uploadedAt: new Date(),
            };
        }

        // ============================================================
        // 3. VALIDATE PAYMENT DETAILS
        // ============================================================
        
        for (let i = 0; i < paymentDetails.length; i++) {
            const cardChargeError = validateCardCharge(paymentDetails[i], i);
            if (cardChargeError) return rollback(cardChargeError);
        }

        const validatedPaymentDetails = paymentDetails.map(p => ({
            amount: Number(p.amount) || 0,
            paymentDate: p.paymentDate || new Date(),
            paymentMethod: p.paymentMethod || "CASH",
            cardCharge: normalizeCardCharge(p),
            notes: p.notes || "",
            attachments: Array.isArray(p.attachments)
                ? p.attachments
                    .filter((a) => a && typeof a.url === "string" && a.url.trim())
                    .map((a) => ({
                        url: a.url.trim(),
                        key: typeof a.key === "string" ? a.key.trim() : null,
                        name: typeof a.name === "string" ? a.name.trim().slice(0, 200) : "",
                    }))
                : [],
            // Never trust a client-supplied handler - always the
            // authenticated user recording this payment right now
            // (matches createPurchase.controller.js's identical pattern).
            handledBy: {
                userId: user._id,
                name: user.name || "",
                role: user.role || "",
            },
        }));

        // ============================================================
        // 4. PROCESS ITEMS
        // ============================================================
        
        // Richer than a plain id list - carries what's needed to record
        // a StockMovement per unit sold (unitCost/gst snapshot at the
        // moment of sale), not just what's needed for the ProductSerial
        // update itself.
        const soldSerials = [];
        const batchStockUpdates = [];
        const inventoryUpdates = [];
        const saleItems = [];
        
        let calculatedSubtotalAmount = 0;
        let calculatedTotalDiscount = 0;
        let calculatedTotalGstAmount = 0;
        let calculatedTotalPurchaseGstAmount = 0;
        let calculatedTotalProfit = 0;
        let calculatedTotalProfitAfterGst = 0;
        let calculatedTotalAmount = 0;

        // Margin-scheme output GST rate - read ONCE for the whole
        // request (not per item, avoiding N+1), fresh from the current
        // GstConfig. "New transactions use current settings" - this
        // rate is stamped onto each serialized Sale.items[] entry below
        // and never re-read later, so a future rate change can never
        // retroactively alter this sale's historical record.
        const gstConfig = await getOrCreateGstConfig({ session });

        // Customer special pricing (services/sale/customerSpecialPricing.js):
        // the margin this customer record gets right now, or null. Read from
        // the database by customerId - the record must belong to this sale's
        // branch; nothing the client sends about pricing is trusted.
        const { margin: specialMargin } = await loadCustomerSpecialPricing({ customerId, branchId, gstConfig, session });

        // One physical unit can appear only once per sale. Tracked by the
        // DB serial _id (not the client-sent serialNumber text) so the same
        // unit can never be billed twice in one request.
        const seenSerialIds = new Set();

        for (const item of items) {
            // ============================================================
            // 4a. VALIDATE PRODUCT
            // ============================================================
            
            const product = await Product.findOne({
                _id: item.productId,
                isDeleted: false,
            }).session(session);

            if (!product) {
                return rollback(`Product not found: ${item.productId}`);
            }

            const isSerialized = product.isSerialized || false;
            // A serialized item is always exactly one physical unit -
            // never trust/require a client-sent quantity for it (unlike
            // non-serialized, where quantity is required and validated
            // below). Silently defaulting an unset non-serialized
            // quantity to 1 previously masked a missing/invalid value;
            // for serialized it must still behave as 1 for the math.
            const quantity = isSerialized ? 1 : (Number(item.quantity) || 0);
            const sellingPrice = Number(item.sellingPrice) || 0;
            const discount = Number(item.discount) || 0;

            // gstPercent/gstApplicable/hsnCode are never trusted from the
            // client (tax fields) - each branch below overwrites these
            // from the authoritative source (ProductSerial for a
            // serialized unit, Product + BatchStock for a batch). The
            // request-supplied values are intentionally never read.
            let gstPercent = 0;
            let gstApplicable = false;
            let hsnCode = product.hsnCode || "";

            if (!hsnCode.trim()) {
                return rollback(`${product.name} has no HSN/SAC code set on the product master - update the product before selling`);
            }

            // Quantity must be a real positive number, not silently
            // defaulted - a 0/missing/invalid quantity is a bad request,
            // not "assume 1".
            if (!isSerialized && quantity <= 0) {
                return rollback(`Quantity must be greater than 0 for ${product.name}`);
            }

            // Validate selling price
            if (sellingPrice <= 0) {
                return rollback(`Selling price must be greater than 0 for ${product.name}`);
            }

            // Validate discount
            if (discount < 0) {
                return rollback(`Discount cannot be negative for ${product.name}`);
            }

            // ============================================================
            // 4b. CALCULATE ITEM FINANCIALS (Server-side)
            // ============================================================
            
            let purchasePrice = 0;
            let gstAmount = 0;
            let itemPurchaseGstAmount = 0;
            let profit = 0;
            let profitAfterGst = 0;
            let subtotal = 0;
            let finalAmount = 0;
            let taxableAmount = 0;

            if (isSerialized) {
                // ============================================================
                // SERIALIZED PRODUCT
                // ============================================================
                
                if (!item.productSerialId) {
                    return rollback(`Serial ID is required for ${product.name}`);
                }

                if (!item.serialNumber) {
                    return rollback(`Serial number is required for ${product.name}`);
                }

                // ✅ Find and validate serial - branch/availability are
                // enforced directly in the query (never a client-trusted
                // branchId, never a SOLD/DAMAGED/IN_TRANSIT serial).
                const serialRecord = await ProductSerial.findOne({
                    _id: item.productSerialId,
                    productId: product._id,
                    currentBranchId: branchId,
                    status: "AVAILABLE",
                }).session(session);

                if (!serialRecord) {
                    return rollback(`Serial ${item.serialNumber} is not available at this branch`);
                }

                const serialKey = String(serialRecord._id);
                if (seenSerialIds.has(serialKey)) {
                    return rollback(`Duplicate serial number in this sale: ${serialRecord.serialNumber}`);
                }
                seenSerialIds.add(serialKey);

                // ✅ Authoritative historical cost + purchase-time GST
                // toggle, straight from this exact physical unit's own
                // record - never re-derived by searching the parent
                // Purchase's items[] by productId, which can silently
                // match a DIFFERENT unit of the same product bought in
                // the same purchase.
                purchasePrice = effectiveSerialCost(serialRecord);
                gstApplicable = serialRecord.gstApplicable || false;
                // Margin-scheme output GST - read fresh from the current
                // GstConfig, never from ProductSerial.saleGstPercent
                // (that field is permanently unpopulated - see its own
                // schema comment). Purchase GST and Sale GST are
                // deliberately different concepts: purchaseGstPercent is
                // input tax paid at purchase time, this is output tax
                // charged now, on the margin, at whatever rate is
                // currently configured - never derived from each other.
                gstPercent = gstConfig.marginSchemeRate || 0;
                // This physical unit's own HSN, snapshotted at purchase
                // time - falls back to the live Product master only for
                // units purchased before this field existed.
                hsnCode = serialRecord.hsnCode || product.hsnCode || "";

                // Customer special pricing: an eligible unit for a selected
                // customer. sellingPrice / discount keep their usual meaning
                // (list price / full reduction to the actual price); the
                // special-pricing part of the discount is recorded as a
                // breakdown. The below-cost rule below still applies.
                let linePricing = null;
                if (specialMargin !== null && isSpecialPricingEligibleSerial(serialRecord)) {
                    const special = checkSpecialLine({ serial: serialRecord, reference: sellingPrice, discount, margin: specialMargin });
                    if (special.error) {
                        return rollback(`${product.name} (${item.serialNumber}): ${special.error}`);
                    }
                    linePricing = special.pricing;
                }

                // ✅ Calculate financials for serialized product
                subtotal = sellingPrice * quantity;
                taxableAmount = subtotal - discount;

                if (taxableAmount < 0) {
                    return rollback(`Discount cannot exceed subtotal for ${product.name}`);
                }
                if (isBelowCost(taxableAmount, purchasePrice)) {
                    return rollback(belowCostMessage(`${product.name} (${item.serialNumber})`, taxableAmount, purchasePrice));
                }

                // ✅ GST on margin (second-hand goods) - this is output
                // tax owed BY THE DEALER to the government on their
                // margin, never an amount added to what the customer
                // pays. The selling price was already fixed at purchase
                // time and is the customer's full price as-is, so
                // gstAmount here is tracked only for totalGstAmount /
                // tax-payable reporting (see getProfitLoss.controller.js's
                // "Tax Payable to Government" figure) - it must NOT be
                // added into finalAmount/taxableAmount, unlike the
                // non-serialized branch below where GST genuinely is
                // charged to the customer on top of the price.
                if (gstApplicable && gstPercent > 0) {
                    profit = sellingPrice - purchasePrice - discount;
                    if (profit > 0) {
                        gstAmount = round2((profit * gstPercent) / 100);
                        profitAfterGst = profit - gstAmount;
                    } else {
                        gstAmount = 0;
                        profitAfterGst = profit;
                    }
                } else {
                    gstAmount = 0;
                    profit = sellingPrice - purchasePrice - discount;
                    profitAfterGst = profit;
                }

                finalAmount = round2(taxableAmount);

                // ✅ Store serial for update + StockMovement
                soldSerials.push({
                    serialId: item.productSerialId,
                    productId: product._id,
                    purchasePrice,
                    gstApplicable,
                    gstPercent,
                });

                // ✅ Build sale item
                saleItems.push({
                    productId: product._id,
                    productName: product.name || "",
                    productCode: product.productCode || "",
                    modelNumber: product.modelNumber || "",
                    productSerialId: item.productSerialId,
                    serialNumber: item.serialNumber,
                    isSerialized: true,
                    batches: [],
                    quantity: 1,
                    purchasePrice: purchasePrice,
                    sellingPrice: sellingPrice,
                    gstApplicable: gstApplicable,
                    gstPercent: gstApplicable ? gstPercent : 0,
                    gstAmount: gstAmount,
                    // No input GST/ITC for a second-hand serialized
                    // purchase under the margin scheme - always 0 here,
                    // explicit rather than relying on the schema default
                    // for clarity (see Sale.modal.js's field comment).
                    purchaseGstPercent: 0,
                    purchaseGstAmount: 0,
                    hsnCode: hsnCode,
                    discount: discount,
                    subtotal: subtotal,
                    finalAmount: finalAmount,
                    profit: profit,
                    profitAfterGst: profitAfterGst,
                    ...(linePricing ? { pricing: linePricing } : {}),
                    // Complimentary accessories (Bag/Hub/MS Office/Case/
                    // Tempered Glass/Cable/Adapter) - serialized only,
                    // never client-trusted beyond simple booleans (no
                    // inventory/financial implication, so no further
                    // validation needed). Defaults all-false when omitted,
                    // same as the schema itself.
                    complimentary: {
                        bag: !!item.complimentary?.bag,
                        hub: !!item.complimentary?.hub,
                        msOffice: !!item.complimentary?.msOffice,
                        case: !!item.complimentary?.case,
                        temperGlass: !!item.complimentary?.temperGlass,
                        cable: !!item.complimentary?.cable,
                        adapter: !!item.complimentary?.adapter,
                    },
                    // Accessories explicitly marked as still owed to the
                    // customer - only a real `true` counts, and anything
                    // recorded as given above is never stored as pending
                    // (see services/sale/complimentaryPending.js). No
                    // stock / payment / amount effect.
                    complimentaryPending: sanitizePendingFlags(item.complimentaryPending, item.complimentary),
                });

            } else {
                // ============================================================
                // NON-SERIALIZED PRODUCT - exactly one batch per sale
                // line, matching Sale.modal.js's own documented design
                // (the flat batchId/batchNumber/barcode fields, "a
                // non-serialized sale line always represents exactly one
                // batch... a second batch becomes a second line, never
                // merged into this one"). The legacy batches[] array on
                // the schema is explicitly "never populated by new
                // sales" - the controller previously still wrote it
                // (with client-echoed purchasePrice, never validated
                // against the real BatchStock cost), out of sync with
                // the schema's own stated intent. Selling from two
                // batches now means two items in the request, mirroring
                // exactly how createPurchase.controller.js already
                // treats one physical unit/batch per item.
                // ============================================================

                const batches = item.batches || [];

                if (batches.length === 0) {
                    return rollback(`Batch information is required for ${product.name}`);
                }
                if (batches.length > 1) {
                    return rollback(`${product.name}: sell from one batch per line - split multiple batches into separate items`);
                }

                const batchData = batches[0];
                const batchQuantity = Number(batchData.quantity) || 0;

                if (batchQuantity <= 0) {
                    return rollback(`Invalid quantity for batch ${batchData.batchNumber || "unknown"}`);
                }
                if (batchQuantity !== quantity) {
                    return rollback(`Batch quantity (${batchQuantity}) does not match item quantity (${quantity}) for ${product.name}`);
                }

                // ✅ Find and validate BatchStock - branch/availability
                // enforced directly in the query, same as the serialized
                // branch above.
                const batchStock = await BatchStock.findOne({
                    batchId: batchData.batchId,
                    productId: product._id,
                    branchId: branchId,
                    status: "ACTIVE",
                    availableQuantity: { $gte: batchQuantity },
                }).session(session);

                if (!batchStock) {
                    return rollback(`Batch ${batchData.batchNumber || "unknown"} is not available or has insufficient stock`);
                }

                batchStockUpdates.push({
                    batchStock,
                    quantity: batchQuantity,
                    productId: product._id,
                    purchasePrice: batchStock.purchasePrice || 0,
                    gstApplicable: true,
                    // Live global rate, not the batch's own frozen
                    // purchase-time rate - see the matching comment
                    // below.
                    gstPercent: gstConfig.standardRate || 0,
                });

                // ✅ Authoritative cost straight from this exact batch's
                // own record - never client-supplied. GST rate is
                // deliberately NOT read from batchStock.purchaseGstPercent
                // here - the government can change the GST rate on goods
                // at any time, so a non-serialized SALE always charges
                // whatever rate is currently configured (GstConfig.
                // standardRate, the same "read fresh at the moment of
                // each sale" rule already used for marginSchemeRate on
                // the serialized branch above), never the rate that
                // happened to be in effect back when this batch was
                // purchased.
                purchasePrice = batchStock.purchasePrice || 0;
                gstApplicable = true; // non-serialized is always GST-applicable per business rule
                gstPercent = gstConfig.standardRate || 0;
                // Real input GST/ITC for this line - THIS is genuinely
                // the batch's own frozen purchase-time rate (unlike
                // gstPercent above, the sale's output rate). Captured
                // here, once, at sale time, so P&L never has to guess it
                // later from the wrong (output) rate - see
                // getProfitLoss.controller.js's GST-payable math.
                // ITC from the vendor's GST bill - 0 for customer-exchange
                // stock (services/sale/tradeInItc.js).
                const linePurchaseGstPercent = await itcPercentForBatchStock(batchStock, session);
                const linePurchaseGstAmount = linePurchaseGstPercent > 0
                    ? (purchasePrice * quantity * linePurchaseGstPercent) / 100
                    : 0;
                itemPurchaseGstAmount = round2(linePurchaseGstAmount);

                // BatchStock doesn't itself carry purchaseNumber (only
                // purchaseId) - one lightweight lookup for traceability,
                // matching the purchaseId/purchaseNumber pairing already
                // used everywhere else in this codebase.
                let batchPurchaseNumber = "";
                if (batchStock.purchaseId) {
                    const sourcePurchase = await Purchase.findById(batchStock.purchaseId)
                        .select("purchaseNumber")
                        .session(session)
                        .lean();
                    batchPurchaseNumber = sourcePurchase?.purchaseNumber || "";
                }

                // ✅ Calculate financials for non-serialized product
                subtotal = round2(sellingPrice * quantity);
                taxableAmount = subtotal - discount;

                if (taxableAmount < 0) {
                    return rollback(`Discount cannot exceed subtotal for ${product.name}`);
                }
                if (quantity > 0 && isBelowCost(taxableAmount / quantity, purchasePrice)) {
                    return rollback(belowCostMessage(`${product.name} (Batch ${batchData.batchNumber || ""})`, taxableAmount / quantity, purchasePrice));
                }

                // ✅ GST on taxable amount (normal additive GST)
                gstAmount = gstPercent > 0 ? round2((taxableAmount * gstPercent) / 100) : 0;

                finalAmount = round2(taxableAmount + gstAmount);
                profit = round2((sellingPrice - purchasePrice) * quantity - discount);
                profitAfterGst = round2(profit - gstAmount);

                // ✅ Track inventory for update
                const inventory = await Inventory.findOne({
                    productId: product._id,
                    branchId: branchId,
                }).session(session);

                if (!inventory || inventory.quantity < quantity) {
                    return rollback(`Insufficient stock for ${product.name}. Available: ${inventory?.quantity || 0}, Requested: ${quantity}`);
                }

                inventoryUpdates.push({
                    inventory: inventory,
                    quantity: quantity,
                });

                // ✅ Build sale item - flat batch fields, straight from
                // the validated BatchStock document (never client-echoed).
                saleItems.push({
                    productId: product._id,
                    productName: product.name || "",
                    productCode: product.productCode || "",
                    productSerialId: null,
                    serialNumber: "",
                    isSerialized: false,
                    batchId: batchStock.batchId,
                    batchNumber: batchStock.batchNumber || "",
                    barcode: batchStock.barcode || "",
                    purchaseId: batchStock.purchaseId || null,
                    purchaseNumber: batchPurchaseNumber,
                    quantity: quantity,
                    purchasePrice: purchasePrice,
                    sellingPrice: sellingPrice,
                    gstApplicable: true,
                    gstPercent: gstPercent,
                    gstAmount: gstAmount,
                    purchaseGstPercent: linePurchaseGstPercent,
                    purchaseGstAmount: round2(linePurchaseGstAmount),
                    hsnCode: hsnCode,
                    discount: discount,
                    subtotal: subtotal,
                    finalAmount: finalAmount,
                    profit: profit,
                    profitAfterGst: profitAfterGst,
                });
            }

            // ✅ Accumulate totals
            calculatedSubtotalAmount += subtotal;
            calculatedTotalDiscount += discount;
            calculatedTotalGstAmount += gstAmount;
            calculatedTotalPurchaseGstAmount += itemPurchaseGstAmount;
            calculatedTotalProfit += profit;
            calculatedTotalProfitAfterGst += profitAfterGst;
            calculatedTotalAmount += finalAmount;
        }

        // Currency totals to 2 decimals (same as Sale Edit), so every
        // stored total and the payment check below use exact paise values.
        calculatedSubtotalAmount = round2(calculatedSubtotalAmount);
        calculatedTotalDiscount = round2(calculatedTotalDiscount);
        calculatedTotalGstAmount = round2(calculatedTotalGstAmount);
        calculatedTotalPurchaseGstAmount = round2(calculatedTotalPurchaseGstAmount);
        calculatedTotalProfit = round2(calculatedTotalProfit);
        calculatedTotalProfitAfterGst = round2(calculatedTotalProfitAfterGst);
        calculatedTotalAmount = round2(calculatedTotalAmount);

        // ============================================================
        // 4.4 CUSTOMER BRANCH - customer records are branch-scoped: the
        // sale only takes a customer record of its own branch (never
        // silently priced as a normal sale). Checked after the item checks
        // so their errors keep their existing priority, and before the
        // sale is written.
        // ============================================================
        const customerBranchError = await checkCustomerBranch({ customerId, branchId, session });
        if (customerBranchError) return rollback(customerBranchError.message, customerBranchError.status);

        // ============================================================
        // 4.5 TYPE 2 EXCHANGE (TRADE-IN) - optional, dynamic (any number
        // of items). totalExchangeValue is Σ purchasePrice (serialized)
        // + Σ purchasePrice×quantity (non-serialized) - deliberately
        // excluding any GST the user sets on a trade-in row, since that's
        // an input-tax-credit concern for our side, not part of what's
        // deducted from the customer's payment. Validated against the
        // gross total computed above; the resulting net figure is what
        // payment is actually checked/derived against below.
        // totalAmount stored on the sale always stays the raw gross
        // value - see tradeInProcessor.service.js / Sale.modal.js.
        // ============================================================

        let totalExchangeValue = 0;
        let type1Items = [];
        let type2Items = [];
        let showroomUnits = [];
        if (tradeInEnabled) {
            if (!Array.isArray(tradeInItems) || tradeInItems.length === 0) {
                return rollback("At least one exchange item is required");
            }
            // Partition: Type 1 (external trade-in, unchanged path) vs
            // Type 2 (our own previously-sold unit coming back). Type 2 is
            // validated here, server-side, from the serial number alone.
            type2Items = tradeInItems.filter(isShowroomUnitItem);
            type1Items = tradeInItems.filter((it) => !isShowroomUnitItem(it));
            if (type2Items.length > 0) {
                const r2 = await resolveShowroomUnits({ items: type2Items, session });
                if (r2.error) return rollback(r2.error);
                showroomUnits = r2.units;
            }
            totalExchangeValue = round2(
                type1Items.reduce((sum, it) => {
                    const qty = it.isSerialized ? 1 : (Number(it.quantity) || 0);
                    return sum + (Number(it.purchasePrice) || 0) * qty;
                }, 0) + showroomUnits.reduce((sum, u) => sum + u.exchangeValue, 0)
            );
            if (totalExchangeValue <= 0) {
                return rollback("Exchange value must be greater than 0");
            }
            // Replacement (any SHOWROOM_UNIT item): unchanged rule - its
            // credit can never exceed the sale amount.
            if (showroomUnits.length > 0 && totalExchangeValue > calculatedTotalAmount) {
                return rollback("Exchange value cannot be greater than the sale amount");
            }
        }

        // Exchange (Type 1 trade-in only, no Replacement unit): settle the
        // difference either way - see services/sale/tradeInSettlement.js.
        //   CUSTOMER_PAYS -> customer pays the difference (payableAmount)
        //   SHOWROOM_PAYS -> showroom refunds the difference (tradeInRefundDetails)
        //   SETTLED       -> nothing to pay
        const exchangeSettlement = tradeInEnabled && showroomUnits.length === 0
            ? computeTradeInSettlement(calculatedTotalAmount, totalExchangeValue)
            : null;
        const refundCheck = validateRefundSettlementDetails({
            settlementDetails: tradeInRefundDetails,
            refundAmount: exchangeSettlement ? exchangeSettlement.showroomPays : 0,
            user,
            messages: SALE_CREATE_REFUND_MESSAGES,
        });
        if (refundCheck.error) return rollback(refundCheck.error);
        const validatedRefundDetails = refundCheck.details;

        // ============================================================
        // 5. PAYMENT LOGIC
        // ============================================================

        const paidAmount = round2(validatedPaymentDetails.reduce((sum, p) => sum + p.amount, 0));

        // payableAmount is the gross total minus any trade-in deduction
        // - every downstream payment check/derivation in this section
        // uses it instead of calculatedTotalAmount whenever a trade-in
        // is active, leaving the per-item math above and the stored
        // gross totalAmount below completely untouched.
        const payableAmount = exchangeSettlement
            ? exchangeSettlement.customerPays
            : tradeInEnabled
                ? round2(calculatedTotalAmount - totalExchangeValue)
                : round2(calculatedTotalAmount);

        if (exchangeSettlement?.direction === "SHOWROOM_PAYS" && paidAmount > 0) {
            const sym = gstConfig.currency?.symbol || "₹";
            return rollback(`No customer payment is needed - the showroom pays the customer ${sym}${exchangeSettlement.showroomPays}. Record it as the exchange refund instead.`);
        }
        if (exchangeSettlement?.direction === "SETTLED" && paidAmount > 0) {
            return rollback("No customer payment is needed - the exchange is settled with no balance");
        }

        if (paidAmount > payableAmount) {
            const sym = gstConfig.currency?.symbol || "₹";
            return rollback(`Paid amount (${sym}${paidAmount}) exceeds payable amount (${sym}${payableAmount})`);
        }

        const pendingAmount = round2(payableAmount - paidAmount);
        let paymentStatus = "UNPAID";

        if (paidAmount === payableAmount && payableAmount > 0) {
            paymentStatus = "PAID";
        } else if (paidAmount > 0 && paidAmount < payableAmount) {
            paymentStatus = "PARTIAL";
        } else if (exchangeSettlement && pendingAmount === 0) {
            // Exchange fully covered by the trade-in (SETTLED) or the
            // showroom paying the customer (SHOWROOM_PAYS): nothing is owed.
            paymentStatus = "PAID";
        }

        // ============================================================
        // 6. GENERATE SALE NUMBER - atomic, prefix from Global Settings
        // (gstConfig already fetched above for the margin-scheme rate)
        // ============================================================

        const saleNumber = await generateDocumentNumber("sale", gstConfig.documentPrefixes.sale, { session });

        // Trade-in processing needs saleNumber (recorded on the
        // receiving Purchase's notes) and runs inside this same
        // transaction - any failure here rolls back the sale too.
        let tradeInItemsEmbed = [];
        let tradeInPurchaseId = null;
        if (tradeInEnabled) {
            // Resolved fresh here (never trusted from the client) purely
            // so the receiving Purchase's vendorSnapshot.name can show
            // who actually gave us this item, instead of the shared
            // system vendor's own generic name - see
            // tradeInProcessor.service.js for where this is used.
            const customer = await Customer.findById(customerId).session(session);
            if (type1Items.length > 0) {
                const result = await processTradeIn({ tradeInItems: type1Items, branchId, saleNumber, customerName: customer?.name || "", gstConfig, user, session });
                if (result.error) {
                    return rollback(result.error);
                }
                tradeInItemsEmbed = result.tradeInItemsEmbed;
                tradeInPurchaseId = result.purchaseId;
            }
            tradeInItemsEmbed = [...tradeInItemsEmbed, ...buildShowroomEmbed(showroomUnits)];
        }

        // ============================================================
        // 7. CREATE SALE
        // ============================================================
        
        const sale = await Sale.create(
            [{
                saleNumber,
                branchId,
                customerId,
                saleDate: saleDate || new Date(),
                items: saleItems,
                subtotalAmount: calculatedSubtotalAmount,
                totalDiscount: calculatedTotalDiscount,
                totalSpecialDiscount: totalSpecialDiscountOf(saleItems),
                ...(specialMargin !== null
                    ? { specialPricing: { applied: true, customerId, marginApplied: specialMargin, appliedAt: new Date() } }
                    : {}),
                totalGstAmount: calculatedTotalGstAmount,
                totalPurchaseGstAmount: calculatedTotalPurchaseGstAmount,
                totalProfit: calculatedTotalProfit,
                totalProfitAfterGst: calculatedTotalProfitAfterGst,
                totalAmount: calculatedTotalAmount,
                tradeInEnabled,
                tradeInItems: tradeInItemsEmbed,
                tradeInPurchaseId,
                tradeInTotalValue: totalExchangeValue,
                netPayableAmount: tradeInEnabled ? payableAmount : null,
                tradeInSettlementDirection: exchangeSettlement ? exchangeSettlement.direction : null,
                tradeInRefundAmount: exchangeSettlement ? exchangeSettlement.showroomPays : 0,
                tradeInRefundDetails: validatedRefundDetails,
                paymentDetails: validatedPaymentDetails,
                convenienceFee: sumConvenienceFee(validatedPaymentDetails),
                paidAmount: paidAmount,
                pendingAmount: pendingAmount,
                paymentStatus: paymentStatus,
                status: status || "COMPLETED",
                signatureFile: signatureFile || null,
                notes: notes || "",
                // Accountability - see §2.5 above for how these were
                // resolved and validated.
                handledBy: handledBySnapshot || undefined,
                selfie: selfieSnapshot || undefined,
                processStatus,
                createdBy: user?._id,
                updatedBy: user?._id,
                isActive: status !== "CANCELLED",
                isDeleted: false,
            }],
            { session }
        );

        const createdSale = sale[0];

        // Type 2: reuse the surrendered serials (conditional update),
        // write history + stock movement. Any failure rolls back the
        // whole sale. Runs before this sale's own serials are marked SOLD.
        if (showroomUnits.length > 0) {
            const c = await commitShowroomExchange({ units: showroomUnits, newSale: createdSale, branchId, user, session });
            if (c.error) return rollback(c.error);
        }

        // ============================================================
        // 8. UPDATE STOCK (Only if NOT DRAFT)
        // ============================================================
        
        if (status !== "DRAFT") {
            // ============================================================
            // 8a. UPDATE SERIALIZED PRODUCTS + StockMovement
            // ============================================================

            if (soldSerials.length > 0) {
                await ProductSerial.updateMany(
                    {
                        _id: { $in: soldSerials.map((s) => s.serialId) },
                    },
                    {
                        $set: {
                            status: "SOLD",
                            soldAt: new Date(),
                            saleId: createdSale._id,
                        },
                    },
                    { session }
                );

                for (const s of soldSerials) {
                    await recordStockMovement({
                        type: "SALE",
                        productId: s.productId,
                        branchId,
                        serialId: s.serialId,
                        quantityDelta: -1,
                        unitCost: s.purchasePrice,
                        gstApplicable: s.gstApplicable,
                        gstPercent: s.gstPercent,
                        referenceType: "Sale",
                        referenceId: createdSale._id,
                        performedBy: user._id,
                        performedByName: user.name || "",
                        notes: `Sold on ${createdSale.saleNumber}`,
                        session,
                    });
                }
            }

            // ============================================================
            // 8b. UPDATE BATCHSTOCK (Non-Serialized) + StockMovement
            // ============================================================

            for (const update of batchStockUpdates) {
                const batchStock = update.batchStock;
                batchStock.availableQuantity -= update.quantity;
                batchStock.soldQuantity += update.quantity;

                if (batchStock.availableQuantity === 0) {
                    batchStock.status = "EXHAUSTED";
                }

                await batchStock.save({ session });

                await recordStockMovement({
                    type: "SALE",
                    productId: update.productId,
                    branchId,
                    batchId: batchStock.batchId,
                    quantityDelta: -update.quantity,
                    resultingAvailableQuantity: batchStock.availableQuantity,
                    unitCost: update.purchasePrice,
                    gstApplicable: update.gstApplicable,
                    gstPercent: update.gstPercent,
                    referenceType: "Sale",
                    referenceId: createdSale._id,
                    performedBy: user._id,
                    performedByName: user.name || "",
                    notes: `${update.quantity} unit(s) sold on ${createdSale.saleNumber}`,
                    session,
                });
            }

            // ============================================================
            // 8c. UPDATE INVENTORY (Non-Serialized)
            // ============================================================

            for (const update of inventoryUpdates) {
                const inventory = update.inventory;
                inventory.quantity -= update.quantity;
                await inventory.save({ session });
            }
        }

        // ============================================================
        // 9. COMMIT TRANSACTION
        // ============================================================
        
        await session.commitTransaction();
        session.endSession();

        // ============================================================
        // 10. POPULATE RESPONSE
        // ============================================================
        // No more server-side system-invoice PDF generation here - the
        // frontend now renders its own invoice template (see
        // src/utils/Template/Invoice.jsx) straight off the data it
        // already has once this response comes back, converts it to a
        // PDF client-side, and uploads/persists systemInvoiceFile itself
        // via POST /sale/upload-invoice + PATCH /sale/:id/invoice - see
        // uploadSaleInvoice.controller.js/setSaleInvoiceFile.controller.js.
        // Purchase's own server-side invoice generation is untouched.
        // ============================================================

        const populatedSale = await Sale.findById(createdSale._id)
            .populate("customerId", "name mobile email")
            .populate("items.productId", "name productCode isSerialized")
            .populate("createdBy", "name email")
            .populate("updatedBy", "name email");

        const message = status === "DRAFT"
            ? "Sale draft saved successfully"
            : "Sale created successfully";

        const responseData = {
            ...populatedSale.toObject(),
            discountSummary: {
                subtotal: calculatedSubtotalAmount,
                totalDiscount: calculatedTotalDiscount,
                totalAmount: calculatedTotalAmount,
            },
            gstSummary: {
                totalGstAmount: calculatedTotalGstAmount,
            },
            profitSummary: {
                totalProfit: calculatedTotalProfit,
                totalProfitAfterGst: calculatedTotalProfitAfterGst,
                averageMargin: calculatedTotalAmount > 0 
                    ? (calculatedTotalProfit / calculatedTotalAmount) * 100 
                    : 0,
            }
        };

        return successResponse(res, message, hideSpecialPricingMargins(responseData, user), 201);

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

        console.error("Create Sale Error:", error);

        if (error.code === 11000) {
            // Identify which unique index actually failed - this branch also
            // catches duplicates from other writes in the transaction, not
            // only saleNumber. Full error is already logged above.
            const duplicateField = Object.keys(error.keyPattern || {})[0] || null;
            console.error("Create Sale duplicate key:", { keyPattern: error.keyPattern, keyValue: error.keyValue });

            if (duplicateField === "saleNumber") {
                return errorResponse(res, "Duplicate sale number", 400);
            }
            return errorResponse(
                res,
                duplicateField
                    ? `Duplicate value for ${duplicateField}${error.keyValue?.[duplicateField] !== undefined ? `: ${error.keyValue[duplicateField]}` : ""}`
                    : "Duplicate value conflict while creating sale",
                400
            );
        }

        return errorResponse(res, error.message || "Error creating sale", 500);
    }
};