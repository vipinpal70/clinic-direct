import { isClinicCodeAttribute } from "./shopify-transform";

// Patient (shopper) data is not kept. Clinics are stored in full; orders keep
// only purchase details and their clinic code.
// Only imports pure modules, so one-off scripts can use it too.

const REDACTED = "[redacted]";

/** Replace every value with a same-type placeholder; keys and shape are kept. */
function blank(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) return value.map(blank);
  if (typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, blank(v)]));
  }
  if (typeof value === "string") return value === "" ? "" : REDACTED;
  if (typeof value === "number") return 0;
  return value; // booleans
}

/**
 * Order fields hidden wherever they appear: the shopper's details, links and
 * tokens that open their order page, and free-form data that can hold either.
 */
const ORDER_PERSONAL_KEYS = new Set([
  "customer",
  "billing_address",
  "shipping_address",
  "destination",
  "client_details",
  "payment_details",
  "receipt",
  "email",
  "contact_email",
  "phone",
  "browser_ip",
  "note",
  "landing_site",
  "referring_site",
  "order_status_url",
  "token",
  "cart_token",
  "checkout_token",
  "tracking_number",
  "tracking_numbers",
  "tracking_url",
  "tracking_urls",
  "properties",
]);

/** Customer fields kept for a patient: nothing that identifies the person. */
const CUSTOMER_SAFE_KEYS = new Set([
  "id",
  "admin_graphql_api_id",
  "created_at",
  "updated_at",
  "state",
  "currency",
  "tax_exempt",
  "verified_email",
]);

/** Note attributes can hold anything (e.g. "Customer Email"): keep only the clinic code. */
function redactNoteAttributes(value: unknown): unknown {
  if (!Array.isArray(value)) return blank(value);
  return value.map((a) =>
    a && typeof a === "object" && "name" in a
      ? isClinicCodeAttribute(a.name)
        ? a
        : { ...(blank(a) as object), name: a.name }
      : blank(a),
  );
}

function redactOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactOrder);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k,
      k === "note_attributes"
        ? redactNoteAttributes(v)
        : ORDER_PERSONAL_KEYS.has(k)
          ? blank(v)
          : redactOrder(v),
    ]),
  );
}

/** True when a customer note carries a "Clinic code: X" line with a value. */
function noteHasClinicCode(note: unknown): boolean {
  return typeof note === "string" && /^\s*clinic code\s*:\s*\S/im.test(note);
}

function redactCustomer(customer: unknown): unknown {
  if (!customer || typeof customer !== "object" || Array.isArray(customer)) return customer;
  const c = customer as Record<string, unknown>;
  if (noteHasClinicCode(c.note)) return customer; // a clinic — keep in full
  return Object.fromEntries(Object.entries(c).map(([k, v]) => [k, CUSTOMER_SAFE_KEYS.has(k) ? v : blank(v)]));
}

function eachRecord(payload: unknown, key: "orders" | "customers", fn: (r: unknown) => unknown): unknown {
  if (Array.isArray(payload)) return payload.map(fn);
  if (payload && typeof payload === "object") {
    const obj = payload as Record<string, unknown>;
    if (Array.isArray(obj[key])) return { ...obj, [key]: (obj[key] as unknown[]).map(fn) };
    return fn(payload);
  }
  return payload;
}

/**
 * Strip patient data from a webhook payload before it is stored in Audit.
 * Orders keep their purchase details (line items, totals, clinic_code note
 * attributes); customers without a clinic code keep only ids and timestamps.
 * Key names and value types are kept, so "Fields seen" still works.
 */
export function redactWebhookPayload(endpoint: string, topic: string | null | undefined, payload: unknown): unknown {
  const isOrder = endpoint === "clinic-order-data" || (endpoint === "shopify" && (topic ?? "orders/").startsWith("orders/"));
  const isCustomer = endpoint === "clinic-data" || (endpoint === "shopify" && (topic ?? "").startsWith("customers/"));
  if (isOrder) return eachRecord(payload, "orders", redactOrder);
  if (isCustomer) return eachRecord(payload, "customers", redactCustomer);
  return blank(payload); // unknown kind: keep only the shape
}
