"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  ReactNode,
  useCallback,
} from "react";
import {
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where,
  orderBy,
  serverTimestamp,
  setDoc,
  updateDoc,
} from "firebase/firestore";
import { db, auth } from "./firebase";
import { sendOrderEmail } from "./sendEmail";
import { makeOrderThumb, MAX_THUMBS_PER_ORDER } from "./orderImage";

export type OrderStatus =
  | "placed" | "confirmed" | "processing" | "shipped" | "arrived" | "out-for-delivery" | "delivered";

export type OrderItem = {
  productId: string; colorId: string; colorLabel?: string; size?: string;
  quantity: number; price: number; costPrice?: number; title?: string;
  image?: string; adminPhoto?: string; isLive?: boolean; variant?: string;
  // ✅ Original remote URL, kept for records after `image` becomes a
  // permanent embedded copy (data: URL). Never used for display.
  imageOriginal?: string;
};

export type OrderPayment = {
  id: string; amount: number; date: number; note?: string; addedBy?: string;
};

export type OrderCharges = {
  chinaLocalCourier?: number; shippingCharge?: number; bdCourier?: number;
  shippingWeightKg?: number; shippingRatePerKg?: number;
  showChinaLocalCourier?: boolean; showShippingCharge?: boolean; showBdCourier?: boolean;
};

export type OrderService = { id: string; name: string; price: number; };

export type Order = {
  id: string; userId: string; userPhone: string | null; createdAt: number;
  createdAtServer?: unknown; updatedAt?: unknown; items: OrderItem[];
  subtotal: number; shipping: number; total: number; costTotal?: number; profit?: number;
  paymentMethod: string; status: OrderStatus;
  address: { name: string; phone: string; address: string; district: string; email?: string; };
  transactionId?: string; paidAmount?: number; dueAmount?: number;
  paymentScreenshots?: string[]; payments?: OrderPayment[];
  chinaOrderId?: string; chinaOrderIds?: string[]; adminNotes?: string;
  statusUpdatedAt?: unknown;
  statusNotes?: { [status: string]: string };
  whatsappNumber?: string; selectedServices?: OrderService[]; charges?: OrderCharges;
};

type OrderContextType = {
  orders: Order[]; loading: boolean;
  addOrder: (order: Omit<Order, "id" | "createdAt" | "status" | "userId" | "userPhone">) => Promise<Order>;
  getOrder: (id: string) => Order | undefined; refresh: () => Promise<void>; clear: () => void;
};

const OrderContext = createContext<OrderContextType | null>(null);

function stripUndefined<T>(obj: T): T {
  if (Array.isArray(obj)) return obj.map((v) => stripUndefined(v)) as unknown as T;
  if (obj && typeof obj === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefined(v);
    }
    return out as T;
  }
  return obj;
}

async function generateUniqueOrderId(): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = String(Math.floor(100000 + Math.random() * 900000));
    const ref = doc(db, "orders", id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return id;
  }
  return String(Date.now()).slice(-6);
}

/**
 * ✅ Replace each item's third-party image URL with a permanent embedded copy.
 *
 * Never throws. Returns the updated item list, or null when there was nothing
 * to do (or nothing could be fetched).
 */
export async function attachOrderThumbs(
  orderId: string,
  items: OrderItem[]
): Promise<OrderItem[] | null> {
  try {
    const targets = items
      .slice(0, MAX_THUMBS_PER_ORDER)
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => item.image && !item.image.startsWith("data:"));

    if (targets.length === 0) return null;

    const results = await Promise.all(
      targets.map(async ({ item, index }) => ({
        index,
        thumb: await makeOrderThumb(item.image),
      }))
    );

    const byIndex = new Map<number, string>();
    for (const r of results) {
      if (r.thumb) byIndex.set(r.index, r.thumb);
    }
    if (byIndex.size === 0) return null;

    const updatedItems = items.map((item, index) => {
      const thumb = byIndex.get(index);
      if (!thumb) return item;
      return { ...item, imageOriginal: item.image, image: thumb };
    });

    await updateDoc(doc(db, "orders", orderId), {
      items: stripUndefined(updatedItems),
      updatedAt: serverTimestamp(),
    });

    return updatedItems;
  } catch (err) {
    console.warn("[attachOrderThumbs] skipped:", err);
    return null;
  }
}

export function OrderProvider({ children }: { children: ReactNode }) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchOrders = useCallback(async () => {
    const user = auth.currentUser;
    if (!user) { setOrders([]); setLoading(false); return; }
    try {
      const q = query(collection(db, "orders"), where("userId", "==", user.uid), orderBy("createdAt", "desc"));
      const snap = await getDocs(q);
      const list = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Order, "id">) }));
      setOrders(list);
    } catch (err) { console.error("Error loading orders:", err); setOrders([]); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => {
    const unsub = auth.onAuthStateChanged((user) => { if (user) fetchOrders(); else { setOrders([]); setLoading(false); } });
    return () => unsub();
  }, [fetchOrders]);

  const addOrder = async (draft: Omit<Order, "id" | "createdAt" | "status" | "userId" | "userPhone">): Promise<Order> => {
    const user = auth.currentUser;
    if (!user) throw new Error("Must be logged in to place an order");

    const orderId = await generateUniqueOrderId();
    const ref = doc(db, "orders", orderId);
    const total = draft.total;
    const paidAmount = draft.paidAmount ?? total;
    const dueAmount = Math.max(0, total - paidAmount);
    const initialPayments: OrderPayment[] = [];
    if (paidAmount > 0) {
      initialPayments.push({ id: `p_${Date.now()}_init`, amount: paidAmount, date: Date.now(), note: draft.transactionId ? `TXN: ${draft.transactionId}` : undefined, addedBy: "customer" });
    }
    const newOrder: Order = { ...draft, id: orderId, userId: user.uid, userPhone: user.phoneNumber ?? null, createdAt: Date.now(), status: "placed", paidAmount, dueAmount, payments: initialPayments };
    const clean = stripUndefined({ ...newOrder, createdAtServer: serverTimestamp(), statusUpdatedAt: serverTimestamp() });

    await setDoc(ref, clean);

    // ✅ Show the order immediately.
    setOrders((prev) => [newOrder, ...prev]);

    // ✅ EMAIL FIRST — fired straight away, so closing the tab can never swallow
    // it. At this moment the product images are still live (the customer was
    // just looking at them), so the email renders correctly today.
    sendOrderEmail(newOrder).catch((err) =>
      console.error("❌ Email sending failed:", err)
    );

    // ✅ THEN freeze the images into the order, in the background. Nothing waits
    // on this: it only upgrades the stored URLs to permanent copies.
    attachOrderThumbs(orderId, newOrder.items)
      .then((updatedItems) => {
        if (!updatedItems) return;
        setOrders((prev) =>
          prev.map((o) => (o.id === orderId ? { ...o, items: updatedItems } : o))
        );
      })
      .catch(() => {});

    return newOrder;
  };

  const getOrder = (id: string) => orders.find((o) => o.id === id);
  const refresh = async () => { await fetchOrders(); };
  const clear = () => { setOrders([]); };

  return (
    <OrderContext.Provider value={{ orders, loading, addOrder, getOrder, refresh, clear }}>
      {children}
    </OrderContext.Provider>
  );
}

export function useOrders() {
  const ctx = useContext(OrderContext);
  if (!ctx) throw new Error("useOrders must be used inside OrderProvider");
  return ctx;
}

export const STATUS_ORDER: OrderStatus[] = ["placed", "confirmed", "processing", "shipped", "arrived", "out-for-delivery", "delivered"];
export const STATUS_LABELS: Record<OrderStatus, string> = {
  placed: "Order Placed", confirmed: "Payment Confirmed", processing: "Processing in China",
  shipped: "Shipped to Bangladesh", arrived: "Arrived in Bangladesh", "out-for-delivery": "Out for Delivery", delivered: "Delivered",
};
