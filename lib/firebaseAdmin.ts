// lib/firebaseAdmin.ts
// ONE place that initialises Firebase Admin.
//
// Why this file exists:
//   Three routes used to each do their own `initializeApp` with different env
//   var names (FIREBASE_SERVICE_ACCOUNT_BASE64 in two of them, FIREBASE_ADMIN_*
//   in the third). So a missing key broke one route and not another, and a
//   malformed key threw at import time — before the handler could return a
//   clean JSON error to the customer.
//
// Rules of this file:
//   • Nothing throws at import time.
//   • A broken/missing key throws AdminConfigError only when a request runs.
//   • Uses a NAMED app ("cdb-admin") so it can never inherit a credential that
//     another route happened to initialise first.
//   • Reads FIREBASE_SERVICE_ACCOUNT_BASE64 first, then the FIREBASE_ADMIN_* trio.
//   • The PEM is parsed with node:crypto up front, so a corrupted key fails with
//     a clear reason instead of an opaque error on the first API call.

import crypto from "crypto";
import { cert, getApp, initializeApp, type App } from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";

const APP_NAME = "cdb-admin";

export type AdminConfigReason =
  | "missing-env"
  | "bad-base64"
  | "bad-json"
  | "bad-private-key"
  | "init-failed";

export class AdminConfigError extends Error {
  reason: AdminConfigReason;

  constructor(reason: AdminConfigReason, message: string) {
    super(message);
    this.name = "AdminConfigError";
    this.reason = reason;
  }
}

/** Repair a private key that arrived with literal "\n" escapes. */
function repairPrivateKey(key: unknown): string {
  return String(key ?? "").replace(/\\n/g, "\n").trim();
}

/**
 * Prove the PEM is actually usable. This is the step that catches a base64
 * string that decoded "fine" but lost its newlines — the classic copy-paste
 * failure that otherwise surfaces much later as a confusing auth error.
 */
function assertUsablePrivateKey(pem: string): void {
  if (!pem.includes("BEGIN PRIVATE KEY") && !pem.includes("BEGIN RSA PRIVATE KEY")) {
    throw new AdminConfigError(
      "bad-private-key",
      "private_key is missing its BEGIN/END markers — the newlines in the key were probably lost."
    );
  }
  try {
    crypto.createPrivateKey(pem);
  } catch (err: any) {
    throw new AdminConfigError(
      "bad-private-key",
      `private_key could not be parsed: ${err?.message ?? "unknown error"}`
    );
  }
}

/** Option 1: one base64 blob containing the whole service-account JSON. */
function fromServiceAccountBase64(): Record<string, unknown> | null {
  const rawEnv = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
  if (!rawEnv) return null;

  // Tolerate quotes, wrapping and stray whitespace from dashboard copy-paste.
  const raw = rawEnv.trim().replace(/^["']|["']$/g, "").replace(/\s+/g, "");
  if (!raw) return null;

  const json = Buffer.from(raw, "base64").toString("utf-8").replace(/^\uFEFF/, "").trim();

  if (!json) {
    throw new AdminConfigError(
      "bad-base64",
      "FIREBASE_SERVICE_ACCOUNT_BASE64 decoded to an empty string — the value was probably truncated."
    );
  }
  if (json.includes("\u0000")) {
    throw new AdminConfigError(
      "bad-base64",
      "FIREBASE_SERVICE_ACCOUNT_BASE64 decoded to UTF-16 garbage. Re-encode it as UTF-8/ASCII base64."
    );
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(json);
  } catch (err: any) {
    throw new AdminConfigError(
      "bad-json",
      `FIREBASE_SERVICE_ACCOUNT_BASE64 did not decode to valid JSON: ${err?.message ?? "parse error"}`
    );
  }

  const privateKey = repairPrivateKey(parsed.private_key);
  if (!privateKey) {
    throw new AdminConfigError("bad-private-key", "Decoded service account has no private_key field.");
  }
  assertUsablePrivateKey(privateKey);

  return { ...parsed, private_key: privateKey };
}

/** Option 2: the three separate FIREBASE_ADMIN_* variables. */
function fromEnvTrio(): Record<string, unknown> | null {
  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL;
  const rawKey = process.env.FIREBASE_ADMIN_PRIVATE_KEY;
  if (!projectId || !clientEmail || !rawKey) return null;

  const privateKey = repairPrivateKey(rawKey);
  assertUsablePrivateKey(privateKey);

  return { projectId, clientEmail, private_key: privateKey };
}

export type AdminConfigSource = "base64" | "env-trio" | "none";

function detectSource(): AdminConfigSource {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_BASE64) return "base64";
  if (process.env.FIREBASE_ADMIN_PRIVATE_KEY) return "env-trio";
  return "none";
}

let cachedAuth: Auth | null = null;

/** Throws AdminConfigError (never at import time) if the key is unusable. */
export function getAdminAuth(): Auth {
  if (cachedAuth) return cachedAuth;

  // Reuse our own named app if a previous request already built it.
  let app: App | null = null;
  try {
    app = getApp(APP_NAME);
  } catch {
    app = null;
  }

  if (!app) {
    const serviceAccount = fromServiceAccountBase64() ?? fromEnvTrio();

    if (!serviceAccount) {
      throw new AdminConfigError(
        "missing-env",
        "No Firebase Admin credentials found. Set FIREBASE_SERVICE_ACCOUNT_BASE64 (or FIREBASE_ADMIN_PROJECT_ID/_CLIENT_EMAIL/_PRIVATE_KEY)."
      );
    }

    try {
      app = initializeApp({ credential: cert(serviceAccount as any) }, APP_NAME);
    } catch (err: any) {
      throw new AdminConfigError(
        "init-failed",
        `initializeApp failed: ${err?.message ?? "unknown error"}`
      );
    }
  }

  cachedAuth = getAuth(app);
  return cachedAuth;
}

export type AdminConfigStatus = {
  ok: boolean;
  adminAuth: "ok" | "error";
  source: AdminConfigSource;
  reason?: AdminConfigReason;
  detail?: string;
};

/**
 * Non-throwing status for /api/health. Initialises the app and parses the PEM,
 * but makes no network call, so it is safe to hit as often as you like.
 */
export function getAdminConfigStatus(): AdminConfigStatus {
  const source = detectSource();
  try {
    getAdminAuth();
    return { ok: true, adminAuth: "ok", source };
  } catch (err: any) {
    return {
      ok: false,
      adminAuth: "error",
      source,
      reason: err?.reason ?? "init-failed",
      detail: String(err?.message ?? err).slice(0, 300),
    };
  }
}
