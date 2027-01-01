// controllers/sale/getSaleExchanges.controller.js
import mongoose from "mongoose";
import { hideExchangeSpecialPricingMargins } from "../../services/sale/customerSpecialPricing.js";
import SaleExchange from "../../models/SaleExchange.modal.js";
import Sale from "../../models/Sale.modal.js";
import ProductSerial from "../../models/ProductSerial.modal.js";
import { loadSaleUnitHistory, listCurrentUnits, candidateUnitIds } from "../../services/sale/currentSaleUnits.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";

// All exchanges processed against one Sale - powers the Sale Detail
// page's ExchangesCard. Same openness as GET /sale/:id itself (no
// additional gate beyond being logged in).
export const getSaleExchangesController = async (req, res) => {
    try {
        const { id } = req.params;

        if (!mongoose.Types.ObjectId.isValid(id)) {
            return errorResponse(res, "Invalid sale ID", 400);
        }

        const exchanges = await SaleExchange.find({ saleId: id, isDeleted: false })
            .sort({ createdAt: -1 })
            .populate("createdBy", "name email")
            .populate("reviewedBy", "name email");

        // Customer special pricing margins are Super Admin only.
        const data = exchanges.map((e) => hideExchangeSpecialPricingMargins(e.toObject(), req.user));

        // currentUnits: the serialized units the customer holds on this sale
        // right now (sale lines and replacement units) - the only ones the
        // Sale Detail page offers Replace / Return for. Same rule the
        // replacement itself enforces (services/sale/currentSaleUnits.js);
        // a unit whose history is unclear comes back with `ambiguous`.
        let currentUnits = [];
        const sale = await Sale.findOne({ _id: id, isDeleted: false }).select("items").lean();
        if (sale) {
            const history = await loadSaleUnitHistory(sale);
            const ids = candidateUnitIds(history);
            const serials = ids.length ? await ProductSerial.find({ _id: { $in: ids } }).select("status saleId").lean() : [];
            currentUnits = listCurrentUnits(history, new Map(serials.map((s) => [String(s._id), s])), sale._id);
        }
        return successResponse(res, "Sale exchanges fetched successfully", { exchanges: data, currentUnits });
    } catch (error) {
        console.error("Get Sale Exchanges Error:", error);
        return errorResponse(res, "Failed to fetch sale exchanges", 500);
    }
};
