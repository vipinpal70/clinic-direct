import type { Clinic, Prisma } from "@prisma/client";
import { EMPTY_BANK_DETAILS, mergeBankDetails, type BankDetailsFields } from "@/lib/bank-details";
import { currentSchemeRules, firstSchemeRules } from "@/lib/scheme-rules";
import { checkVatNumber, parseVatRegistered } from "@/lib/vat";

// What a Shopify customer webhook changes beyond the contact details: VAT,
// Scheme Rules acceptance and bank details. Shopify has already saved the
// change, so nothing is refused here; problems are flagged on the clinic.
// Called inside the same transaction as the clinic update.

export interface ProfileInput {
  vatRegisteredRaw: string | null;
  vatNumberRaw: string | null;
  schemeRulesVersion: string | null;
  schemeRulesAcceptedAt: Date | null;
  schemeRulesAcceptedBy: string | null;
  /** Older notes' "accepted terms of service: true" (D10). */
  acceptedLegacyTerms?: boolean;
  bankDetails: BankDetailsFields;
}

export type VatDetails = { registered: false; number: null } | { registered: true; number: string };

export type VatRead =
  | { kind: "absent" } // the note has no VAT lines
  | { kind: "invalid"; issue: string } // VAT data present but unusable
  | { kind: "valid"; vat: VatDetails };

/** Reads the VAT lines of a note (strict rule, lib/vat.ts). Pure. */
export function readVat(input: Pick<ProfileInput, "vatRegisteredRaw" | "vatNumberRaw">): VatRead {
  const { vatRegisteredRaw, vatNumberRaw } = input;
  if (vatRegisteredRaw === null && vatNumberRaw === null) return { kind: "absent" };
  const registered = parseVatRegistered(vatRegisteredRaw);

  if (registered === false) return { kind: "valid", vat: { registered: false, number: null } };
  if (registered === null && vatRegisteredRaw !== null) return { kind: "invalid", issue: "missing_status" };
  // Registered, or an older note with only a VAT number line.
  const check = checkVatNumber(vatNumberRaw);
  return check.ok
    ? { kind: "valid", vat: { registered: true, number: check.number } }
    : { kind: "invalid", issue: check.problem };
}

const sameVat = (c: Pick<Clinic, "vatRegistered" | "vatNumber">, v: VatDetails) =>
  c.vatRegistered === v.registered && (c.vatNumber ?? null) === v.number;

const BANK_INCOMPLETE = "Bank details incomplete or invalid in Shopify";

const complete = (b: BankDetailsFields) =>
  Boolean(b.accountHolderName && b.bankName && b.accountNumber && b.sortCode);

/** Masked for the audit log: never the full account number or sort code. */
export function maskBank(b: BankDetailsFields | null | undefined): string {
  if (!b) return "none";
  const last = (s: string, n: number) => (s ? s.slice(-n) : "");
  return [
    b.accountHolderName ? "holder set" : "no holder",
    b.bankName ? "bank set" : "no bank",
    b.accountNumber ? `account ••••${last(b.accountNumber, 4)}` : "no account",
    b.sortCode ? `sort ••-••-${last(b.sortCode, 2)}` : "no sort code",
  ].join(", ");
}

type Tx = Prisma.TransactionClient;

/** Applies VAT, Scheme Rules and bank details from one webhook. */
export async function applyProfile(
  tx: Tx,
  clinic: Clinic,
  input: ProfileInput,
  { isNew, now = new Date() }: { isNew: boolean; now?: Date },
): Promise<void> {
  const data: Prisma.ClinicUpdateInput = {};
  const current = await currentSchemeRules(tx);

  // ── Scheme Rules acceptance ─────────────────────────────────────
  let acceptsCurrent = false;
  let claimedVersion = input.schemeRulesVersion;
  let claimedAt = input.schemeRulesAcceptedAt;
  let legacy = false;
  if (!claimedVersion && input.acceptedLegacyTerms) {
    // D10: counts as version 1, accepted at registration, for a clinic with no
    // acceptance yet. Needs a published first version.
    const first = await firstSchemeRules(tx);
    if (first && (await tx.schemeRulesAcceptance.count({ where: { clinicId: clinic.id } })) === 0) {
      claimedVersion = first.version;
      claimedAt = clinic.joined ?? clinic.createdAt;
      legacy = true;
    }
  }
  if (claimedVersion) {
    const version = await tx.schemeRules.findUnique({ where: { version: claimedVersion } });
    if (!version) {
      data.schemeRulesIssue = `The Shopify note accepts Scheme Rules version "${claimedVersion}", which hasn't been published here`;
    } else {
      data.schemeRulesIssue = null;
      acceptsCurrent = current?.version === version.version;
      const latest = await tx.schemeRulesAcceptance.findFirst({
        where: { clinicId: clinic.id },
        orderBy: { acceptedAt: "desc" },
      });
      // Without a timestamp, only a different version counts as a new acceptance:
      // unrelated Shopify updates repeat the same note.
      const stated = claimedAt && claimedAt <= now ? claimedAt : null;
      const isNewAcceptance = stated ? true : latest?.version !== version.version;
      if (isNewAcceptance) {
        const acceptedAt = stated ?? now;
        const dedupeKey = `${clinic.id}:${version.version}:${acceptedAt.toISOString()}`;
        if (!(await tx.schemeRulesAcceptance.findUnique({ where: { dedupeKey } }))) {
          await tx.schemeRulesAcceptance.create({
            data: {
              clinicId: clinic.id,
              version: version.version,
              acceptedAt,
              acceptedBy: input.schemeRulesAcceptedBy?.slice(0, 200) || null,
              source: legacy ? "legacy_terms" : isNew ? "shopify_registration" : "shopify_update",
              dedupeKey,
            },
          });
          // Only accepting the version current at the time resets the reminder clock.
          if (acceptsCurrent && (!clinic.schemeRulesAcceptedAt || acceptedAt > clinic.schemeRulesAcceptedAt)) {
            data.schemeRulesVersion = version.version;
            data.schemeRulesAcceptedAt = acceptedAt;
          }
        }
      }
    }
  }

  // ── VAT ─────────────────────────────────────────────────────────
  const vat = readVat(input);
  const hasStoredVat = clinic.vatRegistered !== null && clinic.vatRegistered !== undefined;
  if (vat.kind === "absent") {
    if (!hasStoredVat) data.vatIssue = "missing_status";
  } else if (vat.kind === "invalid") {
    data.vatIssue = vat.issue; // keep the last valid details
  } else {
    data.vatIssue = null;
    if (hasStoredVat && sameVat(clinic, vat.vat)) {
      data.pendingVat = null; // back to what's in use
    } else if (!hasStoredVat || acceptsCurrent) {
      // First VAT details, or a change that comes with acceptance of the current rules.
      data.vatRegistered = vat.vat.registered;
      data.vatNumber = vat.vat.number;
      data.vatRecordedAt = now;
      data.pendingVat = null;
    } else {
      // D13: hold a change until the current Scheme Rules are accepted.
      data.pendingVat = { ...vat.vat, receivedAt: now.toISOString() } as Prisma.InputJsonValue;
    }
  }

  // ── Bank details (used directly; decided 2026-12-07) ────────────
  // Valid values from the note replace stored ones; missing or invalid lines
  // never wipe what's stored (readBankLine leaves invalid values empty).
  const merged = mergeBankDetails(clinic.bankDetails, input.bankDetails);
  const stored = mergeBankDetails(clinic.bankDetails, EMPTY_BANK_DETAILS);
  const changed = (Object.keys(merged) as (keyof BankDetailsFields)[]).some((k) => merged[k] !== stored[k]);
  if (changed) {
    data.bankDetails = merged;
    await tx.auditLog.create({
      data: {
        userEmail: "shopify webhook",
        action: "clinic.bank.updated",
        target: `${clinic.clinicCode ?? clinic.code} · ${clinic.name}`,
        prevValue: maskBank(clinic.bankDetails),
        newValue: maskBank(merged),
      },
    });
  }
  data.bankIssue = complete(merged) ? null : BANK_INCOMPLETE;

  await tx.clinic.update({ where: { id: clinic.id }, data });
}
