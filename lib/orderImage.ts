// lib/orderImage.ts
// Turns any order/product image URL into a small, permanent, self-contained
// data: URL that can live inside the Firestore order document.
//
// Why: order images used to point at imgbb / alicdn. When those files are
// deleted or the CDN rotates the URL, the order shows a broken image or the
// imgbb placeholder card — and <img onError> cannot detect it, because the
// placeholder is served with HTTP 200.
//
// A data: URL has no upstream. It cannot 404, cannot be deleted, cannot break.

const THUMB_MAX_PX = 150;
const THUMB_QUALITY = 0.68;

/** Rough guard so one crazy order cannot approach Firestore's 1MB doc limit. */
export const MAX_THUMBS_PER_ORDER = 20;

/** ibb.co/<id> is an HTML page, never an image file. */
function isImgbbPageUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "ibb.co" || host === "www.ibb.co";
  } catch {
    return false;
  }
}

function shrinkToDataUrl(
  src: string,
  maxPx: number,
  quality: number
): Promise<string> {
  return new Promise((resolve) => {
    if (typeof document === "undefined") {
      resolve("");
      return;
    }

    const img = new Image();
    img.onload = () => {
      try {
        let width = img.naturalWidth || img.width;
        let height = img.naturalHeight || img.height;
        if (!width || !height) {
          resolve("");
          return;
        }

        if (width > maxPx || height > maxPx) {
          if (width > height) {
            height = Math.round((height * maxPx) / width);
            width = maxPx;
          } else {
            width = Math.round((width * maxPx) / height);
            height = maxPx;
          }
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;

        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve("");
          return;
        }

        // Flatten transparency so PNGs never come out black.
        ctx.fillStyle = "#FFFFFF";
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);

        resolve(canvas.toDataURL("image/jpeg", quality));
      } catch {
        // Tainted canvas (shouldn't happen with data: URLs) or OOM.
        resolve("");
      }
    };
    img.onerror = () => resolve("");
    img.src = src;
  });
}

/**
 * Returns a permanent data: URL for the given image URL, or "" if the source
 * is gone / not fetchable. Never throws.
 */
export async function makeOrderThumb(url: string | undefined | null): Promise<string> {
  if (!url) return "";

  // Already permanent.
  if (url.startsWith("data:")) return url;

  // imgbb page links can never render inside an <img>.
  if (isImgbbPageUrl(url)) return "";

  try {
    const res = await fetch(`/api/fetch-image?u=${encodeURIComponent(url)}`, {
      cache: "no-store",
    });
    if (!res.ok) return "";

    const data = (await res.json().catch(() => null)) as
      | { base64?: string; mime?: string }
      | null;

    if (!data?.base64) return "";

    const dataUrl = `data:${data.mime || "image/jpeg"};base64,${data.base64}`;
    return await shrinkToDataUrl(dataUrl, THUMB_MAX_PX, THUMB_QUALITY);
  } catch {
    return "";
  }
}

/**
 * ✅ For photos the admin picks from their own computer.
 * Goes straight from File → canvas → data: URL, with no network at all, so it
 * works even if imgbb is down or the file was never uploaded anywhere.
 */
export async function fileToThumb(
  file: File,
  maxPx: number = 200,
  quality: number = 0.7
): Promise<string> {
  const objectUrl = URL.createObjectURL(file);
  try {
    return await shrinkToDataUrl(objectUrl, maxPx, quality);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/** True when the stored image is already a permanent embedded copy. */
export function isPermanentImage(url: string | undefined | null): boolean {
  return !!url && url.startsWith("data:");
}
