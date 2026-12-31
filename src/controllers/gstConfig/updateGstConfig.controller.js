// controllers/gstConfig/updateGstConfig.controller.js
import { getOrCreateGstConfig } from "../../services/gstConfig/getOrCreateGstConfig.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";
import { parseMarginInput } from "../../services/sale/customerSpecialPricing.js";

const HEX_COLOR_REGEX = /^#([0-9A-F]{3}|[0-9A-F]{6})$/;
// Prefixes feed straight into the document-number format
// "<PREFIX>-<YYYYMM>-<seq>" (see services/documentNumber.service.js) -
// only letters/digits are allowed so a prefix can never itself inject
// an extra "-" or produce a malformed/ambiguous document number.
const PREFIX_REGEX = /^[A-Z0-9]{1,10}$/;

// Invoice Terms & Conditions (GstConfig.invoice.termsAndConditions).
export const INVOICE_TERMS_MAX_LENGTH = 20000;
// Plain text as typed: Windows/old-Mac line endings become "\n", invisible
// control characters (other than tab / line break) are dropped, trailing
// spaces on each line and blank lines at the very start/end are removed.
// Inner blank lines (paragraph breaks) and typed numbering stay exactly.
export const normalizeInvoiceTerms = (raw) => String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/^\n+/, "")
    .replace(/\n+$/, "");

// Server is the single source of truth for code->symbol - the client
// only ever sends a currency code, never a symbol, so a tampered/stale
// symbol can never get stored.
export const SUPPORTED_CURRENCIES = [
    { code: "INR", symbol: "₹", label: "Indian Rupee" },
    { code: "USD", symbol: "$", label: "US Dollar" },
    { code: "EUR", symbol: "€", label: "Euro" },
    { code: "GBP", symbol: "£", label: "British Pound" },
    { code: "AED", symbol: "د.إ", label: "UAE Dirham" },
];

// SUPER_ADMIN only (see gstConfig.router.js) - GST rates/global app
// settings are company-wide, not a per-branch choice. Editing
// this NEVER touches any existing Purchase/Sale/Transfer/ProductSerial/
// Batch/BatchStock document - every one of those already captured its
// own permanent snapshot (document number, GST rate, etc) at the moment
// of that transaction; only NEW documents ever read this config again.
export const updateGstConfigController = async (req, res) => {
    try {
        const {
            availableGstRates,
            marginSchemeRate,
            standardRate,
            currency,
            documentPrefixes,
            inventory,
            invoice,
            salesReturn,
            specialPricing,
            invoiceTerms,
        } = req.body;

        if (marginSchemeRate !== undefined && (Number(marginSchemeRate) < 0 || Number(marginSchemeRate) > 100)) {
            return errorResponse(res, "Margin scheme rate must be between 0 and 100", 400);
        }

        if (standardRate !== undefined && (Number(standardRate) < 0 || Number(standardRate) > 100)) {
            return errorResponse(res, "Standard rate must be between 0 and 100", 400);
        }

        if (availableGstRates !== undefined && !Array.isArray(availableGstRates)) {
            return errorResponse(res, "Available GST rates must be an array of numbers", 400);
        }

        let resolvedCurrency;
        if (currency !== undefined) {
            const code = (currency.code || "").trim().toUpperCase();
            resolvedCurrency = SUPPORTED_CURRENCIES.find((c) => c.code === code);
            if (!resolvedCurrency) {
                return errorResponse(res, `Unsupported currency code. Supported: ${SUPPORTED_CURRENCIES.map((c) => c.code).join(", ")}`, 400);
            }
        }

        let resolvedPrefixes;
        if (documentPrefixes !== undefined) {
            resolvedPrefixes = {};
            for (const key of ["purchase", "sale", "transfer"]) {
                const raw = (documentPrefixes[key] || "").trim().toUpperCase();
                if (!raw || !PREFIX_REGEX.test(raw)) {
                    return errorResponse(res, `${key[0].toUpperCase()}${key.slice(1)} prefix must be 1-10 letters/digits only`, 400);
                }
                resolvedPrefixes[key] = raw;
            }
        }

        let resolvedInventory;
        if (inventory !== undefined) {
            resolvedInventory = {};
            for (const key of ["serializedLowStockThreshold", "nonSerializedLowStockThreshold"]) {
                const raw = inventory[key];
                const num = Number(raw);
                if (raw === undefined || raw === null || raw === "" || !Number.isInteger(num) || num < 0) {
                    return errorResponse(res, `${key} must be a whole number >= 0`, 400);
                }
                resolvedInventory[key] = num;
            }
        }

        let resolvedReturnPeriodDays;
        if (salesReturn !== undefined) {
            const raw = salesReturn?.returnPeriodDays;
            const num = Number(raw);
            if (raw === undefined || raw === null || raw === "" || !Number.isInteger(num) || num < 0 || num > 365) {
                return errorResponse(res, "Return period must be a whole number of days between 0 and 365", 400);
            }
            resolvedReturnPeriodDays = num;
        }

        // Customer special pricing: { enabled, defaultMargin }. Enabling
        // needs a default margin - never a hardcoded amount.
        let resolvedSpecialPricing;
        if (specialPricing !== undefined) {
            if (!specialPricing || typeof specialPricing !== "object") {
                return errorResponse(res, "Special pricing settings are invalid", 400);
            }
            if (specialPricing.enabled !== undefined && typeof specialPricing.enabled !== "boolean") {
                return errorResponse(res, "Special pricing 'enabled' must be true or false", 400);
            }
            // defaultMargin left out = keep the current one; null/"" clears it.
            let defaultMargin;
            if (specialPricing.defaultMargin !== undefined) {
                const margin = parseMarginInput(specialPricing.defaultMargin, "Default special pricing margin");
                if (margin.error) return errorResponse(res, margin.error, 400);
                defaultMargin = margin.value;
            }
            resolvedSpecialPricing = { enabled: specialPricing.enabled, defaultMargin };
        }

        let resolvedTerms;
        if (invoiceTerms !== undefined) {
            if (!invoiceTerms || typeof invoiceTerms !== "object" || (invoiceTerms.text !== null && invoiceTerms.text !== undefined && typeof invoiceTerms.text !== "string")) {
                return errorResponse(res, "Invoice Terms & Conditions must be text", 400);
            }
            resolvedTerms = normalizeInvoiceTerms(invoiceTerms.text);
            if (resolvedTerms.length > INVOICE_TERMS_MAX_LENGTH) {
                return errorResponse(res, `Invoice Terms & Conditions can be at most ${INVOICE_TERMS_MAX_LENGTH.toLocaleString("en-IN")} characters`, 400);
            }
        }

        let resolvedHeaderColor;
        if (invoice !== undefined) {
            resolvedHeaderColor = (invoice.headerColor || "").trim().toUpperCase();
            if (!HEX_COLOR_REGEX.test(resolvedHeaderColor)) {
                return errorResponse(res, "Invoice header color must be a valid hex color (e.g. #1E3C96)", 400);
            }
        }

        const config = await getOrCreateGstConfig();

        if (availableGstRates !== undefined) {
            config.availableGstRates = availableGstRates.map((r) => Number(r) || 0);
        }
        if (marginSchemeRate !== undefined) config.marginSchemeRate = Number(marginSchemeRate);
        if (standardRate !== undefined) config.standardRate = Number(standardRate);
        if (resolvedCurrency) config.currency = { code: resolvedCurrency.code, symbol: resolvedCurrency.symbol };
        if (resolvedPrefixes) config.documentPrefixes = resolvedPrefixes;
        if (resolvedInventory) config.inventory = resolvedInventory;
        if (resolvedReturnPeriodDays !== undefined) {
            if (!config.salesReturn) config.salesReturn = {};
            config.salesReturn.returnPeriodDays = resolvedReturnPeriodDays;
        }
        if (resolvedSpecialPricing) {
            if (!config.specialPricing) config.specialPricing = {};
            const enabled = resolvedSpecialPricing.enabled ?? config.specialPricing.enabled === true;
            const defaultMargin = resolvedSpecialPricing.defaultMargin !== undefined ? resolvedSpecialPricing.defaultMargin : (config.specialPricing.defaultMargin ?? null);
            if (enabled && defaultMargin === null) {
                return errorResponse(res, "Set a default margin before turning on special pricing", 400);
            }
            config.specialPricing.enabled = enabled;
            config.specialPricing.defaultMargin = defaultMargin;
        }
        // Only ever touches headerColor - signatureImage/signatureImageKey
        // are set exclusively via the dedicated upload-signature endpoint
        // (see uploadGstInvoiceSignature.controller.js), same separation
        // Branch keeps for upiQrImage vs its own general update.
        // Assigning `config.invoice = {...}` wholesale here would silently
        // wipe out an already-uploaded signature on every plain color
        // save - mutate the one subfield instead.
        if (resolvedHeaderColor !== undefined) config.invoice.headerColor = resolvedHeaderColor;
        // A new version only when the text really changed - the version is
        // what each sale's stored PDF is matched against.
        if (resolvedTerms !== undefined && resolvedTerms !== (config.invoice.termsAndConditions || "")) {
            config.invoice.termsAndConditions = resolvedTerms;
            config.invoice.termsUpdatedAt = new Date();
            config.invoice.termsUpdatedBy = req.user._id;
        }

        config.updatedBy = req.user._id;

        await config.save();

        return successResponse(res, "Global settings updated successfully", config);
    } catch (error) {
        console.error("Update GST Config Error:", error);
        return errorResponse(res, error.message || "Failed to update global settings", 500);
    }
};
