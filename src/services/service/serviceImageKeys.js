// SVC-003 - ticket photo integrity.
//
// Service item photos are uploaded first (POST /service/staging-images,
// uploadServiceItemStagingImages.controller.js), which stores each file
// under a key it generates itself:
//     services/staging/<13-digit epoch ms>-<12 hex chars>.<ext>
// and returns { url, key, name }. A ticket may only carry photos in exactly
// that shape: the key must be one this server could have generated, and
// the url must be the one putObject.js builds for that key in this
// bucket - never an arbitrary link, another folder, another bucket, or a
// key that already belongs to a different ticket.
import { AWS_REGION } from "../../config/s3.js";

export const SERVICE_STAGING_PREFIX = "services/staging/";
export const MAX_SERVICE_ITEM_IMAGES = 20;

const SERVICE_STAGING_KEY = /^services\/staging\/\d{13}-[0-9a-f]{12}\.(jpg|jpeg|png|webp|heic|heif)$/;

export const isServiceStagingKey = (key) => typeof key === "string" && SERVICE_STAGING_KEY.test(key);

// Same formula as controllers/fileUpload/Products/putObject.js.
export const serviceImageUrlFor = (key) =>
    `https://${process.env.AWS_S3_BUCKET_NAME}.s3.${AWS_REGION}.amazonaws.com/${key}`;

// Validates one item's photos. Returns { images } (clean copies) or
// { error } - never silently drops a photo.
export const sanitizeServiceItemImages = (images, label) => {
    if (images === undefined || images === null) return { images: [] };
    if (!Array.isArray(images)) return { error: `${label}: photos must be a list` };
    if (images.length > MAX_SERVICE_ITEM_IMAGES) {
        return { error: `${label}: at most ${MAX_SERVICE_ITEM_IMAGES} photos per item` };
    }
    const seen = new Set();
    const clean = [];
    for (const img of images) {
        const key = typeof img?.key === "string" ? img.key.trim() : "";
        const url = typeof img?.url === "string" ? img.url.trim() : "";
        if (!isServiceStagingKey(key)) {
            return { error: `${label}: a photo was not uploaded through the service photo upload - remove it and upload it again` };
        }
        if (url !== serviceImageUrlFor(key)) {
            return { error: `${label}: a photo link doesn't match its uploaded file - remove it and upload it again` };
        }
        if (seen.has(key)) return { error: `${label}: the same photo is attached twice` };
        seen.add(key);
        clean.push({ url, key, name: typeof img?.name === "string" ? img.name.trim().slice(0, 200) : "" });
    }
    return { images: clean };
};
