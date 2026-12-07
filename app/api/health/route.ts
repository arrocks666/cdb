// app/api/health/route.ts
// Quick check for "is the Firebase Admin key actually loaded and usable?".
//
// Open /api/health in a browser after deploying. No secrets are returned.
//   { "ok": true,  "adminAuth": "ok",    "source": "base64" }
//   { "ok": false, "adminAuth": "error", "source": "none", "reason": "missing-env", ... }
//
// The firebase-admin import is DYNAMIC and wrapped in try/catch on purpose: if
// the SDK itself fails to load (bundling/native-module problems), this endpoint
// must still answer with JSON instead of an HTML 500 page.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const { getAdminConfigStatus } = await import("@/lib/firebaseAdmin");
    const status = getAdminConfigStatus();

    return Response.json(
      {
        ok: status.ok,
        adminAuth: status.adminAuth,
        source: status.source,
        ...(status.ok ? {} : { reason: status.reason, detail: status.detail }),
        time: new Date().toISOString(),
      },
      { status: status.ok ? 200 : 503 }
    );
  } catch (err: any) {
    // The SDK module itself blew up (native module / bundling problem).
    return Response.json(
      {
        ok: false,
        adminAuth: "error",
        source: "unknown",
        reason: "import-failed",
        detail: String(err?.message ?? err).slice(0, 300),
        time: new Date().toISOString(),
      },
      { status: 503 }
    );
  }
}
