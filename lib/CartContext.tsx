"use client";

import {
  createContext,
  useContext,
  useEffect,
  useState,
  ReactNode,
} from "react";

/** Small permanent copy of what the cart line needs to display itself. */
export type CartSnapshot = {
  title: string;
  subtitle?: string;
  price: number;
  priceMax?: number;
  image: string;
};

export type CartItem = {
  productId: string;
  colorId: string;
  colorLabel?: string;
  size?: string;
  quantity: number;
  isLive?: boolean;
  snapshot?: CartSnapshot;
  liveSnapshot?: {
    id: string;
    title: string;
    subtitle?: string;
    price: number;
    priceMax?: number;
    oldPrice: number;
    discount: number;
    image: string;
    rating: number;
    reviews: number;
    description: string;
    sourceUrl?: string;
    moq?: number;
    supplierName?: string;
    priceOriginalCny?: number;
    colors?: { id: string; label: string; hex: string; image?: string }[];
    sizes?: string[];
  };
};

type AddableProduct = {
  id: string;
  title: string;
  subtitle?: string;
  price: number;
  priceMax?: number;
  image: string;
  isLive?: boolean;
};

type CartContextType = {
  items: CartItem[];
  add: (
    productOrId: string | AddableProduct,
    colorId: string,
    size: string | undefined,
    quantity?: number,
    colorLabel?: string
  ) => void;
  addLive: (
    product: {
      id: string;
      title: string;
      subtitle?: string;
      price: number;
      priceMax?: number;
      oldPrice: number;
      discount: number;
      image: string;
      rating: number;
      reviews: number;
      description: string;
      sourceUrl?: string;
      moq?: number;
      supplierName?: string;
      priceOriginalCny?: number;
      colors?: { id: string; label: string; hex: string; image?: string }[];
      sizes?: string[];
    },
    colorId: string,
    size: string | undefined,
    quantity?: number,
    colorLabel?: string
  ) => void;
  remove: (productId: string, colorId: string, size: string | undefined) => void;
  updateQty: (
    productId: string,
    colorId: string,
    size: string | undefined,
    quantity: number
  ) => void;
  clear: () => void;
  totalCount: number;
};

const CartContext = createContext<CartContextType | null>(null);
const STORAGE_KEY = "cdb_cart";

function sameLine(
  x: CartItem,
  productId: string,
  colorId: string,
  size: string | undefined
): boolean {
  return (
    x.productId === productId &&
    x.colorId === colorId &&
    (x.size ?? "") === (size ?? "")
  );
}

/**
 * ✅ Repair carts saved by older builds, where the whole product object was
 * stored in the productId field (the `as any` bug on the product page).
 * The object still holds title/image/price, so the line is recoverable.
 */
function normalizeStoredItems(raw: unknown): CartItem[] {
  if (!Array.isArray(raw)) return [];

  const out: CartItem[] = [];

  for (const entry of raw as any[]) {
    if (!entry) continue;

    const pid = entry.productId;
    const quantity = Number(entry.quantity) || 1;

    if (pid && typeof pid === "object") {
      const id = String(pid.id ?? "");
      if (!id) continue;
      out.push({
        productId: id,
        colorId: String(entry.colorId ?? "default"),
        colorLabel: entry.colorLabel ?? pid.colorLabel,
        size: entry.size,
        quantity,
        isLive: entry.isLive,
        liveSnapshot: entry.liveSnapshot,
        snapshot: entry.snapshot ?? {
          title: String(pid.title ?? "Product"),
          subtitle: pid.subtitle || undefined,
          price: Number(pid.price ?? 0),
          priceMax: pid.priceMax || undefined,
          image: String(pid.image ?? ""),
        },
      });
      continue;
    }

    if (!pid) continue;
    out.push({ ...(entry as CartItem), productId: String(pid), quantity });
  }

  return out;
}

export function CartProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<CartItem[]>([]);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) setItems(normalizeStoredItems(JSON.parse(raw)));
    } catch {}
    setHydrated(true);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
    } catch {}
  }, [items, hydrated]);

  const add = (
    productOrId: string | AddableProduct,
    colorId: string,
    size: string | undefined,
    quantity = 1,
    colorLabel?: string
  ) => {
    const isObject = typeof productOrId !== "string";
    const productId = isObject
      ? String((productOrId as AddableProduct).id ?? "")
      : String(productOrId);

    if (!productId) return;

    const snapshot: CartSnapshot | undefined = isObject
      ? {
          title: String((productOrId as AddableProduct).title ?? "Product"),
          subtitle: (productOrId as AddableProduct).subtitle || undefined,
          price: Number((productOrId as AddableProduct).price ?? 0),
          priceMax: (productOrId as AddableProduct).priceMax || undefined,
          image: String((productOrId as AddableProduct).image ?? ""),
        }
      : undefined;

    setItems((prev) => {
      const existing = prev.find((x) => sameLine(x, productId, colorId, size));
      if (existing) {
        return prev.map((x) =>
          sameLine(x, productId, colorId, size)
            ? {
                ...x,
                quantity: x.quantity + quantity,
                snapshot: snapshot ?? x.snapshot,
              }
            : x
        );
      }
      return [
        ...prev,
        { productId, colorId, colorLabel, size, quantity, snapshot },
      ];
    });
  };

  const addLive = (
    product: {
      id: string;
      title: string;
      subtitle?: string;
      price: number;
      priceMax?: number;
      oldPrice: number;
      discount: number;
      image: string;
      rating: number;
      reviews: number;
      description: string;
      sourceUrl?: string;
      moq?: number;
      supplierName?: string;
      priceOriginalCny?: number;
      colors?: { id: string; label: string; hex: string; image?: string }[];
      sizes?: string[];
    },
    colorId: string,
    size: string | undefined,
    quantity = 1,
    colorLabel?: string
  ) => {
    setItems((prev) => {
      const existing = prev.find(
        (x) =>
          x.productId === product.id &&
          x.colorId === colorId &&
          (x.size ?? "") === (size ?? "") &&
          x.isLive === true
      );
      if (existing) {
        return prev.map((x) =>
          x.productId === product.id &&
          x.colorId === colorId &&
          (x.size ?? "") === (size ?? "") &&
          x.isLive === true
            ? { ...x, quantity: x.quantity + quantity }
            : x
        );
      }
      return [
        ...prev,
        {
          productId: product.id,
          colorId,
          colorLabel,
          size,
          quantity,
          isLive: true,
          liveSnapshot: {
            id: product.id,
            title: product.title,
            subtitle: product.subtitle,
            price: product.price,
            priceMax: product.priceMax,
            oldPrice: product.oldPrice,
            discount: product.discount,
            image: product.image,
            rating: product.rating,
            reviews: product.reviews,
            description: product.description,
            sourceUrl: product.sourceUrl,
            moq: product.moq,
            supplierName: product.supplierName,
            priceOriginalCny: product.priceOriginalCny,
            colors: product.colors,
            sizes: product.sizes,
          },
        },
      ];
    });
  };

  const remove = (
    productId: string,
    colorId: string,
    size: string | undefined
  ) => {
    setItems((prev) => prev.filter((x) => !sameLine(x, productId, colorId, size)));
  };

  const updateQty = (
    productId: string,
    colorId: string,
    size: string | undefined,
    quantity: number
  ) => {
    if (quantity < 1) return;
    setItems((prev) =>
      prev.map((x) =>
        sameLine(x, productId, colorId, size) ? { ...x, quantity } : x
      )
    );
  };

  const clear = () => setItems([]);
  const totalCount = items.reduce((sum, x) => sum + x.quantity, 0);

  return (
    <CartContext.Provider
      value={{ items, add, addLive, remove, updateQty, clear, totalCount }}
    >
      {children}
    </CartContext.Provider>
  );
}

export function useCart() {
  const ctx = useContext(CartContext);
  if (!ctx) throw new Error("useCart must be used inside CartProvider");
  return ctx;
}
