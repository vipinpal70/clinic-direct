// The clinic emails sent by the worker. Pure: each function returns the
// subject, plain text and HTML. Wording follows the brief; nothing here links
// to an agreement or lets a clinic change its commission.

import path from "path";

export interface EmailAttachment {
  filename: string;
  path: string;
  contentType: string;
}

export interface Email {
  subject: string;
  text: string;
  html: string;
  attachments?: EmailAttachment[];
}

interface ClinicInfo {
  name: string;
}

interface Settings {
  /** Shopify page where clinics update details and accept the rules (CLINIC_UPDATE_URL). */
  updateUrl: string | null;
  supportEmail: string | null;
  /** Scheme Rules PDF attached to the welcome email (SCHEME_RULES_PDF, else assets/). */
  schemeRulesPdf: string;
}

/** What the clinic sees as the attachment's file name. */
export const SCHEME_RULES_FILENAME = "Clinic-Scheme-Rules.pdf";

export function emailSettings(): Settings {
  const from = process.env.MAIL_FROM ?? "";
  const fromAddress = /<([^>]+)>/.exec(from)?.[1] ?? (from.includes("@") ? from : null);
  return {
    updateUrl: process.env.CLINIC_UPDATE_URL?.trim() || null,
    supportEmail: process.env.SUPPORT_EMAIL?.trim() || fromAddress,
    schemeRulesPdf:
      process.env.SCHEME_RULES_PDF?.trim() || path.join(process.cwd(), "assets", "clinic-scheme-rules.pdf"),
  };
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Paragraphs in; text and HTML out. `**bold**` and links are supported. */
function render(paragraphs: string[], link?: { label: string; url: string }): Pick<Email, "text" | "html"> {
  const text = [...paragraphs.map((p) => p.replace(/\*\*/g, "")), ...(link ? [`${link.label}: ${link.url}`] : [])].join("\n\n");
  const toHtml = (p: string) =>
    escapeHtml(p)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/\n/g, "<br />");
  const button = link
    ? `<p style="margin:0 0 20px"><a href="${escapeHtml(link.url)}" style="display:inline-block;background:#111827;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-size:14px">${escapeHtml(link.label)}</a></p>`
    : "";
  const html = `<div style="font-family:Arial,sans-serif;color:#1a1a1a;max-width:560px;margin:0 auto;font-size:14px;line-height:1.6">${paragraphs
    .map((p) => `<p style="margin:0 0 16px">${toHtml(p)}</p>`)
    .join("")}${button}</div>`;
  return { text, html };
}

const SIGN_OFF = "Regards,\nScheme Administration Team";
const WELCOME_SIGN_OFF = "Regards,\nClinic Direct";

function support(s: Settings): string {
  return s.supportEmail
    ? `If you have any questions, contact us at ${s.supportEmail}.`
    : "If you have any questions, reply to this email.";
}

function actionLine(s: Settings): string {
  return s.updateUrl
    ? "You can review and update your details, and accept the current Scheme Rules, using the link below."
    : "To do this, log in to your Clinic Direct account in our store and update your details there.";
}

const updateLink = (s: Settings) => (s.updateUrl ? { label: "Review my details", url: s.updateUrl } : undefined);

export function welcomeEmail(
  clinic: ClinicInfo,
  data: { schemeRulesVersion: string | null },
  s: Settings = emailSettings(),
): Email {
  const paragraphs = [
    `Dear ${clinic.name},`,
    "Welcome to Clinic Direct. We're pleased to confirm that your clinic's registration has been completed.",
    ...(data.schemeRulesVersion
      ? [`We have recorded your acceptance of the Scheme Rules (version ${data.schemeRulesVersion}).`]
      : []),
    "A copy of the Scheme Rules is attached to this email for your records.",
    "Your commission rate will be finalised separately, and we'll email you as soon as it is.",
    "Commission is only earned on eligible orders placed from the date and time your commission rate takes effect. Commission calculations haven't started yet.",
    support(s),
    WELCOME_SIGN_OFF,
  ];
  return {
    subject: "Welcome to Clinic Direct – Clinic Registration Confirmed",
    ...render(paragraphs),
    // Only the welcome email carries the PDF, so each clinic gets it once.
    attachments: [{ filename: SCHEME_RULES_FILENAME, path: s.schemeRulesPdf, contentType: "application/pdf" }],
  };
}

export function commissionRateEmail(
  clinic: ClinicInfo,
  data: { rate: number; effectiveFromUk: string; revised: boolean },
): Email {
  const paragraphs = [
    `Dear ${clinic.name},`,
    data.revised
      ? "We're writing to confirm that your commission rate has been revised and finalised."
      : "We are pleased to confirm that your commission rate has now been finalised.",
    `Your commission rate is:\n**${data.rate}% on all eligible products.**`,
    `Your commission arrangement will become effective from:\n**${data.effectiveFromUk}**`,
    "Orders placed using your clinic code from this effective date and time onwards will be included in your commission calculations.",
    "Orders placed before the effective date and time will not be included under this commission arrangement.",
    "Thank you for being part of the Scheme.",
    SIGN_OFF,
  ];
  return { subject: "Your Clinic Commission Rate Has Been Finalized", ...render(paragraphs) };
}

export function vatReminderEmail(clinic: ClinicInfo, s: Settings = emailSettings()): Email {
  const paragraphs = [
    `Dear ${clinic.name},`,
    "It has been almost one year since your VAT information was last recorded.",
    "Please review your VAT details and update them if necessary.",
    "You are also required to confirm your acceptance of the current Scheme Rules.",
    "Please ensure your information remains accurate and up to date.",
    actionLine(s),
    SIGN_OFF,
  ];
  return { subject: "Action Required – Please Confirm Your VAT Details", ...render(paragraphs, updateLink(s)) };
}

const gbp = (n: number) => new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(n);

/** Covers the invoice PDF, which the sender attaches. The PDF is the invoice. */
export function invoiceEmail(
  clinic: ClinicInfo,
  invoice: { number: string; period: string | null; vatInvoice: boolean; vat: number; total: number },
): Email {
  const paragraphs = [
    `Dear ${clinic.name},`,
    `Please find attached your self-billing invoice **${invoice.number}**${invoice.period ? ` for ${invoice.period}` : ""}.`,
    invoice.vatInvoice
      ? `Total: **${gbp(invoice.total)}** (including VAT of ${gbp(invoice.vat)}).`
      : `Total: **${gbp(invoice.total)}**.`,
    "If anything looks incorrect, please reply to this email.",
    WELCOME_SIGN_OFF,
  ];
  return { subject: `Self-billing invoice ${invoice.number} from Clinic Direct`, ...render(paragraphs) };
}

export function schemeRulesReminderEmail(clinic: ClinicInfo, s: Settings = emailSettings()): Email {
  const paragraphs = [
    `Dear ${clinic.name},`,
    "Our records indicate that your VAT details and/or acceptance of the current Scheme Rules require confirmation.",
    "Please review your VAT registration status, update your VAT number if necessary, and confirm your acceptance of the current Scheme Rules.",
    actionLine(s),
    "We will continue sending weekly reminders until this process is completed.",
    SIGN_OFF,
  ];
  return {
    subject: "Reminder – VAT Details and Scheme Rules Confirmation Required",
    ...render(paragraphs, updateLink(s)),
  };
}
