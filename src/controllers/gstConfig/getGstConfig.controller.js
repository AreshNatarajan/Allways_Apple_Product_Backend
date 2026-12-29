// controllers/gstConfig/getGstConfig.controller.js
import { getOrCreateGstConfig } from "../../services/gstConfig/getOrCreateGstConfig.js";
import { SUPPORTED_CURRENCIES } from "./updateGstConfig.controller.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";

// Bundles the supported-currency list into the same response the app
// already fetches once on load - avoids a second endpoint/request just
// to populate the currency dropdown, and keeps the option list itself
// backend-owned rather than duplicated in frontend code.
export const getGstConfigController = async (req, res) => {
    try {
        const config = await getOrCreateGstConfig();
        const data = { ...config.toObject(), supportedCurrencies: SUPPORTED_CURRENCIES };
        // Customer special pricing margins are Super Admin only - margin +
        // special price would give away a unit's cost.
        if (req.user?.role !== "SUPER_ADMIN") delete data.specialPricing;
        return successResponse(res, "GST configuration retrieved successfully", data);
    } catch (error) {
        console.error("Get GST Config Error:", error);
        return errorResponse(res, error.message || "Failed to retrieve GST configuration", 500);
    }
};
