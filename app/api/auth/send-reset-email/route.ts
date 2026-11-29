// app/api/auth/send-reset-email/route.ts
// Phone-based password reset.
//
// Customer accounts are phone-derived pseudo-emails (01712345678@chinadailybazar.app),
// so there is no real mailbox to send a link to — we set the password directly.
// There is no OTP: whoever knows the number can reset the account. That is the
// existing product behaviour; this file only makes it reliable and safe to fail.
//
// Guarantees:
//   • Always returns JSON (never an HTML 500 page, so the client can always parse it).
//   • A missing/broken service-account key returns 503 with a human message.
//   • Accepts every common phone format, including 10 digits with no leading zero.
//   • Falls back to the `users` collection when the account was not created
//     with a pseudo-email (real-email signups).

import { NextRequest } from "next/server";
import type { Auth, UserRecord } from "firebase-admin/auth";
import { getAdminAuth, AdminConfigError } from "@/lib/firebaseAdmin";

export const runtime = "nodejs";
export const maxDuration = 30;

const UNAVAILABLE_MESSAGE =
  "Password reset is temporarily unavailable. Please message us on WhatsApp and we will reset it for you.";

/** Normalise to "01XXXXXXXXX" (11 digits) whenever the input is recognisable. */
function normalizePhone(input: unknown): string | null {
  const digits = String(input ?? "").replace(/\D/g, "");
  if (!digits) return null;

  if (digits.startsWith("880") && digits.length === 13) return "0" + digits.slice(3); // +8801XXXXXXXXX
  if (digits.startsWith("88") && digits.length === 12) return "0" + digits.slice(2);  // 881XXXXXXXXX
  if (digits.length === 11 && digits.startsWith("0")) return digits;                  // 01XXXXXXXXX
  if (digits.length === 10 && digits.startsWith("1")) return "0" + digits;            // 1XXXXXXXXX

  return digits; // unknown shape: still attempt it rather than reject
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

/** Lookup by the phone-derived emails. Throws auth/user-not-found only if none match. */
async function findUserByEmail(auth: Auth, emails: string[]): Promise<UserRecord | null> {
  for (const email of emails) {
    try {
      return await auth.getUserByEmail(email);
    } catch (err: any) {
      if (err?.code !== "auth/user-not-found") throw err;
    }
  }
  return null;
}

/**
 * Fallback for accounts that were created with a real email instead of a
 * pseudo-email: find the uid via the `users` collection, then confirm it exists
 * in Auth. Every failure here is swallowed — this must never block the happy path.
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
          // Missing index / restrictive rules / network — just try the next shape.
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
    // ---------- 1. Parse + validate input ----------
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

    // ---------- 2. Admin SDK ----------
    let auth: Auth;
    try {
      auth = getAdminAuth();
    } catch (err: any) {
      if (err instanceof AdminConfigError) {
        console.error(
          `[reset] admin-config-fail reason=${err.reason} phone=${mask(phoneForLog)} :: ${err.message}`
        );
        return Response.json({ error: UNAVAILABLE_MESSAGE }, { status: 503 });
      }
      throw err;
    }

    // ---------- 3. Find the account ----------
    let user = await findUserByEmail(auth, emailCandidates(phone));

    if (!user) {
      const uid = await findUidByPhoneInFirestore(phone);
      if (uid) {
        try {
          user = await auth.getUser(uid);
        } catch (err: any) {
          if (err?.code !== "auth/user-not-found") throw err;
        }
      }
    }

    if (!user) {
      console.warn(`[reset] not-found phone=${mask(phoneForLog)}`);
      return Response.json(
        { error: "No account found with this phone number." },
        { status: 404 }
      );
    }

    // ---------- 4. Set the password ----------
    try {
      await auth.updateUser(user.uid, { password: String(newPassword) });
    } catch (err: any) {
      if (err?.code === "auth/invalid-password" || err?.code === "auth/weak-password") {
        return Response.json(
          { error: "That password was rejected. Use at least 6 characters." },
          { status: 400 }
        );
      }
      if (err?.code === "auth/user-not-found") {
        return Response.json(
          { error: "No account found with this phone number." },
          { status: 404 }
        );
      }
      throw err;
    }

    console.log(
      `[reset] ok uid=${user.uid} phone=${mask(phoneForLog)} ms=${Date.now() - started}`
    );

    return Response.json({ success: true });
  } catch (err: any) {
    console.error(
      `[reset] unexpected-fail phone=${mask(phoneForLog)} code=${err?.code ?? "none"} :: ${err?.message ?? err}`
    );
    return Response.json(
      { error: "Something went wrong on our side. Please try again in a moment." },
      { status: 500 }
    );
  }
}
