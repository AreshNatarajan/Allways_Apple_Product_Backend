// controllers/service/deleteServiceItemStagingImage.controller.js
import { deleteObject } from "../fileUpload/Products/deleteObject.js";
import Service from "../../models/Service.modal.js";
import { isServiceStagingKey } from "../../services/service/serviceImageKeys.js";
import { successResponse, errorResponse } from "../../utils/responseHandler.js";

// Mirrors deleteProductSerialStagingImage.controller.js. Removes a
// staged Service item image while a ticket is still being composed
// client-side, before any Service document exists to own it.
//
// SVC-003: saved tickets keep their photos under the same
// services/staging/ prefix, so a prefix check alone would let anyone with
// service.create delete a saved ticket's photo. Only a key in the exact
// shape the upload generates, and not attached to any ticket, can go.
export const deleteServiceItemStagingImageController = async (req, res) => {
  try {
    const { key } = req.body;

    if (!key || typeof key !== "string") {
      return errorResponse(res, "Image key is required", 400);
    }
    if (!isServiceStagingKey(key)) {
      return errorResponse(res, "Invalid staging image key", 400);
    }
    const owner = await Service.findOne({ "items.images.key": key }).select("serviceNumber").lean();
    if (owner) {
      return errorResponse(res, `This photo belongs to saved service ${owner.serviceNumber} and can't be removed here`, 409);
    }

    await deleteObject(key);

    return successResponse(res, "Staged image removed successfully", { key });
  } catch (error) {
    console.error("Delete Service Item Staging Image Error:", error);
    return errorResponse(res, "Server error while removing staged image", 500);
  }
};
