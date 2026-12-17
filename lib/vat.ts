// UK VAT number rule, shared by registration and update webhooks. Pure.
//
// The user chose the strict format (decision D7): "GB" followed by exactly 9
// digits, with no spaces or other characters. This also rejects some real UK
// numbers (12-digit branch numbers, GBGD/GBHA, XI), and that was accepted.

/** UK standard rate, charged on commission to VAT-registered clinics. */
export const VAT_RATE = 0.2;

export type VatProblem ="missing" | "spaces" | "prefix" | "characters" | "length";

export type VatCheck =
  | { ok: true; number: string }
  | { ok: false; problem: VatProblem; message: string };

const MESSAGES: Record<VatProblem, string> = {
  missing: "A VAT number is required when the clinic is VAT registered.",
  spaces: "The VAT number must not contain spaces, e.g. GB123456789.",
  prefix: 'The VAT number must start with "GB", e.g. GB123456789.',
  characters: 'After "GB" the VAT number may only contain digits, e.g. GB123456789.',
  length: 'The VAT number must be "GB" followed by exactly 9 digits, e.g. GB123456789.',
};

export function checkVatNumber(value: string | null | undefined): VatCheck {
  const fail = (problem: VatProblem): VatCheck => ({ ok: false, problem, message: MESSAGES[problem] });
  const v = value ?? "";
  if (v.trim() === "") return fail("missing");
  if (/\s/.test(v.trim())) return fail("spaces");
  const trimmed = v.trim();
  if (!trimmed.startsWith("GB")) return fail("prefix");
  const rest = trimmed.slice(2);
  if (!/^\d*$/.test(rest)) return fail("characters");
  if (rest.length !== 9) return fail("length");
  return { ok: true, number: trimmed };
}

export const VAT_PROBLEM_LABEL: Record<string, string> = {
  missing_status: "VAT registration status missing in Shopify",
  missing: "VAT number missing in Shopify",
  spaces: "VAT number in Shopify contains spaces",
  prefix: 'VAT number in Shopify doesn\'t start with "GB"',
  characters: "VAT number in Shopify contains invalid characters",
  length: "VAT number in Shopify isn't GB + 9 digits",
};

/** Reads a yes/no answer such as "Yes", "no", "true", "I am not VAT registered in the UK". */
export function parseVatRegistered(value: string | null | undefined): boolean | null {
  const v = (value ?? "").trim().toLowerCase();
  if (!v) return null;
  if (/^(yes|y|true|registered|vat registered)$/.test(v)) return true;
  if (/^(no|n|false|not registered)$/.test(v) || v.includes("not vat registered")) return false;
  return null;
}
