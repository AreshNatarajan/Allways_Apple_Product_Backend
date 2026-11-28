// controllers/reports/getVendorDeviceProfit.controller.js
//
// Profit & Loss > Vendor-wise Profit Analysis (SUPER_ADMIN only, read-only).
// Every serialized device bought from one vendor, with its sale outcome.
//
// VENDOR ATTRIBUTION - ProductSerial.purchaseId (required) -> Purchase.vendorId.
// A serial can never be bought twice while its record exists
// (purchaseItemProcessor.validateSingleSerial), so a unit keeps its original
// vendor through every sale, return and replacement. This is the same link
// the Inventory screen's vendor filter uses.
//
// PROFIT - no formula of its own. The sale rows come from the P&L report's
// own getSerializedUnitPL (getProfitLoss.controller.js), unchanged:
//   - same-bill Replacement: the unit now on the bill takes the replaced
//     line's place (the unit that went back no longer has that sale)
//   - finalProfit = lineFinalProfit (used units after margin GST)
//   - returnInfo = the customer return of that unit on that sale
// Realized profit of one device = Σ over its sale rows of
//   finalProfit                          - sale kept by the customer
//   finalProfit - refundable + cost + GST - sale returned: the return's own
//        P&L effect (plReturnAdjustments.js: -docValue + cost + gst, where
//        docValue = refundableAmount, or the refund paid on older returns),
//        i.e. normally just the Return Deduction kept
// which is what the all-time P&L counts for that unit (each sale once,
// each return once). A device that was never sold has no realized profit.
// Vendor Return Loss is a purchase-side loss, not a sale of the device, so
// it is not part of device profit (it stays in the P&L report).
//
// STATUS (display)
//   SOLD      ProductSerial.status SOLD
//   RETURNED  came back: customer return, same-bill Replacement, Replacement
//             buy-back (new bill), or returned to the vendor
//   UNSOLD    never sold
import mongoose from "mongoose";
import Vendor from "../../models/Vendor.modal.js";
import Purchase from "../../models/Purchase.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import Product from "../../models/Product.modal.js";
import Branch from "../../models/Branch.modal.js";
import SaleExchange from "../../models/SaleExchange.modal.js";
import SaleShowroomExchange from "../../models/SaleShowroomExchange.modal.js";
import PurchaseReturn from "../../models/PurchaseReturn.modal.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import { parseIstDate } from "../../services/reports/istDate.js";
import { getSerializedUnitPL } from "./getProfitLoss.controller.js";

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const STATUSES = ["SOLD", "UNSOLD", "RETURNED"];
const MAX_EXPORT_ROWS = 5000;
const time = (d) => (d ? new Date(d).getTime() : 0);

const SORTERS = {
  productName: (d) => `${d.productName} ${d.modelNumber}`.toLowerCase(),
  serialNumber: (d) => d.serialNumber,
  purchaseDate: (d) => time(d.purchaseDate),
  purchasePrice: (d) => d.purchasePrice,
  // Unsold devices sort by their listed selling price (shown in that column).
  sellingPrice: (d) => d.sale?.sellingPrice ?? (d.status === "UNSOLD" ? d.listedSellingPrice : -Infinity),
  discount: (d) => d.sale?.discount ?? -Infinity,
  actualPrice: (d) => d.sale?.actualPrice ?? -Infinity,
  profit: (d) => d.profit ?? -Infinity,
  soldDate: (d) => time(d.soldDate),
  status: (d) => d.status,
};

// One sale row (getSerializedUnitPL) as this report shows it.
const saleView = (r) => {
  const returned = !!r.returnInfo;
  return {
    saleId: r.saleId,
    saleNumber: r.saleNumber,
    saleDate: r.saleDate,
    // A unit replaced in on an existing bill left the shop on the
    // replacement date, not the bill's own date.
    soldAt: r.replacedOnBill?.replacedAt || r.saleDate,
    saleType: r.saleType,
    customerName: r.customerName,
    customerPhone: r.customerPhone,
    sellingPrice: r.sellingPrice,
    discount: r.discount,
    actualPrice: r.actualPrice,
    costAtSale: r.purchasePrice,
    gstAmount: r.gstAmount,
    finalProfit: r.finalProfit,
    replacedOnBill: r.replacedOnBill,
    returnInfo: r.returnInfo,
    // What this sale adds to the device's realized profit (see header).
    realizedProfit: returned
      ? round2((r.finalProfit || 0) - (r.returnInfo.refundableAmount || 0) + (r.purchasePrice || 0) + (r.gstAmount || 0))
      : r.finalProfit,
    salePaymentStatus: r.salePaymentStatus,
    salePendingAmount: r.salePendingAmount,
  };
};

export const getVendorDeviceProfitController = async (req, res) => {
  try {
    const { vendorId, search = "", serial = "", status = "", purchaseFrom, purchaseTo, soldFrom, soldTo, sortBy = "purchaseDate", sortOrder = "desc", all } = req.query;
    if (!vendorId || !mongoose.Types.ObjectId.isValid(vendorId)) return errorResponse(res, "Select a vendor", 400);
    const vendor = await Vendor.findOne({ _id: vendorId, isDeleted: false }).select("name phone gstNumber isActive").lean();
    if (!vendor) return errorResponse(res, "Vendor not found", 404);

    const range = (from, to) => {
      const start = from ? parseIstDate(from) : null;
      const end = to ? parseIstDate(to, true) : null;
      if ((from && !start) || (to && !end) || (start && end && start > end)) return { error: true };
      return { start, end };
    };
    const purchaseRange = range(purchaseFrom, purchaseTo);
    const soldRange = range(soldFrom, soldTo);
    if (purchaseRange.error || soldRange.error) return errorResponse(res, "Invalid date range", 400);
    const statusFilter = String(status || "").toUpperCase();
    if (statusFilter && statusFilter !== "ALL" && !STATUSES.includes(statusFilter)) return errorResponse(res, "Invalid status", 400);

    // ---- the vendor's devices -------------------------------------
    const purchases = await Purchase.find({ vendorId, isDeleted: false })
      .select("purchaseNumber purchaseDate vendorSnapshot source poType totalAmount paymentStatus reference")
      .lean();
    const purchaseById = new Map(purchases.map((p) => [String(p._id), p]));
    const serials = purchases.length
      ? await ProductSerial.find({ purchaseId: { $in: purchases.map((p) => p._id) }, isDeleted: false })
        .select("productId purchaseId source serialNumber status purchasePrice currentCostBasis sellingPrice purchaseGstAmount gstApplicable currentBranchId soldAt returnedToVendorAt purchaseReturnId createdAt")
        .lean()
      : [];
    const serialIds = serials.map((s) => s._id);
    const idSet = new Set(serialIds.map(String));

    const [products, branches, replacementsIn, replacementsOut, buyBacks, vendorReturns] = await Promise.all([
      Product.find({ _id: { $in: [...new Set(serials.map((s) => String(s.productId)))] } }).select("name modelNumber category").lean(),
      Branch.find({ _id: { $in: [...new Set(serials.map((s) => s.currentBranchId).filter(Boolean).map(String))] } }).select("name code").lean(),
      // Bills where one of these units was handed out as a same-bill
      // Replacement - its sale row lives on that bill.
      serialIds.length ? SaleExchange.find({ "newItem.productSerialId": { $in: serialIds }, isDeleted: { $ne: true } }).select("saleId").lean() : [],
      serialIds.length ? SaleExchange.find({ "oldItem.productSerialId": { $in: serialIds }, isDeleted: { $ne: true } }).select("saleNumber saleId exchangedAt oldItem.productSerialId newItem.serialNumber newItem.productName").lean() : [],
      serialIds.length ? SaleShowroomExchange.find({ productSerialId: { $in: serialIds }, isDeleted: false }).select("productSerialId exchangedAt newSaleId saleValue").lean() : [],
      serialIds.length ? PurchaseReturn.find({ "items.productSerialId": { $in: serialIds }, isDeleted: false }).select("purchaseReturnNumber createdAt processStatus items.productSerialId items.unitPrice refundShortfall").lean() : [],
    ]);
    const productById = new Map(products.map((p) => [String(p._id), p]));
    const branchById = new Map(branches.map((b) => [String(b._id), b]));

    // ---- the P&L report's own unit rows, all dates -------------------
    const saleMatch = { isDeleted: false, status: "COMPLETED" };
    const unitRows = serialIds.length
      ? await getSerializedUnitPL({ ...saleMatch, $or: [{ "items.productSerialId": { $in: serialIds } }, { _id: { $in: replacementsIn.map((x) => x.saleId) } }] })
      : [];
    const salesBySerial = new Map();
    for (const r of unitRows) {
      const key = r.productSerialId ? String(r.productSerialId) : null;
      if (!key || !idSet.has(key)) continue; // another vendor's unit on the same bill
      if (!salesBySerial.has(key)) salesBySerial.set(key, []);
      salesBySerial.get(key).push(saleView(r));
    }

    const groupBy = (list, keyOf) => {
      const m = new Map();
      for (const x of list) {
        const k = keyOf(x);
        if (!k) continue;
        if (!m.has(k)) m.set(k, []);
        m.get(k).push(x);
      }
      return m;
    };
    const outBySerial = groupBy(replacementsOut, (x) => (x.oldItem?.productSerialId ? String(x.oldItem.productSerialId) : null));
    const buyBackBySerial = groupBy(buyBacks, (x) => String(x.productSerialId));
    const vendorReturnBySerial = new Map();
    for (const pr of vendorReturns) {
      for (const it of pr.items || []) {
        if (it.productSerialId && idSet.has(String(it.productSerialId))) {
          vendorReturnBySerial.set(String(it.productSerialId), { number: pr.purchaseReturnNumber, date: pr.createdAt, status: pr.processStatus, unitPrice: round2(it.unitPrice || 0) });
        }
      }
    }

    // ---- one row per device -----------------------------------------
    let devices = serials.map((s) => {
      const key = String(s._id);
      const product = productById.get(String(s.productId)) || {};
      const purchase = purchaseById.get(String(s.purchaseId)) || {};
      const sales = (salesBySerial.get(key) || []).sort((a, b) => time(a.soldAt) - time(b.soldAt));
      const replacedOut = (outBySerial.get(key) || []).map((x) => ({ saleNumber: x.saleNumber, saleId: x.saleId, replacedAt: x.exchangedAt, newSerialNumber: x.newItem?.serialNumber || "", newProductName: x.newItem?.productName || "" }));
      const takenBack = (buyBackBySerial.get(key) || []).map((x) => ({ exchangedAt: x.exchangedAt, newSaleId: x.newSaleId, saleValue: x.saleValue }));
      const vendorReturn = vendorReturnBySerial.get(key) || null;
      const last = sales.length ? sales[sales.length - 1] : null;

      // Latest event that brought the unit back after its last sale.
      const comebacks = [
        ...(last?.returnInfo ? [{ at: last.returnInfo.returnDate, reason: "CUSTOMER_RETURN" }] : []),
        ...replacedOut.map((x) => ({ at: x.replacedAt, reason: "SAME_BILL_REPLACEMENT" })),
        ...takenBack.map((x) => ({ at: x.exchangedAt, reason: "REPLACEMENT_BUY_BACK" })),
        ...(s.status === "RETURNED_TO_VENDOR" ? [{ at: s.returnedToVendorAt || vendorReturn?.date, reason: "RETURNED_TO_VENDOR" }] : []),
      ].filter((x) => !last || time(x.at) >= time(last.soldAt)).sort((a, b) => time(b.at) - time(a.at));

      let statusKey;
      let statusReason = null;
      if (s.status === "SOLD") statusKey = "SOLD";
      else if (s.status === "RETURNED_TO_VENDOR" || sales.length > 0 || replacedOut.length > 0) {
        statusKey = "RETURNED";
        statusReason = comebacks[0]?.reason || (s.status === "RETURNED_TO_VENDOR" ? "RETURNED_TO_VENDOR" : "CUSTOMER_RETURN");
      } else statusKey = "UNSOLD";

      const realized = sales.length ? round2(sales.reduce((t, x) => t + (Number(x.realizedProfit) || 0), 0)) : null;
      const notes = [];
      if (s.status === "SOLD" && !last) notes.push("Marked sold, but no completed sale record was found for this unit.");
      if (s.status === "SOLD" && last?.returnInfo) notes.push("Marked sold, but its latest sale shows a customer return.");

      return {
        productSerialId: s._id,
        serialNumber: s.serialNumber,
        productId: s.productId,
        productName: product.name || "Unknown Product",
        modelNumber: product.modelNumber || "",
        category: product.category || "",
        source: s.source || purchase.source || "VENDOR_PURCHASE",
        purchaseId: s.purchaseId,
        purchaseNumber: purchase.purchaseNumber || "",
        purchaseDate: purchase.purchaseDate || s.createdAt || null,
        vendorNameOnPurchase: purchase.vendorSnapshot?.name || vendor.name,
        purchasePrice: round2(s.purchasePrice || 0),
        purchaseGstAmount: round2(s.purchaseGstAmount || 0),
        currentCostBasis: s.currentCostBasis === null || s.currentCostBasis === undefined ? null : round2(s.currentCostBasis),
        listedSellingPrice: round2(s.sellingPrice || 0),
        stockStatus: s.status,
        currentBranch: s.currentBranchId ? branchById.get(String(s.currentBranchId)) || null : null,
        status: statusKey,
        statusReason,
        // Latest sale (the one the table's sale columns show).
        sale: last,
        soldDate: last?.soldAt || null,
        // Realized profit across every sale of this unit (null = never sold).
        profit: realized,
        salesCount: sales.length,
        sales,
        replacedOut,
        takenBack,
        vendorReturn,
        notes,
      };
    });

    // ---- filters ------------------------------------------------------
    const text = String(search || "").trim().toLowerCase();
    const serialText = String(serial || "").trim().toUpperCase();
    const inRange = (d, r) => {
      if (!r.start && !r.end) return true;
      if (!d) return false;
      const t = time(d);
      return (!r.start || t >= r.start.getTime()) && (!r.end || t <= r.end.getTime());
    };
    devices = devices.filter((d) => {
      if (text && !`${d.productName} ${d.modelNumber}`.toLowerCase().includes(text)) return false;
      if (serialText && !String(d.serialNumber || "").toUpperCase().includes(serialText)) return false;
      if (statusFilter && statusFilter !== "ALL" && d.status !== statusFilter) return false;
      if (!inRange(d.purchaseDate, purchaseRange)) return false;
      if (!inRange(d.soldDate, soldRange)) return false;
      return true;
    });

    // ---- summary cards (the filtered devices, every page) ----------------
    // Sold count: devices sold now (status SOLD) - unsold and returned excluded.
    // Purchase cost: what was paid the vendor for every device listed.
    // Sold value / discount: the sales the customers kept (a returned sale
    //   is undone by its return; a same-bill Replacement's sale belongs to the
    //   unit now on the bill) - each sale once.
    // Final profit: Σ device realized profit - the P&L rules above, so it
    //   matches the serialized P&L for these units.
    const keptSales = devices.flatMap((d) => d.sales.filter((x) => !x.returnInfo));
    const sumOf = (list, fn) => round2(list.reduce((t, x) => t + (Number(fn(x)) || 0), 0));
    const summary = {
      soldCount: devices.filter((d) => d.status === "SOLD").length,
      purchasedCount: devices.length,
      purchaseCost: sumOf(devices, (d) => d.purchasePrice),
      soldValue: sumOf(keptSales, (x) => x.actualPrice),
      totalDiscount: sumOf(keptSales, (x) => x.discount),
      finalProfit: sumOf(devices, (d) => d.profit),
      keptSalesCount: keptSales.length,
      returnedCount: devices.filter((d) => d.status === "RETURNED").length,
      unsoldCount: devices.filter((d) => d.status === "UNSOLD").length,
    };

    // ---- sort + page --------------------------------------------------
    const sorter = SORTERS[sortBy] || SORTERS.purchaseDate;
    const dir = String(sortOrder).toLowerCase() === "asc" ? 1 : -1;
    devices.sort((a, b) => {
      const x = sorter(a), y = sorter(b);
      if (x < y) return -1 * dir;
      if (x > y) return 1 * dir;
      return String(a.serialNumber).localeCompare(String(b.serialNumber));
    });
    const total = devices.length;
    const exportAll = String(all) === "true";
    const limit = exportAll ? MAX_EXPORT_ROWS : Math.min(Math.max(Number(req.query.limit) || 25, 1), 200);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const page = exportAll ? 1 : Math.min(Math.max(Number(req.query.page) || 1, 1), totalPages);
    const pageRows = devices.slice((page - 1) * limit, page * limit);

    return successResponse(res, "Vendor device profit retrieved successfully", {
      vendor: { _id: vendor._id, name: vendor.name, phone: vendor.phone || "", gstNumber: vendor.gstNumber || "", isActive: vendor.isActive !== false },
      devices: pageRows,
      summary,
      pagination: { page, limit, total, totalPages, truncated: exportAll && total > MAX_EXPORT_ROWS },
    });
  } catch (error) {
    console.error("Vendor device profit error:", error);
    return errorResponse(res, "Failed to load vendor-wise profit analysis", 500);
  }
};
