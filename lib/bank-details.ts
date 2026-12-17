// Bank details read from a Shopify customer note. Pure, no app imports.
//
// They are used directly for self-billed invoices (decided 2026-12-07). Holder,
// account number and sort code make them complete; bank name, IBAN and BIC are
// optional and only printed on invoices when present.

export interface BankDetailsFields {
  accountHolderName: string;
  accountNumber: string;
  sortCode: string;
  bankName?: string | null;
  iban?: string | null;
  bic?: string | null;
}

export const EMPTY_BANK_DETAILS: BankDetailsFields = {
  accountHolderName: "",
  accountNumber: "",
  sortCode: "",
};

const MAX_NAME = 100;

/** "1234 5678" → "12345678"; anything that isn't 6–10 digits → "". */
function accountNumber(value: string): string {
  if (!/^[\d\s-]+$/.test(value)) return "";
  const digits = value.replace(/\D/g, "");
  return /^\d{6,10}$/.test(digits) ? digits : "";
}

/** "123456" / "12 34 56" → "12-34-56"; anything else → "". */
function sortCode(value: string): string {
  if (!/^[\d\s-]+$/.test(value)) return "";
  const digits = value.replace(/\D/g, "");
  return digits.length === 6
    ? `${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4)}`
    : "";
}

/** "GB29 NWBK 6016 1331 9268 19" → "GB29NWBK60161331926819"; anything that isn't IBAN-shaped → "". */
function iban(value: string): string {
  const v = value.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(v) ? v : "";
}

/** "nwbk gb 2l" → "NWBKGB2L"; anything that isn't 8 or 11 characters of BIC shape → "". */
function bic(value: string): string {
  const v = value.replace(/\s/g, "").toUpperCase();
  return /^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(v) ? v : "";
}

/** Reads one note line into `details`. Returns true if the line was a bank field. */
export function readBankLine(details: BankDetailsFields, key: string, value: string): boolean {
  switch (key) {
    case "bank account name":
    case "bank account holder name":
    case "account holder name":
    case "account holder":
    case "account name":
      details.accountHolderName = value.slice(0, MAX_NAME);
      return true;
    case "bank account number":
    case "account number":
      details.accountNumber = accountNumber(value);
      return true;
    case "sort code":
    case "bank sort code":
      details.sortCode = sortCode(value);
      return true;
    case "bank name":
      details.bankName = value.slice(0, MAX_NAME);
      return true;
    case "iban":
    case "bank iban":
      details.iban = iban(value);
      return true;
    case "bic":
    case "swift":
    case "bic/swift":
    case "swift/bic":
    case "bic code":
    case "swift code":
    case "bic/swift code":
      details.bic = bic(value);
      return true;
    default:
      return false;
  }
}

/** `next` over `current`, keeping current values that `next` doesn't have. */
export function mergeBankDetails(
  current: BankDetailsFields | null | undefined,
  next: BankDetailsFields,
): BankDetailsFields {
  const base = current ?? EMPTY_BANK_DETAILS;
  return {
    accountHolderName: next.accountHolderName || base.accountHolderName,
    accountNumber: next.accountNumber || base.accountNumber,
    sortCode: next.sortCode || base.sortCode,
    bankName: next.bankName || base.bankName || undefined,
    iban: next.iban || base.iban || undefined,
    bic: next.bic || base.bic || undefined,
  };
}

export function hasBankDetails(details: BankDetailsFields | null | undefined): boolean {
  return Boolean(
    details &&
      (details.accountHolderName || details.accountNumber || details.sortCode),
  );
}
