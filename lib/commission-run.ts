import { Prisma, type Commission } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { computeCommission, resolveCommissionPct } from "@/lib/commission";
import { displayClinicCode } from "@/lib/utils";

// Recalculates one month's commission.
//
// - Only unpaid ("payable") records with no invoice are changed, and they are
//   corrected in both directions, down to £0 when nothing is owed.
// - A clinic's month is locked once any record is approved, paid or invoiced,
//   or an invoice exists for it. Locked amounts are never changed; if they no
//   longer match the orders they are listed for review.
// - A month whose records were all cancelled stays cancelled.
// - Extra unpaid records for the same clinic and month are set to £0, so the
//   same orders can't be paid twice.
// - New records are only created for active clinics. Clinics that aren't active
//   any more still get their existing unpaid records corrected, using the
//   orders placed since they were activated.
// Every change is written to the audit log together with the change itself.

export const PERIOD = /^\d{4}-(0[1-9]|1[0-2])$/;

const MAX_ATTEMPTS = 3;
const VAT_RATE = 0.2;

export interface CommissionChange {
  clinic: string;
  /** null = a new record. */
  from: number | null;
  to: number;
  note?: string;
}

export interface CommissionReview {
  clinic: string;
  reason: string;
  saved: number | null;
  calculated: number | null;
}

export interface CommissionRunResult {
  period: string;
  checked: number;
  created: number;
  updated: number;
  /** Records lowered to £0. */
  zeroed: number;
  /** Clinics whose unpaid record was already right, or that have nothing to record. */
  unchanged: number;
  locked: number;
  failed: number;
  changes: CommissionChange[];
  review: CommissionReview[];
}

interface RunOptions {
  period: string;
  /** false = preview: work everything out, write nothing. */
  apply: boolean;
  user: { id?: string | null; email: string };
  ipAddress?: string | null;
}

type Outcome = Pick<
  CommissionRunResult,
  "created" | "updated" | "zeroed" | "unchanged" | "locked" | "changes" | "review"
>;

type Db = Prisma.TransactionClient;

const CLINIC_SELECT = {
  id: true,
  name: true,
  code: true,
  clinicCode: true,
  status: true,
  activatedAt: true,
  agreementLocked: true,
} as const;

type RunClinic = Prisma.ClinicGetPayload<{ select: typeof CLINIC_SELECT }>;

const round2 = (n: number) => Math.round(n * 100) / 100;
const differs = (a: number, b: number) => Math.abs(a - b) >= 0.005;
const sum = (rows: Commission[]) => round2(rows.reduce((total, r) => total + r.commission, 0));

export function periodRange(period: string): { start: Date; end: Date } {
  const [year, month] = period.split("-").map(Number);
  return { start: new Date(year, month - 1, 1), end: new Date(year, month, 1) };
}

/** What the clinic's orders for the month add up to. */
async function calculate(db: Db, clinic: RunClinic, start: Date, end: Date) {
  // Clinics activated or approved before activatedAt existed have no date, so
  // all their orders count. Clinics never approved earn nothing.
  const eligible =
    clinic.activatedAt !== null || clinic.status === "active" || clinic.agreementLocked;
  const from = clinic.activatedAt && clinic.activatedAt > start ? clinic.activatedAt : start;

  const orders =
    eligible && from < end
      ? await db.order.findMany({
          where: {
            clinicId: clinic.id,
            shopifyCreatedAt: { gte: from, lt: end },
            status: { notIn: ["cancelled"] },
          },
          select: { total: true },
        })
      : [];

  const gross = round2(orders.reduce((total, o) => total + o.total, 0));
  const rate = await resolveCommissionPct(clinic.id);
  const commission = computeCommission(gross, rate);
  return {
    orderCount: orders.length,
    amounts: { gross, rate, commission, vat: round2(commission * VAT_RATE) },
  };
}

async function processClinic(
  db: Db,
  clinic: RunClinic,
  { period, apply, user, ipAddress }: RunOptions,
): Promise<Outcome> {
  const outcome: Outcome = {
    created: 0,
    updated: 0,
    zeroed: 0,
    unchanged: 0,
    locked: 0,
    changes: [],
    review: [],
  };
  const label = `${displayClinicCode(clinic)} · ${clinic.name}`;
  const { start, end } = periodRange(period);

  const rows = await db.commission.findMany({
    where: { clinicId: clinic.id, period },
    orderBy: { createdAt: "asc" },
  });
  const invoice = await db.invoice.findFirst({
    where: { clinicId: clinic.id, periodStart: start, status: { not: "voided" } },
  });
  const { orderCount, amounts } = await calculate(db, clinic, start, end);

  const live = rows.filter((r) => r.status !== "cancelled");
  const isSettled = (r: Commission) => r.status !== "payable" || Boolean(r.invoiceId);

  // Locked: report a mismatch, change nothing.
  if (invoice || live.some(isSettled)) {
    outcome.locked = 1;
    const saved = live.length > 0 ? sum(live) : (invoice?.commission ?? 0);
    const extraUnpaid = live.some(isSettled) && live.some((r) => !isSettled(r));
    if (extraUnpaid) {
      outcome.review.push({
        clinic: label,
        reason:
          "Has an extra unpaid record as well as an approved, paid or invoiced one. Check it before approving it.",
        saved,
        calculated: amounts.commission,
      });
    } else if (differs(saved, amounts.commission)) {
      outcome.review.push({
        clinic: label,
        reason: "Locked, but no longer matches the orders",
        saved,
        calculated: amounts.commission,
      });
    } else if (invoice && differs(invoice.commission, saved)) {
      outcome.review.push({
        clinic: label,
        reason: `Doesn't match invoice ${invoice.number}`,
        saved,
        calculated: invoice.commission,
      });
    }
    return outcome;
  }
  // Every record was cancelled on purpose: don't bring the month back.
  if (rows.length > 0 && live.length === 0) {
    outcome.locked = 1;
    return outcome;
  }

  const audit = async (from: string, to: number) => {
    await db.auditLog.create({
      data: {
        userId: user.id ?? undefined,
        userEmail: user.email,
        action: "commission.recalculated",
        target: `${period} · ${label}`,
        prevValue: from,
        newValue: to.toFixed(2),
        ipAddress: ipAddress ?? undefined,
      },
    });
  };

  if (live.length === 0) {
    if (clinic.status !== "active" || orderCount === 0) {
      outcome.unchanged = 1;
      return outcome;
    }
    if (apply) {
      await db.commission.create({ data: { clinicId: clinic.id, period, ...amounts } });
      await audit("no record", amounts.commission);
    }
    outcome.created = 1;
    outcome.changes.push({ clinic: label, from: null, to: amounts.commission });
    return outcome;
  }

  // The oldest unpaid record holds the month; any others are duplicates.
  for (const [i, row] of live.entries()) {
    const duplicate = i > 0;
    const next = duplicate ? { gross: 0, rate: row.rate, commission: 0, vat: 0 } : amounts;
    const same =
      !differs(row.gross, next.gross) &&
      !differs(row.rate, next.rate) &&
      !differs(row.commission, next.commission) &&
      !differs(row.vat, next.vat);
    if (same) continue;

    if (apply) {
      await db.commission.update({ where: { id: row.id, status: "payable" }, data: next });
      await audit(row.commission.toFixed(2), next.commission);
    }
    if (next.commission === 0 && row.commission !== 0) outcome.zeroed++;
    else outcome.updated++;
    outcome.changes.push({
      clinic: label,
      from: row.commission,
      to: next.commission,
      ...(duplicate ? { note: "Duplicate record" } : {}),
    });
  }
  if (outcome.changes.length === 0) outcome.unchanged = 1;
  return outcome;
}

/**
 * Each clinic is its own transaction. MongoDB rejects the write if the record
 * changed after we read it (e.g. it was just approved), and we start that clinic
 * again, so an approval during the run can't be overwritten.
 */
async function applyClinic(clinic: RunClinic, options: RunOptions): Promise<Outcome> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction((tx) => processClinic(tx, clinic, options), {
        timeout: 15_000,
      });
    } catch (error) {
      // P2034: changed during the transaction. P2025: no longer unpaid.
      const code = error instanceof Error ? (error as Error & { code?: string }).code : undefined;
      const changed = code === "P2034" || code === "P2025";
      if (!changed || attempt >= MAX_ATTEMPTS) throw error;
    }
  }
}

export async function runCommission(options: RunOptions): Promise<CommissionRunResult> {
  const { period, apply } = options;
  if (!PERIOD.test(period)) throw new Error(`Invalid period: ${period}`);

  const result: CommissionRunResult = {
    period,
    checked: 0,
    created: 0,
    updated: 0,
    zeroed: 0,
    unchanged: 0,
    locked: 0,
    failed: 0,
    changes: [],
    review: [],
  };

  // Active clinics, plus any clinic that already has a record for the month.
  const records = await prisma.commission.findMany({
    where: { period },
    select: { clinicId: true, status: true, commission: true },
  });
  const recordClinicIds = [
    ...new Set(records.map((r) => r.clinicId).filter((id): id is string => Boolean(id))),
  ];
  const clinics = await prisma.clinic.findMany({
    where: { OR: [{ status: "active" }, { id: { in: recordClinicIds } }] },
    select: CLINIC_SELECT,
    orderBy: { name: "asc" },
  });

  for (const clinic of clinics) {
    result.checked++;
    try {
      const outcome = apply
        ? await applyClinic(clinic, options)
        : await processClinic(prisma, clinic, options);
      result.created += outcome.created;
      result.updated += outcome.updated;
      result.zeroed += outcome.zeroed;
      result.unchanged += outcome.unchanged;
      result.locked += outcome.locked;
      result.changes.push(...outcome.changes);
      result.review.push(...outcome.review);
    } catch (error) {
      console.error(`Commission run failed for clinic ${clinic.code} (${period}):`, error);
      result.failed++;
      result.review.push({
        clinic: `${displayClinicCode(clinic)} · ${clinic.name}`,
        reason: "Couldn't be recalculated, so nothing was changed. Try again.",
        saved: null,
        calculated: null,
      });
    }
  }

  // Unpaid records whose clinic no longer exists can't be checked.
  const known = new Set(clinics.map((c) => c.id));
  for (const r of records) {
    if (r.status === "payable" && r.commission !== 0 && !(r.clinicId && known.has(r.clinicId))) {
      result.review.push({
        clinic: "Unknown clinic",
        reason: "This unpaid record's clinic no longer exists. Check it before approving it.",
        saved: r.commission,
        calculated: null,
      });
    }
  }

  return result;
}
