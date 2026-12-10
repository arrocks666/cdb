"use client";

// app/admin-panel/fix-order-images/page.tsx
//
// Repair tool for OLD orders whose images were plain imgbb links and are now
// dead (imgbb serves a "not found" card with HTTP 200, so the page cannot
// detect it automatically). Pick the original photo from your computer and it
// is embedded into the order permanently — same mechanism as new orders.

import { useState } from "react";
import { doc, updateDoc, getDocs, collection, serverTimestamp } from "firebase/firestore";
import { db } from "@/lib/firebase";
import type { Order, OrderItem } from "@/lib/OrderContext";
import { fileToThumb } from "@/lib/orderImage";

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

function Thumb({ src }: { src?: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) return <span className="text-2xl">📦</span>;
  return (
    <img
      src={src}
      alt=""
      referrerPolicy="no-referrer"
      className="h-full w-full object-contain p-1"
      onError={() => setFailed(true)}
    />
  );
}

export default function FixOrderImagesPage() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(false);
  const [search, setSearch] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, string>>({});

  const load = async () => {
    setLoading(true);
    try {
      const snap = await getDocs(collection(db, "orders"));
      const list = snap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<Order, "id">),
      })) as unknown as Order[];
      list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
      setOrders(list);
    } catch (err: any) {
      console.error("[fix-order-images] load failed:", err);
      setMessages((m) => ({ ...m, _global: err?.message ?? "Could not load orders" }));
    } finally {
      setLoading(false);
    }
  };

  const replace = async (order: Order, index: number, file: File) => {
    const key = `${order.id}-${index}`;
    setBusy(key);
    setMessages((m) => ({ ...m, [key]: "" }));

    try {
      const thumb = await fileToThumb(file, 200, 0.7);
      if (!thumb) throw new Error("Could not read that image. Try a JPG or PNG.");

      const items: OrderItem[] = (order.items ?? []).map((item, i) =>
        i === index
          ? { ...item, imageOriginal: item.image, image: thumb }
          : item
      );

      await updateDoc(doc(db, "orders", order.id), {
        items: stripUndefined(items),
        updatedAt: serverTimestamp(),
      });

      setOrders((prev) =>
        prev.map((o) => (o.id === order.id ? { ...o, items } : o))
      );
      setMessages((m) => ({ ...m, [key]: "Saved permanently" }));
    } catch (err: any) {
      console.error("[fix-order-images] replace failed:", err);
      setMessages((m) => ({ ...m, [key]: err?.message ?? "Failed" }));
    } finally {
      setBusy(null);
    }
  };

  const q = search.trim().toLowerCase();
  const filtered = orders
    .map((o) => ({
      order: o,
      items: (o.items ?? [])
        .map((item, index) => ({ item, index }))
        .filter(({ item }) =>
          q
            ? String(o.id).toLowerCase().includes(q) ||
              (item.title ?? "").toLowerCase().includes(q)
            : true
        ),
    }))
    .filter((group) => group.items.length > 0);

  return (
    <div>
      <div className="mb-6">
        <div className="inline-flex items-center gap-2 rounded-full border border-gold-primary/40 bg-gold-primary/10 px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-gold-primary">
          <span className="h-1.5 w-1.5 rounded-full bg-gold-primary" />
          Maintenance
        </div>
        <h1 className="mt-3 font-serif text-2xl font-bold text-text-primary md:text-3xl">
          Fix Order Images
        </h1>
        <p className="mt-1 max-w-2xl text-sm text-text-muted">
          For old orders whose photos are gone. Pick the original file from your
          computer — it is embedded into the order and can never break again.
          New orders do not need this.
        </p>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <button
          onClick={load}
          disabled={loading}
          className="rounded-lg bg-gold-primary px-5 py-2.5 text-sm font-semibold text-white shadow-orange-glow transition hover:bg-gold-luxury disabled:opacity-50"
        >
          {loading ? "Loading…" : orders.length ? "Reload orders" : "Load orders"}
        </button>

        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter by order id or product name…"
          className="min-w-[240px] flex-1 rounded-lg border border-border-subtle bg-bg-input px-3 py-2.5 text-sm text-text-primary placeholder:text-text-muted focus:border-gold-primary focus:outline-none"
        />

        {orders.length > 0 && (
          <span className="text-xs text-text-muted">
            {filtered.reduce((n, g) => n + g.items.length, 0)} item(s)
          </span>
        )}
      </div>

      {messages._global && (
        <p className="mb-4 rounded-lg border border-red-primary/30 bg-red-primary/5 px-3 py-2 text-xs text-red-primary">
          {messages._global}
        </p>
      )}

      <div className="space-y-4">
        {filtered.map(({ order, items }) => (
          <div
            key={order.id}
            className="rounded-lg border border-border-subtle bg-white p-3 shadow-card-dark md:p-4"
          >
            <div className="mb-3 flex flex-wrap items-center gap-2 border-b border-border-subtle pb-2">
              <span className="font-mono text-sm font-bold text-gold-primary">
                #{order.id}
              </span>
              <span className="text-xs text-text-muted">
                {order.address?.name || "—"} · {order.address?.phone || "—"}
              </span>
            </div>

            <div className="space-y-2">
              {items.map(({ item, index }) => {
                const key = `${order.id}-${index}`;
                const isBusy = busy === key;
                const permanent = (item.image ?? "").startsWith("data:");

                return (
                  <div
                    key={key}
                    className="flex flex-wrap items-center gap-3 rounded-lg border border-border-subtle bg-bg-input p-2"
                  >
                    <div className="flex h-16 w-16 flex-shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border-subtle bg-white">
                      <Thumb src={item.image} />
                    </div>

                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-text-primary">
                        {item.title ?? item.productId}
                      </p>
                      <p className="text-[11px] text-text-muted">
                        Qty {item.quantity}
                        {permanent ? " · permanent ✓" : " · old link"}
                      </p>
                      {messages[key] && (
                        <p
                          className={`mt-0.5 text-[11px] ${
                            messages[key].includes("Saved")
                              ? "text-success"
                              : "text-red-primary"
                          }`}
                        >
                          {messages[key]}
                        </p>
                      )}
                    </div>

                    <label
                      className={`cursor-pointer rounded-lg border-2 border-gold-primary bg-white px-3 py-2 text-xs font-semibold text-gold-primary transition hover:bg-bg-orange ${
                        isBusy ? "pointer-events-none opacity-50" : ""
                      }`}
                    >
                      {isBusy ? "Saving…" : permanent ? "Replace photo" : "Attach photo"}
                      <input
                        type="file"
                        accept="image/*"
                        className="sr-only"
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          if (file) void replace(order, index, file);
                          e.target.value = "";
                        }}
                      />
                    </label>
                  </div>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {orders.length === 0 && !loading && (
        <p className="rounded-lg border border-dashed border-border-subtle bg-white p-10 text-center text-sm text-text-muted">
          Press “Load orders” to start.
        </p>
      )}
    </div>
  );
}
