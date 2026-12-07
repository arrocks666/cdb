// app/api/health/route.ts
// Checks the credential that the password-reset path actually uses.
// No firebase-admin import at all, so this endpoint cannot 500.

import { serviceAccountStatus } from "@/lib/serviceAccount";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const status = serviceAccountStatus();

  return Response.json(
    {
      ok: status.ok,
      credentials: status.ok ? "ok" : "error",
      ...(status.ok
        ? { projectId: status.projectId, source: status.source }
        : { reason: status.reason, detail: status.detail }),
      resetPath: "identitytoolkit-rest",
      time: new Date().toISOString(),
    },
    { status: status.ok ? 200 : 503 }
  );
}
