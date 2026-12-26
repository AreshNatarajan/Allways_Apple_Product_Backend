// controllers/service/getAllServices.controller.js
import mongoose from "mongoose";
import Service from "../../models/Service.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import { normalizeLegacyServiceItems } from "../../services/service/normalizeLegacyServiceItems.js";
import { buildServiceStatsGroup, shapeServiceStats } from "../../services/service/serviceListStats.js";
import { serviceRouteFilter } from "../../services/service/serviceRoute.js";

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Paginated/filterable list, mirrors getAllTransfers.controller.js's
// shape. branch: SUPER_ADMIN optionally scopes to any one branch via
// `branchId` (matched against either origin or service side);
// everyone else is always scoped to a branch they're involved in
// (their own branch as either origin or service branch).
//
// `stats` (additive - summary cards, see serviceListStats.js) is counted
// over the SAME filter as the list, minus Status only: `baseFilter` holds
// every condition except Status, the list adds Status on top.
export const getAllServicesController = async (req, res) => {
  try {
    const user = req.user;
    const {
      page = 1, limit = 10, search = "", status = "ALL", serviceType = "ALL",
      branchId, serviceVendorId, startDate, endDate,
      serviceRoute = "ALL", // ALL | PENDING | SERVICE_BRANCH | OWN_BRANCH (Own Branch Service)
    } = req.query;
    const skip = (parseInt(page) - 1) * parseInt(limit);

    const baseFilter = { isDeleted: false };

    const scopeBranchId = user.role === "SUPER_ADMIN" ? branchId : user.branchId?.toString();
    if (scopeBranchId && scopeBranchId !== "ALL" && mongoose.Types.ObjectId.isValid(scopeBranchId)) {
      const branchObjectId = new mongoose.Types.ObjectId(scopeBranchId);
      baseFilter.$or = [{ originBranchId: branchObjectId }, { serviceBranchId: branchObjectId }];
    } else if (user.role !== "SUPER_ADMIN") {
      return errorResponse(res, "Branch not assigned to user", 400);
    }

    if (serviceType && serviceType !== "ALL") baseFilter.serviceType = serviceType;
    // Route is part of baseFilter, so the summary cards follow it too.
    // SERVICE_BRANCH includes tickets saved before routes existed.
    const routeCondition = serviceRouteFilter(serviceRoute);
    if (routeCondition) Object.assign(baseFilter, routeCondition);
    // ObjectId (not the raw string): find() would cast it either way, but
    // the stats aggregate's $match does not cast.
    if (serviceVendorId && mongoose.Types.ObjectId.isValid(serviceVendorId)) baseFilter.serviceVendorId = new mongoose.Types.ObjectId(serviceVendorId);

    if (startDate || endDate) {
      const range = {};
      if (startDate) range.$gte = new Date(`${startDate}T00:00:00.000Z`);
      if (endDate) range.$lte = new Date(`${endDate}T23:59:59.999Z`);
      baseFilter.createdAt = range;
    }

    if (search?.trim()) {
      const searchRegex = new RegExp(escapeRegex(search.trim()), "i");
      const searchOr = [
        { serviceNumber: searchRegex },
        { "customerSnapshot.name": searchRegex },
        { "customerSnapshot.mobile": searchRegex },
        { "items.serialNumberText": searchRegex },
        { "items.productName": searchRegex },
        { originBranchName: searchRegex },
        { serviceBranchName: searchRegex },
        // Pre-items[] tickets (see normalizeLegacyServiceItems.js).
        { serialNumberText: searchRegex },
      ];
      // INVENTORY rows store a ProductSerial reference, not text - match
      // those units by their real serial number too.
      const matchingUnits = await ProductSerial.find({ serialNumber: searchRegex, isDeleted: false }).select("_id").limit(200).lean();
      if (matchingUnits.length) searchOr.push({ "items.productSerialId": { $in: matchingUnits.map((u) => u._id) } });
      baseFilter.$and = [...(baseFilter.$and || []), { $or: searchOr }];
    }

    const filter = status && status !== "ALL" ? { ...baseFilter, status } : baseFilter;

    const [services, total, statsRows] = await Promise.all([
      Service.find(filter)
        .populate("items.productId", "name category modelNumber")
        .populate("items.productSerialId", "serialNumber")
        .populate("originBranchId", "name code")
        .populate("serviceBranchId", "name code")
        .populate("serviceVendorId", "name phone")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(parseInt(limit))
        .lean(),
      Service.countDocuments(filter),
      Service.aggregate([{ $match: baseFilter }, { $group: buildServiceStatsGroup(new Date()) }]),
    ]);

    await normalizeLegacyServiceItems(services);

    return successResponse(res, "Services retrieved successfully", {
      services,
      pagination: {
        total,
        page: parseInt(page),
        limit: parseInt(limit),
        totalPages: Math.max(1, Math.ceil(total / parseInt(limit))),
      },
      stats: shapeServiceStats(statsRows[0]),
    });
  } catch (error) {
    console.error("Get All Services Error:", error);
    return errorResponse(res, error.message || "Failed to retrieve services", 500);
  }
};
