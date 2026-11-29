// app/api/health/route.ts
// Quick check for "is the Firebase Admin key actually loaded and usable?".
//
// Open /api/health in a browser after deploying. No secrets are returned.
//   { "ok": true,  "adminAuth": "ok",    "source": "base64" }
//   { "ok": false, "adminAuth": "error", "source": "none", "reason": "missing-env", ... }
//
// Makes no network call to Firebase, so it is safe to refresh as often as you like.

import { getAdminConfigStatus } from "@/lib/firebaseAdmin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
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
}
