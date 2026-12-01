import type { OrderLineItem } from "@/lib/shopify-transform";

// Display helpers shared by the Orders list and the order page. Pure.

type Tone = "success" | "warning" | "destructive" | "info" | "muted";

export const ORDER_STATUS_TONE: Record<string, Tone> = {
  fulfilled: "success",
  processing: "info",
  pending: "warning",
  refunded: "destructive",
  cancelled: "muted",
};

/** How the order's clinic was decided (see lib/order-link.ts). */
export function linkLabel(o: {
  clinicId: string | null;
  clinicLink: string | null;
  clinicCode: string | null;
}): { tone: Tone; text: string } {
  if (!o.clinicId) {
    return { tone: "warning", text: o.clinicCode ? "Code not matched" : "Not linked" };
  }
  if (o.clinicLink === "manual") return { tone: "info", text: "Manual" };
  if (o.clinicLink === "payload") return { tone: "success", text: "From order" };
  return { tone: "muted", text: "Not checked" };
}

const text = (v: unknown) =>
  (typeof v === "string" && v.trim()) || typeof v === "number" ? String(v) : null;
const amount = (v: unknown) => {
  const n = typeof v === "number" || typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : 0;
};

/** Stored line items, tolerating older rows that saved fewer fields. */
export function parseLineItems(value: unknown): OrderLineItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((i): i is Record<string, unknown> => Boolean(i) && typeof i === "object")
    .map((i) => ({
      productId: text(i.productId ?? i.product_id),
      variantId: text(i.variantId ?? i.variant_id),
      title: text(i.title) ?? text(i.name) ?? "Unnamed product",
      variantTitle: text(i.variantTitle ?? i.variant_title),
      sku: text(i.sku) ?? "",
      quantity: amount(i.quantity ?? 1),
      currentQuantity: typeof i.currentQuantity === "number" ? i.currentQuantity : null,
      price: text(i.price) ?? "0.00",
      discount: amount(i.discount),
    }));
}

/** What was charged for a line: price × quantity, less its share of any discounts. */
export function lineTotal(i: OrderLineItem): number {
  return Math.round((amount(i.price) * i.quantity - i.discount) * 100) / 100;
}

export function unitCount(items: OrderLineItem[]): number {
  return items.reduce((sum, i) => sum + i.quantity, 0);
}

/** "partially_refunded" → "Partially refunded". */
export function humanise(value: string | null | undefined, fallback = "—"): string {
  if (!value) return fallback;
  const s = value.replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Amount with pence, in the order's own currency. */
export function money(value: number | null | undefined, currency?: string | null): string {
  if (value === null || value === undefined) return "—";
  try {
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency: currency || "GBP",
    }).format(value);
  } catch {
    return `${value.toFixed(2)} ${currency}`; // not a valid currency code
  }
}
