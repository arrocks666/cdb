// lib/serviceAccount.ts
// Service-account handling + Google REST calls, with ZERO firebase-admin
// imports. This file can be loaded safely in any serverless runtime: it only
// needs node:crypto and fetch.
//
// Why it exists: firebase-admin → jwks-rsa → jose v5 (ESM-only) cannot be
// require()d by Netlify's CommonJS function loader, which crashed every route
// that imported the SDK. Talk to the REST API instead.

import crypto from "crypto";

export type ServiceAccount = {
  projectId: string;
  clientEmail: string;
  privateKey: string;
};

export type ServiceAccountReason =
  | "missing-env"
  | "bad-base64"
  | "bad-json"
  | "bad-private-key";

export class ServiceAccountError extends Error {
  reason: ServiceAccountReason;

  constructor(reason: ServiceAccountReason, message: string) {
    super(message);
    this.name = "ServiceAccountError";
    this.reason = reason;
  }
}

function repairPrivateKey(key: unknown): string {
  return String(key ?? "").replace(/\\n/g, "\n").trim();
}

/** Parse the PEM so a corrupted key fails here, with a clear reason. */
function assertUsablePrivateKey(pem: string): void {
  if (!pem.includes("BEGIN PRIVATE KEY") && !pem.includes("BEGIN RSA PRIVATE KEY")) {
    throw new ServiceAccountError(
      "bad-private-key",
      "private_key is missing its BEGIN/END markers — newlines were probably lost."
    );
  }
  try {
    crypto.createPrivateKey(pem);
  } catch (err: any) {
    throw new ServiceAccountError(
      "bad-private-key",
      `private_key could not be parsed: ${err?.message ?? "unknown error"}`
    );
  }
}

export function loadServiceAccount(): ServiceAccount {
  // Option 1: one base64 blob with the whole JSON.
  const rawEnv = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
  if (rawEnv) {
    const raw = rawEnv.trim().replace(/^["']|["']$/g, "").replace(/\s+/g, "");
    const json = Buffer.from(raw, "base64").toString("utf-8").replace(/^\uFEFF/, "").trim();

    if (!json) {
      throw new ServiceAccountError(
        "bad-base64",
        "FIREBASE_SERVICE_ACCOUNT_BASE64 decoded to an empty string."
      );
    }
    if (json.includes("\u0000")) {
      throw new ServiceAccountError(
        "bad-base64",
        "FIREBASE_SERVICE_ACCOUNT_BASE64 decoded to UTF-16 garbage."
      );
    }

    let parsed: any;
    try {
      parsed = JSON.parse(json);
    } catch (err: any) {
      throw new ServiceAccountError(
        "bad-json",
        `FIREBASE_SERVICE_ACCOUNT_BASE64 is not valid JSON: ${err?.message ?? "parse error"}`
      );
    }

    const privateKey = repairPrivateKey(parsed.private_key);
    if (!privateKey) {
      throw new ServiceAccountError("bad-private-key", "Decoded account has no private_key.");
    }
    assertUsablePrivateKey(privateKey);

    if (!parsed.project_id || !parsed.client_email) {
      throw new ServiceAccountError("bad-json", "Decoded account has no project_id / client_email.");
    }

    return {
      projectId: String(parsed.project_id),
      clientEmail: String(parsed.client_email),
      privateKey,
    };
  }

  // Option 2: the three separate FIREBASE_ADMIN_* variables.
  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL;
  const rawKey = process.env.FIREBASE_ADMIN_PRIVATE_KEY;
  if (projectId && clientEmail && rawKey) {
    const privateKey = repairPrivateKey(rawKey);
    assertUsablePrivateKey(privateKey);
    return { projectId, clientEmail, privateKey };
  }

  throw new ServiceAccountError(
    "missing-env",
    "No credentials. Set FIREBASE_SERVICE_ACCOUNT_BASE64 (or FIREBASE_ADMIN_PROJECT_ID/_CLIENT_EMAIL/_PRIVATE_KEY)."
  );
}

export function serviceAccountStatus() {
  try {
    const sa = loadServiceAccount();
    return {
      ok: true as const,
      projectId: sa.projectId,
      source: process.env.FIREBASE_SERVICE_ACCOUNT_BASE64 ? "base64" : "env-trio",
    };
  } catch (err: any) {
    return {
      ok: false as const,
      reason: (err?.reason ?? "unknown") as string,
      detail: String(err?.message ?? err).slice(0, 300),
    };
  }
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Exchange the service-account key for a Google OAuth access token.
 * Standard JWT-bearer flow, signed locally with RSA-SHA256.
 */
export async function getGoogleAccessToken(
  sa: ServiceAccount,
  scope: string = "https://www.googleapis.com/auth/identitytoolkit"
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);

  const unsigned = `${b64url(
    JSON.stringify({ alg: "RS256", typ: "JWT" })
  )}.${b64url(
    JSON.stringify({
      iss: sa.clientEmail,
      scope,
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600,
    })
  )}`;

  const signer = crypto.createSign("RSA-SHA256");
  signer.update(unsigned);
  const jwt = `${unsigned}.${b64url(signer.sign(sa.privateKey))}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });

  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.access_token) {
    throw new Error(
      data?.error_description || data?.error || `Token request failed (${res.status})`
    );
  }
  return String(data.access_token);
}

/** Returns the Firebase localId (uid) for an email, or null if no such user. */
export async function lookupUidByEmail(
  accessToken: string,
  projectId: string,
  email: string
): Promise<string | null> {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:lookup`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ email: [email] }),
    }
  );

  const data = await res.json().catch(() => null);

  if (!res.ok) {
    const code = String(data?.error?.message ?? "");
    if (res.status === 404 || /USER_NOT_FOUND|EMAIL_NOT_FOUND/i.test(code)) return null;
    if (/INVALID_EMAIL|INVALID_ARGUMENT/i.test(code)) return null;
    throw new Error(code || `lookup failed (${res.status})`);
  }

  return data?.users?.[0]?.localId ?? null;
}

/** Sets a new password for a uid. Throws on failure. */
export async function setPasswordForUid(
  accessToken: string,
  projectId: string,
  localId: string,
  password: string
): Promise<void> {
  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/projects/${projectId}/accounts:update`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ localId, password }),
    }
  );

  if (!res.ok) {
    const data = await res.json().catch(() => null);
    const code = String(data?.error?.message ?? "");
    if (/PASSWORD/i.test(code)) {
      throw new Error("PASSWORD_REJECTED");
    }
    if (/USER_NOT_FOUND/i.test(code)) {
      throw new Error("USER_NOT_FOUND");
    }
    throw new Error(code || `update failed (${res.status})`);
  }
}
