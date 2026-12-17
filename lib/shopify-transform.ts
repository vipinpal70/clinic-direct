// Pure transformers that reduce raw Shopify API payloads (customers + orders)
// down to the lean fields this admin panel actually stores. No DB access here —
// these are reused by the clinic-data / clinic-order-data webhooks and are safe
// to unit-test or run offline against the LIST CUSTOMERS / LIST ORDERS dumps.

import { EMPTY_BANK_DETAILS, readBankLine, type BankDetailsFields } from "./bank-details";

// ─── Shopify payload shapes (only the fields we read) ─────────────

export interface ShopifyAddress {
  address1?: string | null;
  address2?: string | null;
  city?: string | null;
  province?: string | null;
  zip?: string | null;
  country?: string | null;
}

export interface ShopifyCustomer {
  id: number | string;
  first_name?: string | null;
  last_name?: string | null;
  email?: string | null;
  phone?: string | null;
  state?: string | null;
  tags?: string | null;
  note?: string | null;
  created_at?: string | null;
  default_address?: ShopifyAddress | null;
  addresses?: ShopifyAddress[] | null;
}

export interface ShopifyNoteAttribute {
  name: string;
  value: string;
}

export interface ShopifyLineItem {
  title?: string | null;
  name?: string | null;
  sku?: string | null;
  quantity?: number | null;
  current_quantity?: number | null;
  price?: string | null;
  product_id?: number | string | null;
  variant_id?: number | string | null;
  variant_title?: string | null;
  total_discount?: string | null;
  discount_allocations?: { amount?: string | null }[] | null;
}

export interface ShopifyOrder {
  id: number | string;
  name?: string | null;
  email?: string | null;
  contact_email?: string | null;
  tags?: string | null;
  note_attributes?: ShopifyNoteAttribute[] | null;
  total_price?: string | null;
  current_total_price?: string | null;
  subtotal_price?: string | null;
  total_discounts?: string | null;
  total_tax?: string | null;
  taxes_included?: boolean | null;
  total_shipping_price_set?: { shop_money?: { amount?: string | null } | null } | null;
  currency?: string | null;
  source_name?: string | null;
  updated_at?: string | null;
  processed_at?: string | null;
  financial_status?: string | null;
  fulfillment_status?: string | null;
  cancelled_at?: string | null;
  created_at?: string | null;
  customer?: ShopifyCustomer | null;
  line_items?: ShopifyLineItem[] | null;
}

// ─── Reduced records we persist ───────────────────────────────────

export type ClinicTag = "clinic" | "client";
export type OrderStatus =
  | "pending"
  | "processing"
  | "fulfilled"
  | "refunded"
  | "cancelled";

/**
 * What the clinic/client decision was based on:
 *   "tags" — the payload carried Shopify tags
 *   "note" — the note carried a clinic code
 *   "none" — neither was present, so `client` is only a default and must not
 *            downgrade a row already stored as a clinic
 */
export type TagSource = "tags" | "note" | "none";

export interface CustomerRecord {
  tag: ClinicTag;
  tagSource: TagSource;
  name: string;
  /** Permanent unique id, CUST-<shopifyId>. */
  code: string;
  /** Business code from the note; null when the note has none. */
  clinicCode: string | null;
  email: string;
  phone: string | null;
  joined: Date;
  address: string | null;
  businessName: string | null;
  companyNumber: string | null;
  /** Raw VAT lines from the note; checked in lib/clinic-profile.ts. */
  vatRegisteredRaw: string | null;
  vatNumberRaw: string | null;
  schemeRulesVersion: string | null;
  schemeRulesAcceptedAt: Date | null;
  schemeRulesAcceptedBy: string | null;
  acceptedLegacyTerms: boolean;
  shopifyCustomerId: string;
  /** Bank details from the note. Must never be returned or logged. */
  noteBankDetails: BankDetailsFields;
}

/**
 * What an order says about its clinic code.
 *   known false        the payload left out the fields that carry a code
 *   known true + null  checked: no usable code
 */
export interface ClinicCodeRead {
  known: boolean;
  code: string | null;
}

export interface OrderLineItem {
  productId: string | null;
  variantId: string | null;
  title: string;
  variantTitle: string | null;
  sku: string;
  quantity: number;
  /** Units left after refunds and edits; null when unknown. */
  currentQuantity: number | null;
  /** Price of one unit, before discounts. */
  price: string;
  /** This line's share of every discount on the order. */
  discount: number;
}

/**
 * Everything about an order that can change after it is placed. A field that is
 * undefined wasn't in the payload, so the saved value is kept.
 */
export interface OrderDetails {
  status: OrderStatus;
  total: number;
  items: number | undefined;
  lineItems: OrderLineItem[] | undefined;
  currency: string | null;
  subtotal: number | null;
  discountTotal: number | null;
  taxTotal: number | null;
  taxesIncluded: boolean | null;
  shippingTotal: number | null;
  currentTotal: number | null;
  financialStatus: string | null;
  fulfillmentStatus: string | null;
  source: string | null;
  cancelledAt: Date | null;
  shopifyUpdatedAt: Date | undefined;
  /** Shopify processed_at: the order time for commission (D6). */
  processedAt: Date | undefined;
}

export interface OrderRecord {
  shopifyId: string;
  number: string;
  clinicCode: ClinicCodeRead;
  /** null when the payload has no total (e.g. orders/delete sends only an id). */
  details: OrderDetails | null;
  shopifyCreatedAt: Date;
}

// ─── Customer helpers ─────────────────────────────────────────────

export interface ParsedNote {
  clinicCode: string | null;
  address: string | null;
  businessName: string | null;
  /** "Company registration number: 01234567" (optional). */
  companyNumber: string | null;
  vatNumber: string | null;
  /** "VAT registered: Yes / No" (raw). */
  vatRegistered: string | null;
  /** "Scheme Rules accepted: <version>" or "yes ..., version <v>, <time>, IP ...";
   * "... accepted at: <ISO time>", "... accepted by: <name>". */
  schemeRulesVersion: string | null;
  schemeRulesAcceptedAt: Date | null;
  schemeRulesAcceptedBy: string | null;
  /** Older notes: "accepted terms of service: true" (counts as version 1, D10). */
  acceptedTerms: boolean;
  bankDetails: BankDetailsFields;
}

/** Trimmed value, or null for blanks and placeholders such as "-" or "N/A". */
export function cleanNoteValue(value?: string | null): string | null {
  const v = (value ?? "").trim();
  return /^([-–—_.\s]*|n\/?a|none|nil|null)$/i.test(v) ? null : v;
}

const NOTE_TIME =
  /(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?/i;

/** An ISO-like time from a note ("2026-12-08T09:04:15 UTC", "...Z", "...+01:00").
 * A time without a zone is read as UTC. */
export function parseNoteTime(value: string): Date | null {
  const m = NOTE_TIME.exec(value);
  if (!m) return null;
  const zone = !m[3] || /^(z|utc|gmt)$/i.test(m[3]) ? "Z" : m[3];
  const at = new Date(`${m[1]}T${m[2]}${zone}`);
  return isNaN(at.getTime()) ? null : at;
}

const SIMPLE_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/**
 * Value of a "Scheme Rules accepted:" line. Two forms:
 * - "1.1" (the version alone; time on a separate "accepted at" line);
 * - "yes (checkbox ticked), version 1.1, 2026-12-08T09:04:15 UTC, IP 1.2.3.4".
 * "no ..." means not accepted. The IP address is not kept.
 */
export function parseSchemeRulesAccepted(value: string): { version: string | null; at: Date | null } {
  if (/^(no|false)\b/i.test(value)) return { version: null, at: null };
  const named = /\bversion\s*:?\s*([A-Za-z0-9][A-Za-z0-9._-]*)/i.exec(value);
  const version = named
    ? named[1].replace(/[._-]+$/, "").slice(0, 40)
    : SIMPLE_VERSION.test(value) && !/^(yes|true|y)$/i.test(value)
      ? value
      : null;
  return { version, at: parseNoteTime(value) };
}

/**
 * Tolerant "key: value" line parser for the free-text Shopify customer note.
 * Handles both `\r\n` and `\n` line breaks and case-insensitive keys, and the
 * several aliases used for the business name across clinic/client notes.
 */
export function parseCustomerNote(note?: string | null): ParsedNote {
  const result: ParsedNote = {
    clinicCode: null,
    address: null,
    businessName: null,
    companyNumber: null,
    vatNumber: null,
    vatRegistered: null,
    schemeRulesVersion: null,
    schemeRulesAcceptedAt: null,
    schemeRulesAcceptedBy: null,
    acceptedTerms: false,
    bankDetails: { ...EMPTY_BANK_DETAILS },
  };
  if (!note) return result;

  for (const rawLine of note.split(/\r\n|\r|\n/)) {
    const idx = rawLine.indexOf(":");
    if (idx === -1) continue;
    const key = rawLine.slice(0, idx).trim().toLowerCase().replace(/\s+/g, " ");
    const value = cleanNoteValue(rawLine.slice(idx + 1));
    if (!value || readBankLine(result.bankDetails, key, value)) continue;

    switch (key) {
      case "clinic code":
        result.clinicCode = value;
        break;
      case "clinic address":
      case "address":
        result.address = value;
        break;
      case "legal business name":
      case "registered business name":
      case "business name":
        result.businessName = value;
        break;
      case "company registration number":
      case "company reg number":
      case "company reg no":
      case "company number":
      case "companies house number":
        result.companyNumber = value.slice(0, 20);
        break;
      case "vat number":
        result.vatNumber = value;
        break;
      case "vat registered":
      case "vat registration status":
        result.vatRegistered = value;
        break;
      case "scheme rules accepted":
      case "scheme rules version": {
        const accepted = parseSchemeRulesAccepted(value);
        result.schemeRulesVersion = accepted.version;
        // A separate "accepted at" line wins over a time inside this line.
        result.schemeRulesAcceptedAt ??= accepted.at;
        break;
      }
      case "scheme rules accepted at": {
        const loose = new Date(value);
        result.schemeRulesAcceptedAt = parseNoteTime(value) ?? (isNaN(loose.getTime()) ? null : loose);
        break;
      }
      case "scheme rules accepted by":
        result.schemeRulesAcceptedBy = value;
        break;
      case "accepted terms of service":
        result.acceptedTerms = value.toLowerCase() === "true";
        break;
    }
  }
  return result;
}

/** Comma-separated Shopify tags → normalised lower-case list. */
export function parseTags(tags?: string | null): string[] {
  if (!tags) return [];
  return tags
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

/** True when the Shopify tags contain `clinic`. */
export function isClinic(tags?: string | null): boolean {
  return parseTags(tags).includes("clinic");
}

/** Permanent unique id for a Shopify customer. Same for clinics and clients, so
 * it never changes if a customer is reclassified. */
export function customerCode(shopifyId: string): string {
  return `CUST-${shopifyId}`;
}

/** Ids we mint ourselves (CLINIC-<id> is the older form) — never a business code. */
const RESERVED_CODE = /^(CLINIC|CUST)-\d+$/i;

const PLACEHOLDER_CODES = new Set(["NA", "NONE", "NULL", "NIL", "TBC", "TBA", "UNKNOWN"]);

/**
 * Normalises the free-text note code to the form orders carry (trimmed,
 * upper-cased). Returns null for blanks, placeholders ("N/A", "none"), our own
 * CLINIC-/CUST-<id> ids, and free text that isn't a single code.
 */
export function normaliseClinicCode(value?: string | null): string | null {
  const code = (value ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{0,63}$/.test(code)) return null;
  if (PLACEHOLDER_CODES.has(code) || RESERVED_CODE.test(code)) return null;
  return code;
}

/**
 * A customer is a clinic when its tags contain `clinic` OR its note carries a
 * clinic code. The note matters because customer webhook payloads can omit
 * `tags` entirely.
 */
export function classifyCustomer(
  customer: ShopifyCustomer,
  noteCode: string | null,
): { tag: ClinicTag; tagSource: TagSource } {
  if (isClinic(customer.tags)) return { tag: "clinic", tagSource: "tags" };
  if (noteCode) return { tag: "clinic", tagSource: "note" };
  const hasTags = customer.tags !== undefined && customer.tags !== null;
  return { tag: "client", tagSource: hasTags ? "tags" : "none" };
}

function formatAddress(addr?: ShopifyAddress | null): string | null {
  if (!addr) return null;
  const parts = [
    addr.address1,
    addr.address2,
    addr.city,
    addr.province,
    addr.zip,
    addr.country,
  ]
    .map((p) => (p ?? "").trim())
    .filter(Boolean);
  return parts.length ? parts.join(", ") : null;
}

/**
 * The code older versions derived from an email's local part — only used to
 * recognise rows stored that way: everything before the first
 * `@`, with every run of non-alphanumeric characters (`.`, `+`, etc.) collapsed
 * to `-`, surrounding dashes trimmed, and upper-cased to match our codes.
 * e.g. `vuilive.digital@gmail.com` → `VUILIVE-DIGITAL`. Returns null when the
 * email has no usable local part.
 */
export function codeFromEmail(email?: string | null): string | null {
  if (!email) return null;
  const local = email.split("@")[0] ?? "";
  const code = local
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toUpperCase();
  return code || null;
}

/** Reduce a raw Shopify customer to the lean record we store, tagged clinic/client. */
export function transformCustomer(customer: ShopifyCustomer): CustomerRecord {
  const parsed = parseCustomerNote(customer.note);
  const clinicCode = normaliseClinicCode(parsed.clinicCode);
  const { tag, tagSource } = classifyCustomer(customer, clinicCode);

  const fullName = [customer.first_name, customer.last_name]
    .map((p) => (p ?? "").trim())
    .filter(Boolean)
    .join(" ");
  const name = fullName || parsed.businessName || "Unknown";

  const address = parsed.address ?? formatAddress(customer.default_address);
  const joined = customer.created_at ? new Date(customer.created_at) : new Date();

  return {
    tag,
    tagSource,
    name,
    code: customerCode(String(customer.id)),
    clinicCode,
    email: customer.email ?? "",
    phone: customer.phone ?? null,
    joined,
    address,
    businessName: parsed.businessName,
    companyNumber: parsed.companyNumber,
    vatRegisteredRaw: parsed.vatRegistered,
    vatNumberRaw: parsed.vatNumber,
    schemeRulesVersion: parsed.schemeRulesVersion,
    schemeRulesAcceptedAt: parsed.schemeRulesAcceptedAt,
    schemeRulesAcceptedBy: parsed.schemeRulesAcceptedBy,
    acceptedLegacyTerms: parsed.acceptedTerms,
    shopifyCustomerId: String(customer.id),
    noteBankDetails: parsed.bankDetails,
  };
}

// ─── Order helpers ────────────────────────────────────────────────

/**
 * True for any spelling of the clinic-code attribute seen in Shopify orders:
 * "Clinic code", "clinic_code", "Clinic Code:", "clinicCode"…
 */
export function isClinicCodeAttribute(name: unknown): boolean {
  return typeof name === "string" && name.toLowerCase().replace(/[^a-z0-9]/g, "") === "cliniccode";
}

/**
 * Reads the clinic code an order carries: the clinic-code note attribute first,
 * then a `clinic_id_<value>` tag, whose value is a clinic code or the clinic's
 * Shopify customer id. Only the order's own data is used. Two
 * different codes in the same place are ambiguous, so neither is used and an
 * admin can link the order by hand. Accepts unknown input because it also reads
 * stored payloads.
 */
export function readClinicCode(order: unknown): ClinicCodeRead {
  if (!order || typeof order !== "object") return { known: false, code: null };
  const { note_attributes: attributes, tags } = order as Record<string, unknown>;

  const usable = (values: unknown[]) => [
    ...new Set(
      values
        .map((v) =>
          typeof v === "string" || typeof v === "number" ? normaliseClinicCode(String(v)) : null,
        )
        .filter((code): code is string => code !== null),
    ),
  ];
  const decide = (codes: string[]): ClinicCodeRead => ({
    known: true,
    code: codes.length === 1 ? codes[0] : null,
  });

  const fromAttributes = usable(
    (Array.isArray(attributes) ? attributes : [])
      .filter((a) => isClinicCodeAttribute(a?.name))
      .map((a) => a.value),
  );
  if (fromAttributes.length > 0) return decide(fromAttributes);

  const fromTags = usable(
    (typeof tags === "string" ? parseTags(tags) : [])
      .filter((tag) => tag.startsWith("clinic_id_"))
      .map((tag) => tag.slice("clinic_id_".length)),
  );
  if (fromTags.length > 0) return decide(fromTags);

  return { known: Array.isArray(attributes), code: null };
}

export function deriveOrderStatus(order: ShopifyOrder): OrderStatus {
  if (order.cancelled_at) return "cancelled";
  if (order.financial_status === "refunded") return "refunded";
  if (order.fulfillment_status === "fulfilled") return "fulfilled";
  if (order.financial_status === "paid") return "processing";
  return "pending";
}

function toAmount(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (String(value).trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toDate(value: unknown): Date | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const d = new Date(value);
  return isNaN(d.getTime()) ? undefined : d;
}

function transformLineItem(li: ShopifyLineItem): OrderLineItem {
  // `total_discount` can be 0 when an order-level discount code was used;
  // `discount_allocations` covers every discount, so prefer it.
  const discount = Array.isArray(li.discount_allocations)
    ? li.discount_allocations.reduce((sum, a) => sum + (toAmount(a?.amount) ?? 0), 0)
    : (toAmount(li.total_discount) ?? 0);

  return {
    productId: li.product_id != null ? String(li.product_id) : null,
    variantId: li.variant_id != null ? String(li.variant_id) : null,
    title: li.title ?? li.name ?? "",
    variantTitle: li.variant_title ?? null,
    sku: li.sku ?? "",
    quantity: li.quantity ?? 1,
    currentQuantity: li.current_quantity ?? null,
    price: li.price ?? "0.00",
    discount: Math.round(discount * 100) / 100,
  };
}

/** The order's details, or null when the payload is too partial to use. */
export function orderDetails(order: ShopifyOrder): OrderDetails | null {
  const total = toAmount(order.total_price);
  if (total === null) return null;
  const lineItems = Array.isArray(order.line_items)
    ? order.line_items.map(transformLineItem)
    : undefined;

  return {
    status: deriveOrderStatus(order),
    total,
    items: lineItems?.reduce((sum, i) => sum + i.quantity, 0),
    lineItems,
    currency: order.currency ?? null,
    subtotal: toAmount(order.subtotal_price),
    discountTotal: toAmount(order.total_discounts),
    taxTotal: toAmount(order.total_tax),
    taxesIncluded: order.taxes_included ?? null,
    shippingTotal: toAmount(order.total_shipping_price_set?.shop_money?.amount),
    currentTotal: toAmount(order.current_total_price),
    financialStatus: order.financial_status ?? null,
    fulfillmentStatus: order.fulfillment_status ?? null,
    source: order.source_name ?? null,
    cancelledAt: toDate(order.cancelled_at) ?? null,
    shopifyUpdatedAt: toDate(order.updated_at),
    processedAt: toDate(order.processed_at),
  };
}

/** True when the payload is older than the details already saved. */
export function isStaleOrder(order: ShopifyOrder, savedUpdatedAt: Date | null | undefined): boolean {
  const updatedAt = toDate(order.updated_at);
  return Boolean(savedUpdatedAt && updatedAt && updatedAt < savedUpdatedAt);
}

/** Reduce a raw Shopify order to the lean record we store. */
export function transformOrder(order: ShopifyOrder): OrderRecord {
  return {
    shopifyId: String(order.id),
    number: order.name ?? String(order.id),
    clinicCode: readClinicCode(order),
    details: orderDetails(order),
    shopifyCreatedAt: toDate(order.created_at) ?? new Date(),
  };
}
