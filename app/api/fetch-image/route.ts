// app/api/fetch-image/route.ts
// Server-side image fetcher used to build permanent order thumbnails.
//
// Why this exists:
//   * Browsers cannot fetch alicdn/1688 images (no CORS headers), so the client
//     needs a server hop to get the bytes.
//   * Hotlink-protected hosts need a Referer, which only a server can send.
//
// Safety:
//   * Host allowlist — no arbitrary URLs, so it cannot be used as an SSRF probe.
//   * 15s timeout, 5MB cap, and only image/* content types are accepted.
//   * A redirect to a different host is treated as a placeholder (this is how a
//     deleted imgbb file answers: 200 + a "not found" image), so we never bake
//     a placeholder into someone's order.

import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 30;

// Only hosts your catalogue and order images can legitimately come from.
const ALLOWED_HOSTS = [
  "i.ibb.co",
  "ibb.co",
  "alicdn.com",
  "aliimg.com",
  "alibaba.com",
  "1688.com",
];

function hostAllowed(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return ALLOWED_HOSTS.some((allowed) => h === allowed || h.endsWith("." + allowed));
}

const MAX_BYTES = 5 * 1024 * 1024;

export async function GET(request: NextRequest) {
  const raw = request.nextUrl.searchParams.get("u");
  if (!raw) {
    return Response.json({ error: "Missing u parameter" }, { status: 400 });
  }

  let target: URL;
  try {
    target = new URL(raw);
  } catch {
    return Response.json({ error: "Invalid URL" }, { status: 400 });
  }

  if (target.protocol !== "https:" && target.protocol !== "http:") {
    return Response.json({ error: "Unsupported protocol" }, { status: 400 });
  }

  if (!hostAllowed(target.hostname)) {
    return Response.json(
      { error: `Host not allowed: ${target.hostname}` },
      { status: 403 }
    );
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const upstream = await fetch(target.toString(), {
      signal: controller.signal,
      redirect: "follow",
      cache: "no-store",
      headers: {
        // Looks like a normal browser request so hotlink protection lets it through.
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
        Referer: "https://www.1688.com/",
        Accept: "image/avif,image/webp,image/jpeg,image/png,image/*,*/*;q=0.8",
      },
    });

    if (!upstream.ok) {
      return Response.json(
        { error: `Upstream returned ${upstream.status}` },
        { status: 502 }
      );
    }

    // imgbb answers a deleted file with an HTML page, or redirects to a
    // placeholder host. Both mean "there is no photo here".
    const finalHost = (() => {
      try {
        return new URL(upstream.url).hostname.toLowerCase();
      } catch {
        return target.hostname.toLowerCase();
      }
    })();
    if (finalHost !== target.hostname.toLowerCase() && !hostAllowed(finalHost)) {
      return Response.json({ error: "Placeholder redirect" }, { status: 502 });
    }

    const contentType = upstream.headers.get("content-type") || "";
    if (!contentType.toLowerCase().startsWith("image/")) {
      return Response.json(
        { error: `Not an image (${contentType || "unknown"})` },
        { status: 502 }
      );
    }

    const buffer = Buffer.from(await upstream.arrayBuffer());

    if (buffer.length === 0) {
      return Response.json({ error: "Empty image" }, { status: 502 });
    }
    if (buffer.length > MAX_BYTES) {
      return Response.json({ error: "Image too large" }, { status: 413 });
    }

    return Response.json({
      base64: buffer.toString("base64"),
      mime: contentType.split(";")[0].trim(),
      bytes: buffer.length,
    });
  } catch (err: any) {
    const aborted = err?.name === "AbortError";
    return Response.json(
      { error: aborted ? "Upstream timeout" : err?.message ?? "Fetch failed" },
      { status: 504 }
    );
  } finally {
    clearTimeout(timer);
  }
}
