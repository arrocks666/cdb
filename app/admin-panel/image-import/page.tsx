"use client";

// app/admin-panel/image-import/page.tsx
//
// Admin flow: upload a photo → 1688 image search → the matches appear with a
// text summary of their variants/colours → pick category + subcategory → the
// product is published into the store like any other product.
//
// The image search pipeline itself (app/api/image-search, lib/image-search.ts)
// is NOT touched — this page only calls the existing endpoints and then writes
// categoryId / subcategoryId / isLive:false onto the product document that the
// pipeline has already created.

import { useState, useEffect, useRef } from "react";
import {
  doc,
  updateDoc,
  setDoc,
  getDoc,
  serverTimestamp,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { categories } from "@/lib/categories";
import { formatBDT } from "@/lib/data";
import type { LiveProduct } from "@/lib/liveProduct";

type PublishState = "idle" | "saving" | "done" | "error";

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

export default function AdminImageImportPage() {
  const [preview, setPreview] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState<LiveProduct[]>([]);
  const [error, setError] = useState<string | null>(null);

  // productId → chosen category / subcategory
  const [choices, setChoices] = useState<
    Record<string, { categoryId: string; subcategoryId: string }>
  >({});
  // productId → publish state
  const [states, setStates] = useState<Record<string, PublishState>>({});
  const [messages, setMessages] = useState<Record<string, string>>({});

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, []);

  const stopPolling = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    pollRef.current = null;
  };

  const resetAll = () => {
    stopPolling();
    setPreview(null);
    setResults([]);
    setError(null);
    setSearching(false);
    setChoices({});
    setStates({});
    setMessages({});
  };

  const startSearch = async (file: File) => {
    setError(null);
    setResults([]);
    setChoices({});
    setStates({});
    setMessages({});
    setSearching(true);

    try {
      // Keep the upload small — the API caps at 5MB.
      const { resizeImage } = await import("@/lib/resizeImage");
      const small = await resizeImage(file, 1200, 0.85);

      const fd = new FormData();
      fd.append("image", small);

      const res = await fetch("/api/image-search", { method: "POST", body: fd });
      const data = await res.json().catch(() => null);

      if (!res.ok || !data?.jobId) {
        throw new Error(data?.error || "Could not start the search.");
      }

      const jobId: string = data.jobId;
      let misses = 0;

      stopPolling();
      pollRef.current = setInterval(async () => {
        try {
          const statusRes = await fetch(
            `/api/image-search/status?jobId=${jobId}`,
            { cache: "no-store" }
          );

          // Serverless cold start can lose the in-memory job — retry a few times.
          if (statusRes.status === 404) {
            misses += 1;
            if (misses >= 5) {
              stopPolling();
              setSearching(false);
              setError("The search service restarted. Please try the photo again.");
            }
            return;
          }

          if (!statusRes.ok) return;

          const job = await statusRes.json();
          const incoming: LiveProduct[] = job.products ?? [];
          if (incoming.length > 0) setResults(incoming);

          if (job.status === "done") {
            stopPolling();
            setSearching(false);
            if (incoming.length === 0) {
              setError(job.error || "No matching products found. Try a clearer photo.");
            }
          } else if (job.status === "error") {
            stopPolling();
            setSearching(false);
            setError(job.error || "Search failed. Please try again.");
          }
        } catch {
          // transient — keep polling
        }
      }, 2000);
    } catch (err: any) {
      setSearching(false);
      setError(err?.message ?? "Search failed.");
    }
  };

  const handleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setError("Please select an image file.");
      return;
    }
    setPreview(URL.createObjectURL(file));
    await startSearch(file);
    e.target.value = "";
  };

  const setChoice = (
    productId: string,
    patch: Partial<{ categoryId: string; subcategoryId: string }>
  ) => {
    setChoices((prev) => ({
      ...prev,
      [productId]: {
        categoryId: prev[productId]?.categoryId ?? "",
        subcategoryId: prev[productId]?.subcategoryId ?? "",
        ...patch,
      },
    }));
  };

  const publish = async (p: LiveProduct) => {
    const choice = choices[p.id];
    if (!choice?.categoryId || !choice?.subcategoryId) {
      setMessages((m) => ({ ...m, [p.id]: "Choose a category and subcategory first." }));
      return;
    }

    setStates((s) => ({ ...s, [p.id]: "saving" }));
    setMessages((m) => ({ ...m, [p.id]: "" }));

    const payload = {
      categoryId: choice.categoryId,
      subcategoryId: choice.subcategoryId,
      isLive: false,
      lastSeenAt: Date.now(),
    };

    try {
      const ref = doc(db, "products", p.id);
      const snap = await getDoc(ref);

      if (snap.exists()) {
        await updateDoc(ref, { ...payload, updatedAt: serverTimestamp() });
      } else {
        // The pipeline's save failed — write the whole product from what we have.
        const clean = stripUndefined({
          ...p,
          ...payload,
          isFlashSale: false,
          isTrending: false,
          isFeatured: false,
          views: 0,
        });
        await setDoc(
          ref,
          { ...clean, updatedAt: serverTimestamp() },
          { merge: true }
        );
      }

      setStates((s) => ({ ...s, [p.id]: "done" }));
      setMessages((m) => ({
        ...m,
        [p.id]: "Published. It appears in the store immediately.",
      }));
    } catch (err: any) {
      console.error("[image-import] publish failed:", err);
      setStates((s) => ({ ...s, [p.id]: "error" }));
      setMessages((m) => ({
        ...m,
        [p.id]: err?.message ?? "Could not save. Try again.",
      }));
    }
  };

  return (
    <div>
      <div className="mb-6">
        <div className="inline-flex items-center gap-2 rounded-full border border-gold-primary/40 bg-gold-primary/10 px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-gold-primary">
          <span className="h-1.5 w-1.5 rounded-full bg-gold-primary" />
          Catalogue
        </div>
        <h1 className="mt-3 font-serif text-2xl font-bold text-text-primary md:text-3xl">
          Image Import
        </h1>
        <p className="mt-1 max-w-2xl text-sm text-text-muted">
          Upload a product photo, pick the best match, choose where it belongs in
          your store, and publish it.
        </p>
      </div>

      <div className="rounded-lg border border-border-subtle bg-white p-4 shadow-card-dark md:p-5">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex h-24 w-24 flex-shrink-0 items-center justify-center overflow-hidden rounded-lg border-2 border-dashed border-border-subtle bg-bg-input">
            {preview ? (
              <img src={preview} alt="" className="h-full w-full object-cover" />
            ) : (
              <span className="text-3xl opacity-40">🖼️</span>
            )}
          </div>

          <div className="flex-1">
            <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg bg-gold-primary px-4 py-2.5 text-sm font-semibold text-white shadow-orange-glow transition hover:bg-gold-luxury">
              {searching ? "Searching…" : "Choose a photo"}
              <input
                type="file"
                accept="image/*"
                className="sr-only"
                onChange={handleFile}
                disabled={searching}
              />
            </label>

            {(preview || results.length > 0 || error) && (
              <button
                type="button"
                onClick={resetAll}
                className="ml-2 rounded-lg border border-border-subtle px-4 py-2.5 text-sm font-semibold text-text-secondary transition hover:border-red-primary hover:text-red-primary"
              >
                Reset
              </button>
            )}

            <p className="mt-2 text-[11px] text-text-muted">
              Searching uses the same 1688 image engine as the storefront.
            </p>
          </div>
        </div>

        {searching && (
          <div className="mt-4 flex items-center gap-2">
            <span className="h-4 w-4 animate-spin rounded-full border-2 border-gold-primary border-t-transparent" />
            <span className="text-xs text-text-muted">
              Finding similar products on 1688…
            </span>
          </div>
        )}

        {error && (
          <p className="mt-4 rounded-lg border border-red-primary/30 bg-red-primary/5 px-3 py-2 text-xs text-red-primary">
            {error}
          </p>
        )}
      </div>

      {results.length > 0 && (
        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
          {results.map((p) => {
            const choice = choices[p.id] ?? { categoryId: "", subcategoryId: "" };
            const state = states[p.id] ?? "idle";
            const subcats =
              categories.find((c) => c.id === choice.categoryId)?.subcategories ?? [];
            const variantCount = p.variants?.length ?? 0;
            const colorCount = p.colors?.length ?? 0;
            const sizeCount = p.sizes?.length ?? 0;

            return (
              <div
                key={p.id}
                className="flex flex-col overflow-hidden rounded-lg border border-border-subtle bg-white shadow-card-dark"
              >
                <div className="aspect-square w-full overflow-hidden bg-bg-input">
                  {p.image ? (
                    <img
                      src={p.image}
                      alt=""
                      referrerPolicy="no-referrer"
                      className="h-full w-full object-contain p-2"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center text-4xl">
                      📦
                    </div>
                  )}
                </div>

                <div className="flex flex-1 flex-col gap-2 p-3">
                  <p className="line-clamp-2 text-xs font-semibold text-text-primary">
                    {p.title}
                  </p>

                  <div className="flex items-baseline gap-2">
                    <span className="text-base font-bold text-red-primary">
                      {formatBDT(p.price)}
                    </span>
                    {p.priceMax && p.priceMax > p.price && (
                      <span className="text-[11px] text-text-muted">
                        – {formatBDT(p.priceMax)}
                      </span>
                    )}
                  </div>

                  {/* ✅ Counts only — no swatches */}
                  <p className="text-[11px] text-text-secondary">
                    {variantCount} variant{variantCount === 1 ? "" : "s"} ·{" "}
                    {colorCount} color{colorCount === 1 ? "" : "s"} ·{" "}
                    {sizeCount} size{sizeCount === 1 ? "" : "s"}
                  </p>

                  <div className="mt-auto space-y-2 pt-1">
                    <select
                      value={choice.categoryId}
                      onChange={(e) =>
                        setChoice(p.id, {
                          categoryId: e.target.value,
                          subcategoryId: "",
                        })
                      }
                      className="w-full rounded border border-border-subtle bg-bg-input px-2.5 py-2 text-xs text-text-primary focus:border-gold-primary focus:outline-none"
                    >
                      <option value="">Select category…</option>
                      {categories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.icon} {c.name}
                        </option>
                      ))}
                    </select>

                    <select
                      value={choice.subcategoryId}
                      onChange={(e) =>
                        setChoice(p.id, { subcategoryId: e.target.value })
                      }
                      disabled={!choice.categoryId}
                      className="w-full rounded border border-border-subtle bg-bg-input px-2.5 py-2 text-xs text-text-primary focus:border-gold-primary focus:outline-none disabled:opacity-50"
                    >
                      <option value="">
                        {choice.categoryId ? "Select subcategory…" : "Pick a category first"}
                      </option>
                      {subcats.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name}
                        </option>
                      ))}
                    </select>

                    <button
                      type="button"
                      onClick={() => publish(p)}
                      disabled={
                        state === "saving" ||
                        state === "done" ||
                        !choice.categoryId ||
                        !choice.subcategoryId
                      }
                      className="w-full rounded-lg bg-gold-primary py-2 text-xs font-semibold text-white transition hover:bg-gold-luxury disabled:opacity-40"
                    >
                      {state === "saving"
                        ? "Saving…"
                        : state === "done"
                        ? "✓ Added to store"
                        : "Add to store"}
                    </button>

                    {messages[p.id] && (
                      <p
                        className={`text-[11px] ${
                          state === "error" ? "text-red-primary" : "text-success"
                        }`}
                      >
                        {messages[p.id]}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
