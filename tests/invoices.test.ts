import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { db, sentMail } from "./support/setup";
import { makeClinic, makeRate } from "./support/factories";
import {
  addOrderCommission,
  invoiceLines,
  invoiceTotals,
  invoiceVat,
  toInvoiceDocument,
  type InvoiceDocument,
} from "@/lib/invoice-document";
import { generateInvoicePdf } from "@/lib/invoice-pdf";
import { runCommission } from "@/lib/commission-run";

const session = vi.hoisted(() => ({ role: "finance" as string | null }));
vi.mock("@/lib/session", () => ({
  getSessionFromCookies: async () =>
    session.role
      ? { user: { id: "b".repeat(24), email: `${session.role}@clinic.test`, role: session.role, name: "Test" }, sessionExpiresAt: Date.now() + 60_000 }
      : null,
}));

import * as invoices from "@/app/api/invoices/route";
import * as sendInvoice from "@/app/api/invoices/[id]/send/route";

const T = (iso: string) => new Date(iso);
const USER = { email: "finance@clinic.test" };
const req = (url: string, method: string, body?: unknown) =>
  new NextRequest(`https://clinic.test${url}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

beforeEach(() => {
  session.role = "finance";
});

/** The text pdfkit drew, from an uncompressed PDF (hex strings inside TJ arrays). */
function pdfText(pdf: Buffer): string {
  const raw = pdf.toString("latin1");
  return [...raw.matchAll(/\[([^\]]*)\]\s*TJ/g)]
    .map((m) => [...m[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => Buffer.from(h[1], "hex").toString("latin1")).join(""))
    .join("\n");
}

describe("invoice lines", () => {
  it("shares commission across products by value and always adds up exactly", () => {
    const byProduct = new Map([["A", 1], ["B", 1], ["C", 1]]);
    const lines = invoiceLines(10, byProduct, null);
    expect(lines.map((l) => l.net)).toEqual([3.34, 3.33, 3.33]);
    expect(invoiceTotals(lines)).toEqual({ net: 10, vat: 0, total: 10 });
    expect(lines[0]).toMatchObject({ description: "A Commission", qty: 1, unitPrice: 3.34, vatRate: 0, vat: 0 });
  });

  it("works out VAT per line, as on the template (£5 → £6, £7 → £8.40)", () => {
    const lines = invoiceLines(12, new Map([["Evolve Silk", 5], ["Evolve Revive", 7]]), 0.2);
    expect(lines).toEqual([
      { description: "Evolve Revive Commission", qty: 1, unitPrice: 7, net: 7, vatRate: 20, vat: 1.4, gross: 8.4 },
      { description: "Evolve Silk Commission", qty: 1, unitPrice: 5, net: 5, vatRate: 20, vat: 1, gross: 6 },
    ]);
    expect(invoiceTotals(lines)).toEqual({ net: 12, vat: 2.4, total: 14.4 });
  });

  it("scales to the approved total when the orders have changed since", () => {
    const lines = invoiceLines(20, new Map([["A", 5], ["B", 15]]), null);
    expect(lines.map((l) => [l.description, l.net])).toEqual([["B Commission", 15], ["A Commission", 5]]);
  });

  it("falls back to one 'Commission' line when orders have no line items", () => {
    const byProduct = new Map<string, number>();
    addOrderCommission(byProduct, null, 9.99);
    expect(invoiceLines(9.99, byProduct, null)).toMatchObject([{ description: "Commission", net: 9.99 }]);
    expect(invoiceLines(4, new Map(), null)).toMatchObject([{ description: "Commission", net: 4 }]);
  });

  it("splits an order by value after refunds and discounts", () => {
    const byProduct = new Map<string, number>();
    addOrderCommission(
      byProduct,
      [
        { title: "Silk", quantity: 2, currentQuantity: 1, price: "50.00", discount: 20 }, // 1 × 50 − 10 = 40
        { title: "Revive", quantity: 1, currentQuantity: null, price: "60.00", discount: 0 }, // 60
        { title: "Gone", quantity: 1, currentQuantity: 0, price: "30.00", discount: 0 }, // refunded: 0
      ],
      10,
    );
    expect(Object.fromEntries(byProduct)).toEqual({ Silk: 4, Revive: 6 });
  });
});

describe("which template a clinic gets", () => {
  it.each([
    [{ vatRegistered: true, vatNumber: "GB123456789" }, "vat"],
    [{ vatRegistered: false, vatNumber: null }, "none"],
    [{ vatRegistered: null, vatNumber: null }, "none"],
    [{ vatRegistered: true, vatNumber: null }, "blocked"],
    [{ vatRegistered: true, vatNumber: "GB 123" }, "blocked"],
  ])("%o → %s", (clinic, kind) => {
    expect(invoiceVat(clinic).kind).toBe(kind);
  });
});

const BANK = { accountHolderName: "Halcyon Ltd", accountNumber: "12345678", sortCode: "12-34-56" };

/** A clinic with two products' worth of July orders (BST), approved and ready to invoice. */
async function julyClinic(data: Record<string, unknown>) {
  const c = await makeClinic({
    status: "active",
    businessName: "Halcyon Clinic Ltd",
    address: "12 High St, Leeds, LS1 1AA",
    bankDetails: BANK,
    ...data,
  });
  await makeRate(c.id, 10, T("2026-06-01T00:00:00Z"));
  const order = (n: number, total: number, lineItems: unknown[], at: string) =>
    db.order.create({
      data: { shopifyId: `${c.id}-${n}`, number: `#${n}`, clinicId: c.id, status: "fulfilled", total, lineItems, shopifyCreatedAt: T(at) },
    });
  // 10% of 100 = 10, shared 50 / 50 → Silk 5, Revive 5.
  await order(1, 100, [
    { title: "Evolve Silk", quantity: 1, price: "50.00", discount: 0 },
    { title: "Evolve Revive", quantity: 1, price: "70.00", discount: 20 },
  ], "2026-07-01T00:30:00+01:00"); // just after midnight UK time
  // 10% of 70 = 7 → Revive.
  await order(2, 70, [{ title: "Evolve Revive", quantity: 1, price: "70.00", discount: 0 }], "2026-07-20T10:00:00Z");

  await runCommission({ period: "2026-07", apply: true, user: USER });
  await db.commission.updateMany({ where: { clinicId: c.id }, data: { status: "approved" } });
  return c;
}

const generate = async () => {
  const res = await invoices.POST(req("/api/invoices", "POST", { period: "2026-07" }));
  return { status: res.status, body: await res.json() };
};

describe("generating invoices", () => {
  it("gives a VAT-registered clinic a VAT invoice with product lines and frozen details", async () => {
    const c = await julyClinic({ vatRegistered: true, vatNumber: "GB123456789", companyNumber: "01234567" });
    const { status } = await generate();
    expect(status).toBe(201);

    const invoice = await db.invoice.findFirst({ where: { clinicId: c.id } });
    expect(invoice).toMatchObject({ commission: 17, vat: 3.4, total: 20.4, vatInvoice: true, status: "issued" });
    expect(invoice.lines).toEqual([
      { description: "Evolve Revive Commission", qty: 1, unitPrice: 12, net: 12, vatRate: 20, vat: 2.4, gross: 14.4 },
      { description: "Evolve Silk Commission", qty: 1, unitPrice: 5, net: 5, vatRate: 20, vat: 1, gross: 6 },
    ]);
    expect(invoice.supplier).toEqual({
      name: "Halcyon Clinic Ltd",
      addressLines: ["12 High St", "Leeds", "LS1 1AA"],
      email: c.email,
      phone: null,
      vatNumber: "GB123456789",
      companyNumber: "01234567",
    });
    expect(invoice.payTo).toMatchObject(BANK);
    // The UK month: 1 July 00:00 BST is 30 June 23:00 UTC.
    expect(invoice.periodStart.toISOString()).toBe("2026-06-30T23:00:00.000Z");
    expect(await db.commission.count({ where: { invoiceId: invoice.id } })).toBe(1);
  });

  it("locks the month for the commission run once invoiced (same UK period start)", async () => {
    await julyClinic({ vatRegistered: true, vatNumber: "GB123456789" });
    await generate();
    await db.commission.updateMany({ data: { invoiceId: null } }); // only the invoice should lock it now
    const run = await runCommission({ period: "2026-07", apply: false, user: USER });
    expect(run.locked).toBe(1);
  });

  it("gives a clinic that isn't VAT registered a non-VAT invoice with no VAT", async () => {
    const c = await julyClinic({ vatRegistered: false });
    await generate();
    const invoice = await db.invoice.findFirst({ where: { clinicId: c.id } });
    expect(invoice).toMatchObject({ commission: 17, vat: 0, total: 17, vatInvoice: false });
    expect(invoice.supplier.vatNumber).toBeNull();
    expect(invoice.lines.every((l: { vat: number }) => l.vat === 0)).toBe(true);
  });

  it("leaves out, and reports, a VAT-registered clinic without a valid VAT number", async () => {
    const c = await julyClinic({ vatRegistered: true, vatNumber: null });
    const { status, body } = await generate();
    expect(status).toBe(201);
    expect(body.blocked).toEqual([{ clinic: expect.stringContaining(c.name as string), reason: expect.stringMatching(/VAT number/) }]);
    expect(await db.invoice.count()).toBe(0);
    expect((await db.commission.findFirst({ where: { clinicId: c.id } })).invoiceId ?? null).toBeNull();
  });

  it("does not invoice the same clinic and month twice", async () => {
    await julyClinic({ vatRegistered: false });
    await generate();
    await db.commission.updateMany({ data: { invoiceId: null } });
    await generate();
    expect(await db.invoice.count()).toBe(1);
  });
});

async function documentFor(data: Record<string, unknown>): Promise<InvoiceDocument> {
  const c = await julyClinic(data);
  await generate();
  const invoice = await db.invoice.findFirst({ where: { clinicId: c.id }, include: { clinic: true } });
  return toInvoiceDocument(invoice);
}

describe("invoice PDF", () => {
  it("follows the VAT template", async () => {
    const doc = await documentFor({ vatRegistered: true, vatNumber: "GB123456789", phone: "01234 567890" });
    const text = pdfText(await generateInvoicePdf(doc, { compress: false }));
    // Amounts never wrap inside a cell; headers may, so compare them with lines joined.
    expect(text.split("\n")).toEqual(expect.arrayContaining(["£12.00", "£14.40"]));
    const flat = text.replace(/\s+/g, " ");
    expect(flat).toContain("Unit Price (EX VAT)");
    expect(flat).toContain("Total Amount (INC VAT)");
    expect(text).toContain("Bishop\x92s Stortford"); // ’ in the PDF's WinAnsi encoding

    for (const expected of [
      "SELF BILLING VAT INVOICE",
      "Halcyon Clinic Ltd",
      "Leeds",
      "VAT Registration Number: GB123456789",
      "Phone: 01234 567890",
      `Invoice Number: ${doc.number}`,
      "Period: July 2026",
      "Bill to:",
      "Clarity pharma",
      "VAT Registration Number: GB792451706",
      "Evolve Revive Commission",
      "20%",
      "£14.40",
      "VAT total",
      "£3.40",
      "£20.40",
      "Payments to be made to the following bank details:",
      "Account Number: 12345678",
      "Sort Code: 12-34-56",
      "NOTE: The Vat shown is your output tax due to HMRC",
    ]) {
      expect(text).toContain(expected);
    }
    // No value in Shopify: the row is left out rather than printed empty.
    expect(text).not.toContain("Company Registration Number");
    expect(text).not.toContain("IBAN");
    expect(text).not.toContain("Bank Name");
  });

  it("follows the non-VAT template", async () => {
    const doc = await documentFor({ vatRegistered: false, companyNumber: "01234567" });
    const text = pdfText(await generateInvoicePdf(doc, { compress: false }));

    expect(text).toContain("SELF BILLING INVOICE");
    expect(text).not.toContain("SELF BILLING VAT INVOICE");
    expect(text).toContain("Total Amount");
    expect(text).not.toContain("(EX VAT)");
    expect(text).not.toContain("VAT Rate");
    expect(text).not.toContain("Company Registration Number"); // not on the non-VAT template
    expect(text).not.toContain("Phone:");
    expect(text).toContain("£17.00");
    expect(text).toContain("Note: This business is not VAT registered, therefore VAT has not been charged.");
  });

  it("still prints an invoice made before details were frozen", async () => {
    const c = await makeClinic({ businessName: "Old Clinic Ltd", vatNumber: "GB123456789", bankDetails: BANK });
    const invoice = await db.invoice.create({
      data: { number: "SBI-2026-1000", clinicId: c.id, commission: 10, vat: 2, total: 12, status: "issued", periodStart: T("2026-01-01T00:00:00Z") },
    });
    const doc = toInvoiceDocument({ ...invoice, clinic: c });
    expect(doc).toMatchObject({ vatInvoice: true, period: "January 2026", supplier: { name: "Old Clinic Ltd", vatNumber: "GB123456789" } });
    expect(doc.lines).toEqual([{ description: "Commission", qty: 1, unitPrice: 10, net: 10, vatRate: 20, vat: 2, gross: 12 }]);
    const text = pdfText(await generateInvoicePdf(doc, { compress: false }));
    expect(text).toContain("SELF BILLING VAT INVOICE");
    expect(text).toContain("£12.00");
  });
});

describe("emailing an invoice", () => {
  const send = async (id: string) => sendInvoice.POST(req(`/api/invoices/${id}/send`, "POST"), { params: Promise.resolve({ id }) });

  it("sends the PDF with a short note giving the total and VAT", async () => {
    const c = await julyClinic({ vatRegistered: true, vatNumber: "GB123456789" });
    await generate();
    const invoice = await db.invoice.findFirst({ where: { clinicId: c.id } });

    expect((await send(invoice.id)).status).toBe(200);
    const mail = sentMail[0] as { to: string; subject: string; text: string; attachments: { filename: string; content: Buffer }[] };
    expect(mail.to).toBe(c.email);
    expect(mail.subject).toBe(`Self-billing invoice ${invoice.number} from Clinic Direct`);
    expect(mail.text).toContain("Dear Halcyon Clinic Ltd,");
    expect(mail.text).toContain("for July 2026");
    expect(mail.text).toContain("Total: £20.40 (including VAT of £3.40).");
    expect(mail.attachments[0].filename).toBe(`${invoice.number}.pdf`);
    expect(mail.attachments[0].content.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("doesn't mention VAT for a non-VAT invoice", async () => {
    const c = await julyClinic({ vatRegistered: false });
    await generate();
    const invoice = await db.invoice.findFirst({ where: { clinicId: c.id } });
    await send(invoice.id);
    const mail = sentMail[0] as { text: string };
    expect(mail.text).toContain("Total: £17.00.");
    expect(mail.text).not.toContain("VAT");
  });
});
