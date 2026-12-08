/**
 * One-off data migration for commission rate history, the Scheme Rules and the
 * removal of the agreement workflow / clinic portal.
 *
 *   npx tsx prisma/migrate-scheme-rules.ts                          # preview: prints the plan, writes nothing
 *   npx tsx prisma/migrate-scheme-rules.ts --apply                  # steps 1–6
 *   npx tsx prisma/migrate-scheme-rules.ts --apply --unset-legacy   # also step 7 (after checking 1–6)
 *
 * Run `npm run db:push` first (new collections and unique indexes), and take a
 * backup. Every step is idempotent: re-running it changes nothing more.
 *
 *   1. A first commission rate for each rated clinic (active / suspended),
 *      from its clinic:{id} rule, else its legacy commissionPct, else the
 *      default rule. Effective from activation, else agreement approval, else
 *      registration. Listed with "CHECK" so finance can confirm each one.
 *   2. Deactivate the old clinic:{id} rules (rate history replaces them).
 *   3. Legacy statuses: in_progress / pending → new; active without a rate → new.
 *   4. welcomeQueuedAt for every existing clinic, so none is sent a welcome email.
 *   5. Bank details: an unconfirmed Shopify draft fills empty bankDetails;
 *      where both exist and differ, listed (masked) and left as they are.
 *   6. D10: "accepted terms of service: true" in a stored customer webhook
 *      counts as Scheme Rules version 1, accepted at registration. Needs the
 *      first version published on /scheme-rules; skipped (rerun later) if not.
 *   7. Unset the legacy and agreement / portal fields (--unset-legacy only).
 *
 * Output never includes bank details beyond the masked form, emails or names.
 */
import { PrismaClient, type Prisma } from "@prisma/client";
import { hasBankDetails, type BankDetailsFields } from "../lib/bank-details";
import { maskBank } from "../lib/clinic-profile";
import { parseCustomerNote } from "../lib/shopify-transform";

const prisma = new PrismaClient();
const APPLY = process.argv.includes("--apply");
const UNSET_LEGACY = process.argv.includes("--unset-legacy");
const ACTOR = "migration:scheme-rules";

const RATED_STATUSES = new Set(["active", "suspended"]);
const LEGACY_FIELDS = [
  "commissionPct", "activatedAt", "agreementApprovedAt", "agreementLocked", "shopifyBankDetails",
  "emailSentCount", "emailSentAt", "agreement", "loginEmail", "loginHash", "taxExempt",
  "detailsSubmittedAt", "agreementId", "agreementSnapshot", "agreementCommissionPct",
  "agreementExpiry", "agreementSentAt", "agreementAcceptedAt", "agreementSignedName",
];

const label = (c: { code: string; clinicCode: string | null }) => c.clinicCode ?? c.code;
const day = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ") + " UTC";

async function audit(action: string, target: string, newValue: string, metadata?: Prisma.InputJsonValue) {
  await prisma.auditLog.create({ data: { userEmail: ACTOR, action, target, newValue, metadata } });
}

const bankOf = (b: BankDetailsFields | null | undefined): BankDetailsFields | null =>
  b ? { accountHolderName: b.accountHolderName, bankName: b.bankName, accountNumber: b.accountNumber, sortCode: b.sortCode } : null;

const sameBank = (a: BankDetailsFields, b: BankDetailsFields) =>
  a.accountHolderName === b.accountHolderName && a.bankName === b.bankName &&
  a.accountNumber === b.accountNumber && a.sortCode === b.sortCode;

async function main() {
  console.log(APPLY ? "APPLY: writing changes" : "PREVIEW: nothing is written (add --apply to write)");
  const clinics = await prisma.clinic.findMany({ orderBy: { createdAt: "asc" } });
  console.log(`${clinics.length} clinics\n`);

  const rules = await prisma.commissionRule.findMany({ where: { active: true, basis: "percentage" } });
  const defaultRule = rules.filter((r) => r.scope === "default").sort((a, b) => b.priority - a.priority)[0];
  const clinicRule = new Map<string, number>();
  for (const r of rules.filter((r) => r.scope.startsWith("clinic:")).sort((a, b) => a.priority - b.priority)) {
    clinicRule.set(r.scope.slice("clinic:".length), r.value); // highest priority wins
  }
  const rated = new Set(
    (await prisma.commissionRate.findMany({ where: { status: "final" }, select: { clinicId: true } })).map((r) => r.clinicId),
  );

  // ── 1. First commission rates ───────────────────────────────────
  console.log("1. First commission rates (CHECK each one with finance):");
  let rates = 0;
  for (const c of clinics) {
    if (!RATED_STATUSES.has(c.status) || rated.has(c.id)) continue;
    const [rate, source] =
      clinicRule.has(c.id) ? [clinicRule.get(c.id)!, "clinic rule"]
      : c.commissionPct != null ? [c.commissionPct, "clinic's legacy rate"]
      : defaultRule ? [defaultRule.value, "default rule"]
      : [null, "none"];
    if (rate == null) {
      console.log(`   ⚠ ${label(c)}: no rate found, will become New`);
      continue;
    }
    const effectiveFrom = c.activatedAt ?? c.agreementApprovedAt ?? c.joined ?? c.createdAt;
    console.log(`   CHECK ${label(c)}: ${rate}% (${source}) from ${day(effectiveFrom)}`);
    rates++;
    if (APPLY) {
      const created = await prisma.commissionRate.create({
        data: {
          clinicId: c.id, rate, effectiveFrom, status: "final", setByEmail: ACTOR,
          reason: `Migrated from the ${source}; effective date from ${c.activatedAt ? "activation" : c.agreementApprovedAt ? "agreement approval" : "registration"}`,
        },
      });
      await audit("commission.rate.migrated", c.id, `${rate}%`, { rateId: created.id, source, effectiveFrom: effectiveFrom.toISOString() });
    }
    rated.add(c.id);
  }
  console.log(`   → ${rates} rates\n`);

  // ── 2. Old clinic rules ─────────────────────────────────────────
  const oldRules = await prisma.commissionRule.findMany({ where: { active: true, scope: { startsWith: "clinic:" } } });
  console.log(`2. Deactivate ${oldRules.length} clinic:{id} rules\n`);
  if (APPLY && oldRules.length) {
    await prisma.commissionRule.updateMany({ where: { id: { in: oldRules.map((r) => r.id) } }, data: { active: false } });
    await audit("commission.rule.deactivated", "clinic rules", `${oldRules.length} rules`, { ids: oldRules.map((r) => r.id) });
  }

  // ── 3. Statuses ─────────────────────────────────────────────────
  console.log("3. Statuses:");
  let statuses = 0;
  for (const c of clinics) {
    const toNew = c.status === "in_progress" || c.status === "pending" || (c.status === "active" && !rated.has(c.id));
    if (!toNew) continue;
    console.log(`   ${label(c)}: ${c.status} → new`);
    statuses++;
    if (APPLY) {
      await prisma.clinic.update({ where: { id: c.id }, data: { status: "new" } });
      await audit("clinic.status.migrated", c.id, "new", { from: c.status });
    }
  }
  console.log(`   → ${statuses} changes\n`);

  // ── 4. Welcome email ────────────────────────────────────────────
  const noWelcome = clinics.filter((c) => !c.welcomeQueuedAt);
  console.log(`4. Mark ${noWelcome.length} existing clinics as welcomed (no email is sent)\n`);
  if (APPLY) {
    for (const c of noWelcome) {
      await prisma.clinic.update({ where: { id: c.id }, data: { welcomeQueuedAt: c.createdAt } });
    }
  }

  // ── 5. Bank details ─────────────────────────────────────────────
  console.log("5. Bank details:");
  let filled = 0;
  for (const c of clinics) {
    const draft = bankOf(c.shopifyBankDetails);
    if (!draft || !hasBankDetails(draft)) continue;
    const stored = bankOf(c.bankDetails);
    if (!stored || !hasBankDetails(stored)) {
      console.log(`   ${label(c)}: Shopify details → bank details (${maskBank(draft)})`);
      filled++;
      if (APPLY) {
        await prisma.clinic.update({ where: { id: c.id }, data: { bankDetails: draft } });
        await audit("clinic.bank.updated", c.id, maskBank(draft), { source: "migration: Shopify draft" });
      }
    } else if (!sameBank(stored, draft)) {
      console.log(`   ⚠ ${label(c)}: differs, kept as is. Stored ${maskBank(stored)}; Shopify ${maskBank(draft)}`);
    }
  }
  console.log(`   → ${filled} filled\n`);

  // ── 6. Legacy acceptances (D10) ─────────────────────────────────
  console.log("6. Legacy \"accepted terms of service\" → Scheme Rules version 1:");
  const versions = await prisma.schemeRules.findMany({ orderBy: { publishedAt: "asc" } });
  const first = versions[0];
  const current = versions[versions.length - 1];
  if (!first) {
    console.log("   skipped: publish the first version on /scheme-rules, then run this again\n");
  } else {
    const accepted = new Set<string>();
    let cursor: string | undefined;
    for (;;) {
      const page = await prisma.webhookEvent.findMany({
        where: { topic: { in: ["customers/create", "customers/update"] }, resourceId: { not: null } },
        select: { id: true, resourceId: true, payload: true },
        orderBy: { id: "asc" },
        take: 500,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (page.length === 0) break;
      cursor = page[page.length - 1].id;
      for (const e of page) {
        const note = (e.payload as { note?: unknown } | null)?.note;
        if (typeof note === "string" && parseCustomerNote(note).acceptedTerms) accepted.add(e.resourceId!);
      }
    }
    const hasAcceptance = new Set(
      (await prisma.schemeRulesAcceptance.findMany({ select: { clinicId: true } })).map((a) => a.clinicId),
    );
    let added = 0;
    for (const c of clinics) {
      if (!c.shopifyCustomerId || !accepted.has(c.shopifyCustomerId) || hasAcceptance.has(c.id)) continue;
      const acceptedAt = c.joined ?? c.createdAt;
      console.log(`   ${label(c)}: version ${first.version} accepted ${day(acceptedAt)}`);
      added++;
      if (APPLY) {
        await prisma.schemeRulesAcceptance.create({
          data: {
            clinicId: c.id, version: first.version, acceptedAt, source: "migration",
            dedupeKey: `${c.id}:${first.version}:${acceptedAt.toISOString()}`,
          },
        });
        // Only acceptance of the current version resets the reminder clock.
        if (first.version === current.version) {
          await prisma.clinic.update({
            where: { id: c.id },
            data: { schemeRulesVersion: first.version, schemeRulesAcceptedAt: acceptedAt },
          });
        }
      }
    }
    console.log(`   → ${added} acceptances\n`);
  }

  // ── 7. Legacy fields ────────────────────────────────────────────
  if (!UNSET_LEGACY) {
    console.log("7. Legacy fields kept (add --unset-legacy once steps 1–6 are checked)");
  } else {
    console.log(`7. Unset legacy fields on every clinic: ${LEGACY_FIELDS.join(", ")}`);
    if (APPLY) {
      await prisma.$runCommandRaw({
        update: "clinics",
        updates: [{ q: {}, u: { $unset: Object.fromEntries(LEGACY_FIELDS.map((f) => [f, ""])) }, multi: true }],
      });
      await audit("clinic.legacy.unset", "clinics", LEGACY_FIELDS.join(", "));
    }
  }
  console.log(APPLY ? "\nDone." : "\nPreview only: nothing was written.");
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
