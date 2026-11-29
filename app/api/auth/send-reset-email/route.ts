import { NextRequest } from "next/server";
import { getAuth } from "firebase-admin/auth";
import { getApps, initializeApp, cert } from "firebase-admin/app";

// Initialize Firebase Admin (using your Base64 method)
if (getApps().length === 0) {
  const base64 = process.env.FIREBASE_SERVICE_ACCOUNT_BASE64;
  if (base64) {
    const json = Buffer.from(base64, "base64").toString("utf-8");
    const serviceAccount = JSON.parse(json);
    if (serviceAccount.private_key) {
      serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
    }
    initializeApp({ credential: cert(serviceAccount) });
  }
}

export async function POST(request: NextRequest) {
  try {
    const { phone, newPassword } = await request.json();

    if (!phone || !newPassword || newPassword.length < 6) {
      return Response.json({ error: "Phone and valid password required" }, { status: 400 });
    }

    const auth = getAuth();
    
    // Normalize the phone number to match your Firebase Auth format
    const digits = phone.replace(/\D/g, "");
    let normalized = digits;
    if (digits.startsWith("880") && digits.length === 13) normalized = "0" + digits.slice(3);
    else if (digits.startsWith("88") && digits.length === 13) normalized = "0" + digits.slice(3);

    const generatedEmail = `${normalized}@chinadailybazar.app`;

    // 1. Find the user by their generated email
    const user = await auth.getUserByEmail(generatedEmail);

    // 2. Update their password directly
    await auth.updateUser(user.uid, { password: newPassword });

    return Response.json({ success: true });
  } catch (err: any) {
    console.error("Reset error:", err);
    if (err.code === 'auth/user-not-found') {
      return Response.json({ error: "No account found with this phone number." }, { status: 404 });
    }
    return Response.json({ error: err.message }, { status: 500 });
  }
}