import nodemailer from "nodemailer";
import { invoiceEmail } from "@/lib/email-templates";
import type { InvoiceDocument } from "@/lib/invoice-document";
import { generateInvoicePdf } from "@/lib/invoice-pdf";

export const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT || 465),
  secure: true, // true for port 465
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASSWORD,
  },
});

/**
 * Absolute URL for a public link embedded in an outbound email. Uses APP_URL
 * because emails are sent from the ingest path where there's no request to read
 * the host from. Falls back to the local dev origin.
 */
export function appUrl(path: string): string {
  const base = (process.env.APP_URL || "http://localhost:3009").replace(/\/+$/, "");
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * Sends the invoice PDF to the clinic's registered email address, with a short
 * covering note. Sending does NOT change the invoice's payment status.
 */
export async function sendInvoiceEmail(to: string, invoice: InvoiceDocument) {
  const email = invoiceEmail({ name: invoice.supplier.name }, invoice);
  const pdf = await generateInvoicePdf(invoice);
  return transporter.sendMail({
    from: process.env.MAIL_FROM,
    to,
    subject: email.subject,
    text: email.text,
    html: email.html,
    attachments: [
      {
        filename: `${invoice.number}.pdf`,
        content: pdf,
        contentType: "application/pdf",
      },
    ],
  });
}
