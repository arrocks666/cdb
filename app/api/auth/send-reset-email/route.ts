// app/api/auth/send-reset-email/route.ts
import { NextRequest } from "next/server";
import { getAuth } from "firebase-admin/auth";
import { getApps, initializeApp, cert } from "firebase-admin/app";
import { doc, getDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  try {
    const { phone, newPassword } = await request.json();

    if (!phone || !newPassword || newPassword.length < 6) {
      return Response.json({ error: "Phone and valid password required" }, { status: 400 });
    }

    // ✅ Initialize Firebase Admin by reading the key from Firestore
    if (getApps().length === 0) {
      try {
        const keyDoc = await getDoc(doc(db, "settings", "admin"));
        const base64 = keyDoc.data()?.base64;

        if (!base64) {
          return Response.json({ error: "Missing Admin Key in Firestore." }, { status: 500 });
        }

        const json = Buffer.from(base64, "base64").toString("utf-8");
        const serviceAccount = JSON.parse(json);
        
        if (serviceAccount.private_key) {
          serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
        }

        initializeApp({ credential: cert(serviceAccount) });
      } catch (initErr: any) {
        console.error("Firebase Init Error:", initErr);
        return Response.json({ error: "Failed to initialize Admin SDK." }, { status: 500 });
      }
    }

    const auth = getAuth();
    
    // Normalize the phone number to match Firebase Auth format
    const digits = phone.replace(/\D/g, "");
    let normalized = digits;
    if (digits.startsWith("880") && digits.length === 13) normalized = "0" + digits.slice(3);
    else if (digits.startsWith("88") && digits.length === 13) normalized = "0" + digits.slice(3);

    const generatedEmail = `${normalized}@chinadailybazar.app`;

    try {
      // 1. Find the user
      const user = await auth.getUserByEmail(generatedEmail);
      
      // 2. Update the password
      await auth.updateUser(user.uid, { password: newPassword });

      return Response.json({ success: true });
    } catch (err: any) {
      if (err.code === 'auth/user-not-found') {
        return Response.json({ error: "No account found with this phone number." }, { status: 404 });
      }
      throw err;
    }

  } catch (err: any) {
    console.error("Reset error:", err);
    return Response.json({ error: err.message || "Failed to reset password." }, { status: 500 });
  }
}