// What a self-billed invoice says: which of the client's two templates a clinic
// gets, the product lines, and the clinic details frozen on the invoice when it
// is created. Pure, no app imports, so tests and scripts can use it too.
//
// The clinic is the supplier and Clarity Pharma the customer: Clarity raises
// the invoice on the clinic's behalf for the commission it owes.

import type { BankDetailsFields } from "./bank-details";
import type { OrderLineItem } from "./shopify-transform";
import { UK_TIME_ZONE } from "./uk-time";
import { checkVatNumber } from "./vat";

/** The customer on every invoice, exactly as on the client's templates. */
export const INVOICE_CUSTOMER = {
  name: "Clarity pharma",
  addressLines: ["Unit 3", "Mead way", "Great Hallingbury", "Bishop’s Stortford", "CM22 7FD", "UK"],
  vatNumber: "GB792451706",
} as const;

export interface InvoiceLine {
  description: string;
  qty: number;
  unitPrice: number;
  net: number;
  /** Percentage, e.g. 20; 0 on a non-VAT invoice. */
  vatRate: number;
  vat: number;
  gross: number;
}

export interface InvoiceSupplier {
  name: string;
  addressLines: string[];
  email: string | null;
  phone: string | null;
  /** Only on a VAT invoice. */
  vatNumber: string | null;
  companyNumber: string | null;
}

export interface InvoicePayTo {
  accountHolderName: string;
  accountNumber: string;
  sortCode: string;
  bankName: string;
  iban: string;
  bic: string;
}

/** Everything the PDF and the email need. */
export interface InvoiceDocument {
  number: string;
  date: Date;
  /** "November 2026"; null when the invoice has no period. */
  period: string | null;
  vatInvoice: boolean;
  supplier: InvoiceSupplier;
  payTo: InvoicePayTo | null;
  lines: InvoiceLine[];
  net: number;
  vat: number;
  total: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// ─── VAT ──────────────────────────────────────────────────────────

export type InvoiceVat =
  | { kind: "vat"; number: string }
  | { kind: "none" }
  | { kind: "blocked"; reason: string };

/**
 * Which template a clinic gets. VAT registered with a valid number → VAT
 * invoice; not registered (or no VAT details at all) → non-VAT invoice.
 * Registered without a valid number can't be invoiced either way until
 * Shopify has a valid number.
 */
export function invoiceVat(clinic: { vatRegistered?: boolean | null; vatNumber?: string | null }): InvoiceVat {
  if (clinic.vatRegistered !== true) return { kind: "none" };
  const check = checkVatNumber(clinic.vatNumber);
  return check.ok
    ? { kind: "vat", number: check.number }
    : { kind: "blocked", reason: "VAT registered, but the VAT number in Shopify is missing or invalid" };
}

// ─── Product lines ────────────────────────────────────────────────

/** Key for commission that can't be tied to a product (orders without line items). */
const UNSPLIT = "";

/** Each product's value on one order, after refunds and discounts. */
function productValues(lineItems: unknown): Map<string, number> {
  const values = new Map<string, number>();
  if (!Array.isArray(lineItems)) return values;
  for (const li of lineItems as Partial<OrderLineItem>[]) {
    const title = typeof li?.title === "string" ? li.title.trim() : "";
    const ordered = Number(li?.quantity) || 0;
    const kept = li?.currentQuantity ?? ordered;
    const price = Number(li?.price) || 0;
    // The discount covers every unit ordered; refunded units take their share with them.
    const discount = ordered > 0 ? (Number(li?.discount) || 0) * (kept / ordered) : 0;
    const value = kept * price - discount;
    if (!title || !(value > 0)) continue;
    values.set(title, (values.get(title) ?? 0) + value);
  }
  return values;
}

/**
 * Adds one order's commission to `byProduct`, shared across its products by
 * value. Shipping and VAT are in the order's commission base, so they are
 * shared the same way. Orders without usable line items go to one unsplit line.
 */
export function addOrderCommission(byProduct: Map<string, number>, lineItems: unknown, commission: number): void {
  if (!(commission > 0)) return;
  const values = productValues(lineItems);
  const total = [...values.values()].reduce((s, v) => s + v, 0);
  if (total <= 0) {
    byProduct.set(UNSPLIT, (byProduct.get(UNSPLIT) ?? 0) + commission);
    return;
  }
  for (const [title, value] of values) {
    byProduct.set(title, (byProduct.get(title) ?? 0) + (commission * value) / total);
  }
}

/**
 * The invoice lines for an approved commission total: one line per product,
 * Qty 1, in proportion to what each product earned. Pennies are shared by the
 * largest-remainder method, so the lines always add up exactly to `commission`.
 * `vatRate` is a fraction (0.2) for a VAT invoice, null otherwise.
 */
export function invoiceLines(commission: number, byProduct: Map<string, number>, vatRate: number | null): InvoiceLine[] {
  const pence = Math.round(commission * 100);
  if (pence <= 0) return [];
  const earned = [...byProduct].filter(([, v]) => v > 0);
  const weight = earned.reduce((s, [, v]) => s + v, 0);
  const shares: [string, number][] = weight > 0 ? earned : [[UNSPLIT, 1]];
  const total = weight > 0 ? weight : 1;

  const split = shares.map(([title, v]) => {
    const exact = (pence * v) / total;
    return { title, pence: Math.floor(exact), rest: exact - Math.floor(exact) };
  });
  let left = pence - split.reduce((s, l) => s + l.pence, 0);
  for (const l of [...split].sort((a, b) => b.rest - a.rest || a.title.localeCompare(b.title))) {
    if (left <= 0) break;
    l.pence++;
    left--;
  }

  return split
    .filter((l) => l.pence > 0)
    .sort((a, b) => b.pence - a.pence || a.title.localeCompare(b.title))
    .map((l) => {
      const net = l.pence / 100;
      const vat = vatRate ? round2(net * vatRate) : 0;
      return {
        description: l.title ? `${l.title} Commission` : "Commission",
        qty: 1,
        unitPrice: net,
        net,
        vatRate: vatRate ? round2(vatRate * 100) : 0,
        vat,
        gross: round2(net + vat),
      };
    });
}

export function invoiceTotals(lines: InvoiceLine[]): { net: number; vat: number; total: number } {
  const net = round2(lines.reduce((s, l) => s + l.net, 0));
  const vat = round2(lines.reduce((s, l) => s + l.vat, 0));
  return { net, vat, total: round2(net + vat) };
}

// ─── Clinic details frozen on the invoice ─────────────────────────

/** The clinic fields an invoice needs (a Prisma `select`). */
export const INVOICE_CLINIC_SELECT = {
  id: true,
  name: true,
  code: true,
  clinicCode: true,
  businessName: true,
  companyNumber: true,
  address: true,
  email: true,
  phone: true,
  vatRegistered: true,
  vatNumber: true,
  bankDetails: true,
} as const;

interface ClinicDetails {
  name: string;
  businessName?: string | null;
  address?: string | null;
  email?: string | null;
  phone?: string | null;
  vatNumber?: string | null;
  companyNumber?: string | null;
  bankDetails?: BankDetailsFields | null;
}

/** "12 High St, Leeds, LS1 1AA" → one line per part, as on the template. */
export function addressLines(address: string | null | undefined): string[] {
  return (address ?? "")
    .split(/[,\n\r]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The clinic as the supplier; `vatNumber` only for a VAT invoice. */
export function supplierOf(clinic: ClinicDetails, vatNumber: string | null): InvoiceSupplier {
  return {
    name: clinic.businessName?.trim() || clinic.name,
    addressLines: addressLines(clinic.address),
    email: clinic.email?.trim() || null,
    phone: clinic.phone?.trim() || null,
    vatNumber,
    companyNumber: clinic.companyNumber?.trim() || null,
  };
}

export function payToOf(bank: BankDetailsFields | null | undefined): InvoicePayTo | null {
  if (!bank) return null;
  const payTo: InvoicePayTo = {
    accountHolderName: bank.accountHolderName ?? "",
    accountNumber: bank.accountNumber ?? "",
    sortCode: bank.sortCode ?? "",
    bankName: bank.bankName ?? "",
    iban: bank.iban ?? "",
    bic: bank.bic ?? "",
  };
  return Object.values(payTo).some(Boolean) ? payTo : null;
}

/** "November 2026" for the UK month that starts at `periodStart`. */
export function periodLabel(periodStart: Date | null | undefined): string | null {
  if (!periodStart) return null;
  return new Intl.DateTimeFormat("en-GB", { timeZone: UK_TIME_ZONE, month: "long", year: "numeric" }).format(periodStart);
}

interface StoredInvoice {
  number: string;
  createdAt: Date;
  periodStart: Date | null;
  commission: number;
  vat: number;
  total: number;
  vatInvoice?: boolean | null;
  lines?: unknown;
  supplier?: unknown;
  payTo?: unknown;
  clinic?: ClinicDetails | null;
}

/**
 * The document for a stored invoice, from what was frozen on it. Invoices made
 * before details were frozen fall back to one commission line and the
 * clinic's current details.
 */
export function toInvoiceDocument(invoice: StoredInvoice): InvoiceDocument {
  const vatInvoice = invoice.vatInvoice ?? invoice.vat > 0;
  const lines: InvoiceLine[] = Array.isArray(invoice.lines)
    ? (invoice.lines as InvoiceLine[])
    : [
        {
          description: "Commission",
          qty: 1,
          unitPrice: invoice.commission,
          net: invoice.commission,
          vatRate: vatInvoice ? 20 : 0,
          vat: invoice.vat,
          gross: invoice.total,
        },
      ];
  const clinic = invoice.clinic ?? { name: "—" };
  const frozen = invoice.vatInvoice !== null && invoice.vatInvoice !== undefined;
  const supplier =
    (invoice.supplier as InvoiceSupplier | null | undefined) ??
    supplierOf(clinic, vatInvoice ? (clinic.vatNumber ?? null) : null);
  // A frozen invoice without bank details had none when it was made.
  const payTo = frozen ? ((invoice.payTo as InvoicePayTo | null | undefined) ?? null) : payToOf(clinic.bankDetails);

  return {
    number: invoice.number,
    date: invoice.createdAt,
    period: periodLabel(invoice.periodStart),
    vatInvoice,
    supplier,
    payTo,
    lines,
    net: invoice.commission,
    vat: invoice.vat,
    total: invoice.total,
  };
}
