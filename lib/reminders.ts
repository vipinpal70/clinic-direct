import type { Clinic } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { queueNotification } from "@/lib/notifications";
import { addMonths } from "@/lib/uk-time";

// The two reminder rules. They are deliberately separate:
//
// 1. 11-month VAT reminder (VAT-registered clinics only, decision D3): sent once,
//    11 months after the clinic's VAT details or Scheme Rules acceptance were
//    last recorded, whichever is later. Not sent if 12 months have already
//    passed: the weekly reminder covers that.
// 2. Weekly Scheme Rules reminder (all clinics): from 12 months after the
//    clinic last accepted the Scheme Rules in Shopify (or its registration, if
//    it never has), every 7 days until it accepts again.
//
// Each reminder's idempotency key names the record it was worked out from, so
// a clinic that updates gets a fresh schedule, and nothing is queued twice.
// Before sending, the worker checks the reminder is still due (isStillDue).

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** The welcome backstop only covers clinics this new, so clinics that existed
 *  before welcome emails (or before the data script ran) are never emailed. */
export const WELCOME_BACKSTOP_MS = WEEK_MS;

type ReminderClinic = Pick<
  Clinic,
  "id" | "tag" | "status" | "vatRegistered" | "vatRecordedAt" | "schemeRulesAcceptedAt" | "joined" | "createdAt"
>;

const latest = (...dates: (Date | null | undefined)[]) =>
  dates.filter((d): d is Date => d instanceof Date).sort((a, b) => b.getTime() - a.getTime())[0] ?? null;

const remindable = (c: ReminderClinic) => c.tag === "clinic" && c.status !== "inactive";

/** When the 11-month clock started, or null if the clinic doesn't get this reminder. */
export function vatReminderBase(c: ReminderClinic): Date | null {
  if (!remindable(c) || c.vatRegistered !== true) return null;
  return latest(c.vatRecordedAt, c.schemeRulesAcceptedAt) ?? c.joined ?? c.createdAt;
}

export function vatReminderDue(c: ReminderClinic, now: Date): { base: Date; dueAt: Date } | null {
  const base = vatReminderBase(c);
  if (!base) return null;
  const dueAt = addMonths(base, 11);
  if (now < dueAt || now >= addMonths(base, 12)) return null;
  return { base, dueAt };
}

/** When the 12-month clock started: the clinic's latest Scheme Rules acceptance. */
export function schemeReminderBase(c: ReminderClinic): Date | null {
  if (!remindable(c)) return null;
  return c.schemeRulesAcceptedAt ?? c.joined ?? c.createdAt;
}

export function schemeReminderDue(
  c: ReminderClinic,
  now: Date,
): { base: Date; week: number; dueAt: Date } | null {
  const base = schemeReminderBase(c);
  if (!base) return null;
  const start = addMonths(base, 12);
  if (now < start) return null;
  const week = Math.floor((now.getTime() - start.getTime()) / WEEK_MS);
  return { base, week, dueAt: new Date(start.getTime() + week * WEEK_MS) };
}

export type NextReminder = { type: "vat_reminder" | "scheme_rules_weekly"; at: Date };

/**
 * The next reminder the worker will send this clinic, after `now`, if nothing
 * changes (a new VAT record or Scheme Rules acceptance moves it). The worker
 * checks every minute, so it goes out within a minute of `at`.
 */
export function nextReminder(c: ReminderClinic, now: Date): NextReminder | null {
  const options: NextReminder[] = [];

  const vatBase = vatReminderBase(c);
  if (vatBase) {
    const dueAt = addMonths(vatBase, 11);
    if (now < dueAt) options.push({ type: "vat_reminder", at: dueAt });
  }

  const schemeBase = schemeReminderBase(c);
  if (schemeBase) {
    const start = addMonths(schemeBase, 12);
    const at =
      now < start
        ? start
        : new Date(start.getTime() + (Math.floor((now.getTime() - start.getTime()) / WEEK_MS) + 1) * WEEK_MS);
    options.push({ type: "scheme_rules_weekly", at });
  }

  return options.sort((a, b) => a.at.getTime() - b.at.getTime())[0] ?? null;
}

export const vatReminderKey =(clinicId: string, base: Date) => `vat-reminder:${clinicId}:${base.toISOString()}`;
export const schemeReminderKey = (clinicId: string, base: Date, week: number) =>
  `scheme-weekly:${clinicId}:${base.toISOString()}:${week}`;

const CLINIC_FIELDS = {
  id: true,
  tag: true,
  status: true,
  vatRegistered: true,
  vatRecordedAt: true,
  schemeRulesAcceptedAt: true,
  joined: true,
  createdAt: true,
} as const;

/** Queues every reminder that is due now. Safe to run often and from several processes. */
export async function scheduleReminders(now = new Date()): Promise<{ vat: number; scheme: number; welcome: number }> {
  const counts = { vat: 0, scheme: 0, welcome: 0 };
  const clinics = await prisma.clinic.findMany({
    where: { tag: "clinic", status: { not: "inactive" } },
    select: { ...CLINIC_FIELDS, welcomeQueuedAt: true },
  });

  for (const c of clinics) {
    const vat = vatReminderDue(c, now);
    if (vat) {
      const queued = await queueNotification({
        clinicId: c.id,
        type: "vat_reminder",
        idempotencyKey: vatReminderKey(c.id, vat.base),
        relatedVersion: vat.base.toISOString(),
        payload: { base: vat.base.toISOString() },
      });
      if (queued) counts.vat++;
    }

    const scheme = schemeReminderDue(c, now);
    if (scheme) {
      const queued = await queueNotification({
        clinicId: c.id,
        type: "scheme_rules_weekly",
        idempotencyKey: schemeReminderKey(c.id, scheme.base, scheme.week),
        payload: { base: scheme.base.toISOString(), week: scheme.week },
      });
      if (queued) counts.scheme++;
    }

    // Backstop: a welcome email that couldn't be queued at registration.
    if (!c.welcomeQueuedAt && now.getTime() - c.createdAt.getTime() < WELCOME_BACKSTOP_MS) {
      if (await queueWelcome(c.id)) counts.welcome++;
    }
  }
  return counts;
}

/** Queues a clinic's welcome email once, and marks it as queued. */
export async function queueWelcome(clinicId: string): Promise<boolean> {
  const queued = await queueNotification({
    clinicId,
    type: "welcome",
    idempotencyKey: `welcome:${clinicId}`,
  });
  await prisma.clinic.updateMany({
    where: { id: clinicId, OR: [{ welcomeQueuedAt: null }, { welcomeQueuedAt: { isSet: false } }] },
    data: { welcomeQueuedAt: new Date() },
  });
  return queued;
}

/** Re-checked just before sending, so an outdated reminder is never sent. */
export function isStillDue(
  type: string,
  payload: Record<string, unknown>,
  clinic: ReminderClinic,
  now: Date,
): boolean {
  if (type === "vat_reminder") {
    const base = vatReminderBase(clinic);
    return base !== null && base.toISOString() === payload.base && now < addMonths(base, 12);
  }
  if (type === "scheme_rules_weekly") {
    const due = schemeReminderDue(clinic, now);
    // Same clock, and not an old week left over from downtime.
    return due !== null && due.base.toISOString() === payload.base && due.week === payload.week;
  }
  return true;
}
