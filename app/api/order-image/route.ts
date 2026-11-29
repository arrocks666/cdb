// app/api/order-image/route.ts
// Serves an order item's permanent image as a real HTTP image.
//
// Emails cannot use data: URLs (Gmail strips them), so the confirmation email
// points here instead:  /api/order-image?order=123456&i=0
// The bytes come out of the order document itself, so this URL never breaks.

import { NextRequest } from "next/server";
import { doc, getDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  const orderId = request.nextUrl.searchParams.get("order");
  const indexRaw = request.nextUrl.searchParams.get("i");
  const index = Number(indexRaw ?? 0);

  if (!orderId || !Number.isInteger(index) || index < 0) {
    return new Response("Bad request", { status: 400 });
  }

  try {
    const snap = await getDoc(doc(db, "orders", orderId));
    if (!snap.exists()) {
      return new Response("Order not found", { status: 404 });
    }

    const data = snap.data() as { items?: { image?: string }[] };
    const image = data.items?.[index]?.image ?? "";

    if (!image) {
      return new Response("No image", { status: 404 });
    }

    // Permanent embedded copy → decode and serve it.
    if (image.startsWith("data:")) {
      const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/.exec(image);
      if (!match) {
        return new Response("Malformed image data", { status: 500 });
      }

      const bytes = Buffer.from(match[2], "base64");
      return new Response(bytes, {
        status: 200,
        headers: {
          "Content-Type": match[1],
          "Content-Length": String(bytes.length),
          // Safe to cache hard: the image never changes once written.
          "Cache-Control": "public, max-age=31536000, immutable",
        },
      });
    }

    // Older orders: forward to the original third-party URL.
    return Response.redirect(image, 302);
  } catch (err: any) {
    console.error("[order-image] failed:", err?.message ?? err);
    return new Response("Failed", { status: 500 });
  }
}
