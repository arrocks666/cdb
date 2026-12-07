// app/api/auth/send-reset-email/route.ts
// Phone-based password reset, implemented against Google's Identity Toolkit
// REST API instead of firebase-admin (which cannot load on Netlify: jose v5 is
// ESM-only and the function is CommonJS).
//
// Customer accounts are phone-derived pseudo-emails
// (01712345678@chinadailybazar.app), so there is no mailbox to send a link to —
// the new password is set directly. There is no OTP: whoever knows the number
// can reset the account. That is the existing product behaviour.

import { NextRequest } from "next/server";
import {
  loadServiceAccount,
  getGoogleAccessToken,
  lookupUidByEmail,
  setPasswordForUid,
  ServiceAccountError,
} from "@/lib/serviceAccount";

export const runtime = "nodejs";
export const maxDuration = 30;

const UNAVAILABLE_MESSAGE =
  "Password reset is temporarily unavailable. Please message us on WhatsApp and we will reset it for you.";

/** Normalise to "01XXXXXXXXX" (11 digits) whenever the input is recognisable. */
function normalizePhone(input: unknown): string | null {
  const digits = String(input ?? "").replace(/\D/g, "");
  if (!digits) return null;

  if (digits.startsWith("880") && digits.length === 13) return "0" + digits.slice(3);
  if (digits.startsWith("88") && digits.length === 12) return "0" + digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits;
  if (digits.length === 10 && digits.startsWith("1")) return "0" + digits;

  return digits;
}

/** Every pseudo-email an account might historically have been created with. */
function emailCandidates(phone: unknown): string[] {
  const digits = String(phone ?? "").replace(/\D/g, "");
  const normalized = normalizePhone(phone);
  const out: string[] = [];

  if (normalized) out.push(`${normalized}@chinadailybazar.app`);
  if (digits) out.push(`${digits}@chinadailybazar.app`);
  if (normalized) out.push(`${normalized.replace(/^0/, "")}@chinadailybazar.app`);

  return [...new Set(out)];
}

function mask(phone: string | null): string {
  if (!phone) return "(unknown)";
  if (phone.length < 6) return phone;
  return `${phone.slice(0, 4)}****${phone.slice(-2)}`;
}

/**
 * Fallback for accounts created with a real email: find the uid via the `users`
 * collection. Every failure here is swallowed — it must never block the happy path.
 */
async function findUidByPhoneInFirestore(phone: unknown): Promise<string | null> {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;

  try {
    const { db } = await import("@/lib/firebase");
    const { collection, getDocs, limit, query, where } = await import("firebase/firestore");

    const variants = [
      ...new Set([
        normalized,
        normalized.replace(/^0/, ""),
        `+88${normalized}`,
        `880${normalized.slice(1)}`,
      ]),
    ];

    for (const field of ["phone", "savedAddress.phone"]) {
      for (const value of variants) {
        try {
          const snap = await getDocs(
            query(collection(db, "users"), where(field, "==", value), limit(1))
          );
          if (!snap.empty) return snap.docs[0].id;
        } catch {
          // missing index / restrictive rules — try the next shape
        }
      }
    }
  } catch (err: any) {
    console.warn("[reset] firestore fallback unavailable:", err?.message ?? err);
  }

  return null;
}

export async function POST(request: NextRequest) {
  const started = Date.now();
  let phoneForLog: string | null = null;

  try {
    let body: any;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid request." }, { status: 400 });
    }

    const { phone, newPassword } = body ?? {};
    phoneForLog = normalizePhone(phone);

    if (!phone || !String(phone).replace(/\D/g, "")) {
      return Response.json({ error: "Please enter your phone number." }, { status: 400 });
    }
    if (!newPassword || String(newPassword).length < 6) {
      return Response.json(
        { error: "Password must be at least 6 characters." },
        { status: 400 }
      );
    }

    // ---- credentials ----
    let sa;
    try {
      sa = loadServiceAccount();
    } catch (err: any) {
      if (err instanceof ServiceAccountError) {
        console.error(
          `[reset] credentials-fail reason=${err.reason} phone=${mask(phoneForLog)} :: ${err.message}`
        );
        return Response.json({ error: UNAVAILABLE_MESSAGE }, { status: 503 });
      }
      throw err;
    }

    const accessToken = await getGoogleAccessToken(sa);

    // ---- find the account ----
    let uid: string | null = null;
    for (const email of emailCandidates(phone)) {
      uid = await lookupUidByEmail(accessToken, sa.projectId, email);
      if (uid) break;
    }

    if (!uid) {
      uid = await findUidByPhoneInFirestore(phone);
    }

    if (!uid) {
      console.warn(`[reset] not-found phone=${mask(phoneForLog)}`);
      return Response.json(
        { error: "No account found with this phone number." },
        { status: 404 }
      );
    }

    // ---- set the password ----
    try {
      await setPasswordForUid(accessToken, sa.projectId, uid, String(newPassword));
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (msg === "PASSWORD_REJECTED") {
        return Response.json(
          { error: "That password was rejected. Use at least 6 characters." },
          { status: 400 }
        );
      }
      if (msg === "USER_NOT_FOUND") {
        return Response.json(
          { error: "No account found with this phone number." },
          { status: 404 }
        );
      }
      throw err;
    }

    console.log(
      `[reset] ok uid=${uid} phone=${mask(phoneForLog)} ms=${Date.now() - started}`
    );

    return Response.json({ success: true });
  } catch (err: any) {
    console.error(
      `[reset] unexpected-fail phone=${mask(phoneForLog)} :: ${err?.message ?? err}`
    );
    return Response.json(
      { error: "Something went wrong on our side. Please try again in a moment." },
      { status: 500 }
    );
  }
}
