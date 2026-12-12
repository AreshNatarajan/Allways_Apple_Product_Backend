// controllers/inventory/getSerializedInventory.controller.js
import mongoose from "mongoose";
import ProductSerial from "../../models/ProductSerial.modal.js";
import Product from "../../models/Product.modal.js";
import Purchase from "../../models/Purchase.modal.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import { canViewInventoryCost } from "../../utils/stripInventoryCostFields.js";
import { resolveInventoryBranchScope } from "../../utils/resolveInventoryBranchScope.js";
import paginate from "../../utils/pagination.js";
import { getLastReturnDates, getAgeStart, daysSince } from "../../services/inventory/serialAge.js";

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// MacBook Air / MacBook Pro filter - matched on the unit's own Main
// Description (ProductSerial.description.main, typed at Purchase time,
// e.g. "Macbook Air M1/8GB/256GB 13\""), never the product name or
// category. Case-insensitive; tolerates "MacBook", "Mac Book", "Mac-Book".
const MACBOOK_TYPE_PATTERNS = {
    AIR: /mac[\s-]*book[\s-]*air/i,
    PRO: /mac[\s-]*book[\s-]*pro/i,
};

// purchaseDate lives on the populated Purchase document, not on
// ProductSerial itself - sorting by a joined field at the Mongo level
// would require an aggregation pipeline, so it's approximated here by
// ProductSerial.createdAt (the unit is created at receive time, which
// tracks purchaseDate closely in practice). sellingPrice/purchasePrice/
// serialNumber/status are real direct-field sorts.
//
// age is the same underlying field as purchaseDate (createdAt) - it's
// just purchaseDate's inverse (older purchase = larger age), so its
// sort direction gets flipped relative to the requested sortOrder
// rather than getting its own SORTABLE_FIELDS entry - see the sortDir
// flip right before the .sort() call below.
const SORTABLE_FIELDS = {
    purchaseDate: "createdAt",
    age: "createdAt",
    sellingPrice: "sellingPrice",
    purchasePrice: "purchasePrice",
    serialNumber: "serialNumber",
    status: "status",
};

// productName/vendorName/modelNumber are populated/joined fields
// (productId.name, purchaseId.vendorId.name, productId.modelNumber - the
// latter no longer lives on ProductSerial at all, always the product
// master) - a plain Mongo .sort() can't reach them, so these are sorted
// in-memory over the full filtered+populated set, mirroring the
// CUSTOM_SORT_FIELDS pattern already used in
// getAllPurchases.controller.js/getAllSales.controller.js.
const IN_MEMORY_SORT_FIELDS = new Set(["productName", "vendorName", "modelNumber"]);

// Age and Purchase Date are both shown from the populated
// Purchase.purchaseDate (createdAt only as a fallback) - so they're sorted
// in-memory by that exact same date. Sorting them by ProductSerial.createdAt
// put any back-dated purchase (purchaseDate earlier than the day it was
// entered) in the wrong place relative to the Age shown on screen. Age
// itself counts from the latest customer return when the unit came back
// (services/inventory/serialAge.js), and sorts by that same date.
const PURCHASE_DATE_SORT_FIELDS = new Set(["age", "purchaseDate"]);

export const getSerializedInventoryController = async (req, res) => {
    try {
        const { page, limit, skip } = paginate(req);
        const { search = "", status = "", branchId, category, series, vendorId, modelNumber, minPrice, maxPrice, startDate, endDate, sortBy, sortOrder, macbookType } = req.query;
        const user = req.user;
        const canViewCost = canViewInventoryCost(user.role);

        const branchScope = await resolveInventoryBranchScope(user, branchId);
        if (branchScope.error) {
            return errorResponse(res, branchScope.error, 400);
        }
        if (branchScope.noBranch) {
            return successResponse(res, "Serialized inventory retrieved successfully", {
                inventory: [],
                pagination: { total: 0, page: parseInt(page) || 1, limit: parseInt(limit) || 10, totalPages: 1 },
                filters: { search: "", status: "ALL", category: "ALL", series: "ALL", branchId: "ALL", minPrice: "", maxPrice: "" },
            });
        }
        const scopedBranchId = branchScope.scopedBranchId;

        const filter = { isDeleted: false };

        if (scopedBranchId) {
            filter.$or = [
                { currentBranchId: scopedBranchId },
                { assignedBranchId: scopedBranchId, status: "IN_TRANSIT" },
            ];
        }

        if (status && status !== "ALL") {
            filter.status = status;
        }

        // Selling price - the one price field every role can see (unlike
        // purchasePrice, which is SUPER_ADMIN-only) - a direct field on
        // ProductSerial, filtered at the query level like any other.
        if (minPrice || maxPrice) {
            filter.sellingPrice = {};
            if (minPrice && !Number.isNaN(Number(minPrice))) filter.sellingPrice.$gte = Number(minPrice);
            if (maxPrice && !Number.isNaN(Number(maxPrice))) filter.sellingPrice.$lte = Number(maxPrice);
        }

        if (category && category !== "ALL") {
            // Series (Product.nameParts.series, e.g. AIR/PRO/MAX for
            // LAPTOP, BASIC/AIR/PRO/PRO MAX for MOBILE - see
            // createProduct.controller.js) only exists on those two
            // categories, so it's applied here as a narrowing condition
            // on the same category lookup, never as its own separate filter.
            const productQuery = { category };
            if (series && series.trim() !== "") productQuery["nameParts.series"] = series.trim().toUpperCase();
            const categoryProducts = await Product.find(productQuery).select("_id").lean();
            filter.productId = { $in: categoryProducts.map((p) => p._id) };
        }

        // ---- vendor / date-range / modelNumber click-to-filter: none of
        // these live on ProductSerial directly (modelNumber always comes
        // from the product master now; vendor/date live on the populated
        // Purchase doc), so all resolve to an id-list first, same
        // two-step pattern already used above for category ----
        const purchaseIdConstraints = [];
        if (vendorId && vendorId !== "ALL" && mongoose.Types.ObjectId.isValid(vendorId)) {
            const vendorPurchases = await Purchase.find({ vendorId }).select("_id").lean();
            purchaseIdConstraints.push({ purchaseId: { $in: vendorPurchases.map((p) => p._id) } });
        }
        if (startDate || endDate) {
            const dateRange = {};
            if (startDate) dateRange.$gte = new Date(`${startDate}T00:00:00.000Z`);
            if (endDate) dateRange.$lte = new Date(`${endDate}T23:59:59.999Z`);
            const datedPurchases = await Purchase.find({ purchaseDate: dateRange }).select("_id").lean();
            purchaseIdConstraints.push({ purchaseId: { $in: datedPurchases.map((p) => p._id) } });
        }

        const andClauses = [];
        if (filter.$or) {
            andClauses.push({ $or: filter.$or });
            delete filter.$or;
        }
        andClauses.push(...purchaseIdConstraints);

        if (modelNumber && modelNumber.trim() !== "") {
            const modelProducts = await Product.find({ modelNumber: modelNumber.trim() }).select("_id").lean();
            andClauses.push({ productId: { $in: modelProducts.map((p) => p._id) } });
        }

        if (macbookType && macbookType !== "ALL") {
            const macbookPattern = MACBOOK_TYPE_PATTERNS[String(macbookType).toUpperCase()];
            if (!macbookPattern) {
                return errorResponse(res, "Invalid macbookType. Allowed: ALL, AIR, PRO", 400);
            }
            andClauses.push({ "description.main": macbookPattern });
        }

        if (search && search.trim() !== "" && search !== "undefined") {
            const searchTerm = search.trim();
            const searchRegex = new RegExp(escapeRegex(searchTerm), "i");
            const matchingProducts = await Product.find({
                $or: [{ name: searchRegex }, { modelNumber: searchRegex }],
            }).select("_id").lean();

            const searchOr = [
                { serialNumber: searchRegex },
            ];
            if (matchingProducts.length > 0) {
                searchOr.push({ productId: { $in: matchingProducts.map((p) => p._id) } });
            }
            andClauses.push({ $or: searchOr });
        }

        if (andClauses.length > 0) filter.$and = andClauses;

        // Non-SUPER_ADMIN never sorts by purchasePrice - that column
        // doesn't even render for them, so fall back to the default
        // rather than trusting a client-sent sortBy for a field they
        // can't see (defense in depth, matches the never-trust-client
        // convention used elsewhere for role/branchId).
        const effectiveSortBy = sortBy === "purchasePrice" && !canViewCost ? "" : sortBy;

        // Latest customer return per unit (see services/inventory/serialAge.js) -
        // filled per result set below, before mapRow runs.
        let lastReturnDates = new Map();

        const mapRow = (item) => {
            const purchaseDate = item.purchaseId?.purchaseDate || item.createdAt;
            const { ageStart, returnedAt } = getAgeStart(purchaseDate, lastReturnDates.get(String(item._id)));
            const row = {
                _id: item._id,
                productId: item.productId?._id || null,
                productName: item.productId?.name || "Unknown Product",
                category: item.productId?.category || "",
                modelNumber: item.productId?.modelNumber || "",
                // This physical unit's own Condition, entered at Purchase
                // time (ProductSerial.description.main) - never the
                // Product master's own description, which describes the
                // model in general, not this specific unit.
                smallDescription: item.description?.main || "",
                serialNumber: item.serialNumber,
                sellingPrice: item.sellingPrice || 0,
                // How much a branch user may discount this specific unit -
                // set/edited by SUPER_ADMIN only (see
                // updateMaxDiscount.controller.js), but visible to every
                // role so branch staff can actually apply it at sale time.
                maxDiscount: item.maxDiscount || 0,
                status: item.status,
                // Elapsed days since purchase - or since the customer
                // returned it, for a unit that came back (it restarts as
                // fresh stock). Computed server-side for every role (never
                // gated) so the Age indicator still works even though the
                // raw purchaseDate itself is SUPER_ADMIN-only below.
                // Floored, not rounded - "Day 0" for earlier today.
                ageInDays: daysSince(ageStart),
                returnedAt,
                purchaseNumber: item.purchaseId?.purchaseNumber || "-",
            };
            if (canViewCost) {
                row.purchasePrice = item.purchasePrice || 0;
                // Current cost basis (differs from purchasePrice only after a
                // showroom re-exchange); cost viewers only.
                row.currentCostBasis = item.currentCostBasis ?? null;
                row.vendorId = item.purchaseId?.vendorId?._id || null;
                // Snapshot-first (matches PurchaseRow.jsx/VendorDetailsCard.jsx's
                // own explicit convention) - a purchase's vendor display
                // must reflect who it was actually from at that time, not
                // silently follow a later edit to the live Vendor
                // document. This also makes Type 2 Exchange trade-in
                // stock correctly show the customer's name (stamped into
                // vendorSnapshot.name, see tradeInProcessor.service.js)
                // instead of the shared system vendor's own generic name.
                row.vendorName = item.purchaseId?.vendorSnapshot?.name || item.purchaseId?.vendorId?.name || "-";
                row.gstApplicable = !!item.gstApplicable;
                row.purchaseDate = purchaseDate;
            }
            return row;
        };

        let inventory;
        let total;

        if (IN_MEMORY_SORT_FIELDS.has(effectiveSortBy) || PURCHASE_DATE_SORT_FIELDS.has(effectiveSortBy)) {
            const allRows = await ProductSerial.find(filter)
                .populate("productId", "name category productCode modelNumber")
                .populate({
                    path: "purchaseId",
                    select: "purchaseNumber purchaseDate vendorId vendorSnapshot",
                    populate: { path: "vendorId", select: "name" },
                })
                .lean();

            lastReturnDates = await getLastReturnDates(allRows.map((s) => s._id));

            const sortDir = sortOrder === "asc" ? 1 : -1;
            if (PURCHASE_DATE_SORT_FIELDS.has(effectiveSortBy)) {
                const purchaseDateOf = (s) => s.purchaseId?.purchaseDate || s.createdAt;
                // Age sorts by the date it counts from (the return date for
                // a returned unit), Purchase Date by the purchase date.
                const sortTime = effectiveSortBy === "age"
                    ? (s) => new Date(getAgeStart(purchaseDateOf(s), lastReturnDates.get(String(s._id))).ageStart).getTime() || 0
                    : (s) => new Date(purchaseDateOf(s)).getTime() || 0;
                const createdTime = (s) => new Date(s.createdAt).getTime() || 0;
                // Age ascending (youngest first) = most recent date
                // first, i.e. date descending - so age flips.
                const dir = effectiveSortBy === "age" ? -sortDir : sortDir;
                allRows.sort((a, b) => (sortTime(a) - sortTime(b)) * dir || (createdTime(a) - createdTime(b)) * dir);
            }

            const mapped = allRows.map(mapRow);
            if (IN_MEMORY_SORT_FIELDS.has(effectiveSortBy)) mapped.sort((a, b) => {
                const av = (a[effectiveSortBy] || "").toString().toUpperCase();
                const bv = (b[effectiveSortBy] || "").toString().toUpperCase();
                if (av < bv) return -1 * sortDir;
                if (av > bv) return 1 * sortDir;
                return 0;
            });

            total = mapped.length;
            inventory = mapped.slice(skip, skip + limit);
        } else {
            const sortField = SORTABLE_FIELDS[effectiveSortBy] || "createdAt";
            let sortDir = sortOrder === "asc" ? 1 : -1;
            // Age ascending (youngest/most-recently-purchased first) means
            // createdAt DESCENDING, and vice versa - flip once here rather
            // than giving age its own mirrored field.
            if (effectiveSortBy === "age") sortDir *= -1;

            const [rows, count] = await Promise.all([
                ProductSerial.find(filter)
                    .populate("productId", "name category productCode modelNumber")
                    .populate({
                        path: "purchaseId",
                        select: "purchaseNumber purchaseDate vendorId vendorSnapshot",
                        populate: { path: "vendorId", select: "name" },
                    })
                    .sort({ [sortField]: sortDir })
                    .skip(skip)
                    .limit(limit)
                    .lean(),
                ProductSerial.countDocuments(filter),
            ]);

            lastReturnDates = await getLastReturnDates(rows.map((s) => s._id));
            inventory = rows.map(mapRow);
            total = count;
        }

        const totalPages = Math.max(1, Math.ceil(total / limit));

        return successResponse(res, "Serialized inventory retrieved successfully", {
            inventory,
            pagination: { total, page: parseInt(page), limit: parseInt(limit), totalPages },
            filters: {
                search: search || "", status: status || "ALL", category: category || "ALL", series: series || "ALL",
                branchId: branchId || "ALL", vendorId: vendorId || "ALL", modelNumber: modelNumber || "",
                minPrice: minPrice || "", maxPrice: maxPrice || "",
                startDate: startDate || "", endDate: endDate || "",
                sortBy: sortBy || "", sortOrder: sortOrder || "desc",
                macbookType: macbookType ? String(macbookType).toUpperCase() : "ALL",
            },
        });
    } catch (error) {
        console.error("Get Serialized Inventory Error:", error);
        return errorResponse(res, "Failed to retrieve serialized inventory", 500);
    }
};
