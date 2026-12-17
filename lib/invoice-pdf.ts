import PDFDocument from "pdfkit";
import { currencyExact } from "@/lib/utils";
import { INVOICE_CUSTOMER, type InvoiceDocument } from "@/lib/invoice-document";
import { UK_TIME_ZONE } from "@/lib/uk-time";

// Lays out the client's two self-billing templates ("VAT INVOICE Template.docx"
// and "NON VAT INVOICE Template.docx"): A4, 1-inch margins, 10 pt text and a
// 9 pt line table without borders. Helvetica stands in for the templates' Aptos,
// which pdfkit doesn't include. Rows with no value are left out.

const REGULAR = "Helvetica";
const BOLD = "Helvetica-Bold";
const INK = "#000000";
const RULE = "#9ca3af";
const PAD = 3;

interface Column {
  header: string;
  /** Relative width in twips, scaled to the page. Based on the template's
   * table grid, widened where an amount such as £12,345.67 would wrap. */
  twips: number;
  numeric?: boolean;
}

const VAT_COLUMNS: Column[] = [
  { header: "Description", twips: 2200 },
  { header: "Qty", twips: 450, numeric: true },
  { header: "Unit Price (EX VAT)", twips: 1250, numeric: true },
  { header: "Net", twips: 1150, numeric: true },
  { header: "Total Amount (Ex VAT)", twips: 1300, numeric: true },
  { header: "VAT Rate", twips: 700, numeric: true },
  { header: "Total Amount (INC VAT)", twips: 1350, numeric: true },
];

const NON_VAT_COLUMNS: Column[] = [
  { header: "Description", twips: 3024 },
  { header: "Qty", twips: 1116, numeric: true },
  { header: "Unit Price", twips: 1931, numeric: true },
  { header: "Net", twips: 1116, numeric: true },
  { header: "Total Amount", twips: 1652, numeric: true },
];

const longDate = (d: Date) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: UK_TIME_ZONE, day: "numeric", month: "long", year: "numeric" }).format(d);

const labelled = (label: string, value: string | null | undefined) => (value ? `${label}: ${value}` : null);

/**
 * Renders a self-billed invoice as a PDF and resolves the raw bytes as a Buffer.
 * Shared by the email attachment (lib/mailer.ts) and the download endpoint
 * (app/api/invoices/[id]/pdf) so both produce an identical document.
 * `compress: false` keeps the text readable in the file, for tests.
 */
export function generateInvoicePdf(
  invoice: InvoiceDocument,
  options: { compress?: boolean } = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const pdf = new PDFDocument({
      size: "A4",
      margin: 72,
      compress: options.compress ?? true,
      info: { Title: `Invoice ${invoice.number}` },
    });
    const chunks: Buffer[] = [];
    pdf.on("data", (c: Buffer) => chunks.push(c));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);

    const left = pdf.page.margins.left;
    const width = pdf.page.width - left - pdf.page.margins.right;
    const bottom = () => pdf.page.height - pdf.page.margins.bottom;
    pdf.fillColor(INK);

    const line = (text: string | null, bold = false) => {
      if (!text) return;
      pdf.font(bold ? BOLD : REGULAR).fontSize(10).text(text, left, pdf.y, { width });
    };
    const gap = () => pdf.moveDown(1);
    const { supplier, vatInvoice } = invoice;

    // ── Supplier: the clinic ────────────────────────────────────────
    line(vatInvoice ? "SELF BILLING VAT INVOICE" : "SELF BILLING INVOICE", true);
    line(supplier.name, true);
    for (const l of supplier.addressLines) line(l);
    if (vatInvoice) {
      line(labelled("VAT Registration Number", supplier.vatNumber));
      line(labelled("Company Registration Number", supplier.companyNumber));
    }
    line(labelled("Email", supplier.email));
    line(labelled("Phone", supplier.phone));
    gap();

    // ── Invoice details and customer ────────────────────────────────
    line(`Invoice Number: ${invoice.number}`, true);
    line(`Invoice Date: ${longDate(invoice.date)}`, true);
    line(labelled("Period", invoice.period), true);
    gap();
    line("Bill to:", true);
    line(INVOICE_CUSTOMER.name);
    for (const l of INVOICE_CUSTOMER.addressLines) line(l);
    line(`VAT Registration Number: ${INVOICE_CUSTOMER.vatNumber}`, true);
    gap();

    // ── Lines ───────────────────────────────────────────────────────
    const columns = vatInvoice ? VAT_COLUMNS : NON_VAT_COLUMNS;
    const scale = width / columns.reduce((s, c) => s + c.twips, 0);
    const widths = columns.map((c) => c.twips * scale);
    const xs = widths.map((_, i) => left + widths.slice(0, i).reduce((s, w) => s + w, 0));
    let y = pdf.y;

    const rule = () => {
      pdf.moveTo(left, y).lineTo(left + width, y).lineWidth(0.5).strokeColor(RULE).stroke();
      y += 4;
    };
    const row = (cells: string[], bold = false) => {
      pdf.font(bold ? BOLD : REGULAR).fontSize(9);
      const height = Math.max(...cells.map((c, i) => pdf.heightOfString(c, { width: widths[i] - 2 * PAD })));
      if (y + height > bottom()) {
        pdf.addPage();
        y = pdf.page.margins.top;
      }
      cells.forEach((c, i) =>
        pdf.text(c, xs[i] + PAD, y, { width: widths[i] - 2 * PAD, align: columns[i].numeric ? "right" : "left" }),
      );
      y += height + 4;
    };
    /** A label across every column but the last, and the amount in the last. */
    const totalRow = (label: string, amount: number, bold = false) => {
      pdf.font(bold ? BOLD : REGULAR).fontSize(9);
      const last = columns.length - 1;
      pdf.text(label, left, y, { width: xs[last] - left - PAD, align: "right" });
      pdf.text(currencyExact(amount), xs[last] + PAD, y, { width: widths[last] - 2 * PAD, align: "right" });
      y += pdf.currentLineHeight() + 4;
    };

    row(columns.map((c) => c.header), true);
    rule();
    for (const l of invoice.lines) {
      const money = [currencyExact(l.unitPrice), currencyExact(l.net), currencyExact(l.net)];
      row(
        vatInvoice
          ? [l.description, String(l.qty), ...money, `${l.vatRate}%`, currencyExact(l.gross)]
          : [l.description, String(l.qty), ...money],
      );
    }
    rule();
    if (vatInvoice) {
      totalRow("Net total", invoice.net);
      totalRow("VAT total", invoice.vat);
    }
    totalRow("Total", invoice.total, true);
    pdf.x = left;
    pdf.y = y;
    gap();

    // ── Bank details ────────────────────────────────────────────────
    const bank = invoice.payTo;
    const bankLines = bank
      ? [
          labelled("Bank Name", bank.bankName),
          labelled("Account Number", bank.accountNumber),
          labelled("Sort Code", bank.sortCode),
          labelled("IBAN", bank.iban),
          labelled("BIC/SWIFT", bank.bic),
        ].filter((l): l is string => Boolean(l))
      : [];
    if (bankLines.length > 0) {
      line("Payments to be made to the following bank details:", true);
      for (const l of bankLines) line(l, true);
      gap();
    }

    // ── Note ────────────────────────────────────────────────────────
    line(
      vatInvoice
        ? "NOTE: The Vat shown is your output tax due to HMRC"
        : "Note: This business is not VAT registered, therefore VAT has not been charged.",
      true,
    );

    pdf.end();
  });
}
