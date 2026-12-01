// Bank details read from a Shopify customer note. Pure, no app imports.
//
// These are only a draft: they pre-fill the clinic's form (see
// Clinic.shopifyBankDetails) and are never used as the clinic's bank details
// until the clinic has checked and submitted them.

export interface BankDetailsFields {
  accountHolderName: string;
  bankName: string;
  accountNumber: string;
  sortCode: string;
}

export const EMPTY_BANK_DETAILS: BankDetailsFields = {
  accountHolderName: "",
  bankName: "",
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
    case "bank name":
      details.bankName = value.slice(0, MAX_NAME);
      return true;
    case "bank account number":
    case "account number":
      details.accountNumber = accountNumber(value);
      return true;
    case "sort code":
    case "bank sort code":
      details.sortCode = sortCode(value);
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
    bankName: next.bankName || base.bankName,
    accountNumber: next.accountNumber || base.accountNumber,
    sortCode: next.sortCode || base.sortCode,
  };
}

export function hasBankDetails(details: BankDetailsFields | null | undefined): boolean {
  return Boolean(
    details &&
      (details.accountHolderName || details.bankName || details.accountNumber || details.sortCode),
  );
}
