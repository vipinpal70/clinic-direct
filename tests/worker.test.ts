import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import { db, mailFailures, sentMail } from "./support/setup";
import { ADMIN, makeClinic } from "./support/factories";
import { finaliseRate, cancelRate } from "@/lib/commission-rates";
import { queueNotification } from "@/lib/notifications";
import { nextReminder, schemeReminderDue, vatReminderDue } from "@/lib/reminders";
import { BACKOFF_MS, MAX_ATTEMPTS, retryNotification, safeError, tick } from "@/lib/worker";

const T = (iso: string) => new Date(iso);
const welcomed = { welcomeQueuedAt: T("2025-01-01T00:00:00Z") };

/** Runs a worker tick with the system clock set to `at` (reminders queue at "now"). */
async function tickAt(at: Date) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
  return tick(at);
}
afterEach(() => vi.useRealTimers());

describe("email worker", () => {
  it("sends a queued email once and records it", async () => {
    const c = await makeClinic(welcomed);
    await queueNotification({ clinicId: c.id, type: "welcome", idempotencyKey: `welcome:${c.id}` });
    const now = new Date(Date.now() + 1000);

    expect(await tick(now)).toMatchObject({ sent: 1 });
    expect(await tick(now)).toMatchObject({ sent: 0 });
    expect(sentMail).toHaveLength(1);
    expect(sentMail[0]).toMatchObject({ to: c.email, subject: expect.any(String) });
    const n = await db.notification.findFirst();
    expect(n).toMatchObject({ status: "sent", attempts: 1, lockedBy: null });
    expect(n?.providerMessageId).toMatch(/@clinic\.test/);
  });

  it("attaches the Scheme Rules PDF to the welcome email only, once per clinic", async () => {
    const c = await makeClinic(); // new clinic: the worker queues its welcome
    await finaliseRate({ clinicId: c.id, rate: 10, effectiveFrom: null }, ADMIN);
    await tick(new Date(Date.now() + 1000));
    await tick(new Date(Date.now() + 2000));
    await queueNotification({ clinicId: c.id, type: "welcome", idempotencyKey: `welcome:${c.id}` }); // repeat: ignored
    await tick(new Date(Date.now() + 3000));

    const welcome = sentMail.filter((m) => String(m.subject).startsWith("Welcome"));
    expect(welcome).toHaveLength(1);
    expect(welcome[0].attachments).toEqual([
      expect.objectContaining({ filename: "Clinic-Scheme-Rules.pdf", contentType: "application/pdf" }),
    ]);
    expect(fs.existsSync((welcome[0].attachments as { path: string }[])[0].path)).toBe(true);
    expect(String(welcome[0].text)).toContain("Scheme Rules is attached");
    expect(welcome[0].subject).toBe("Welcome to Clinic Direct – Clinic Registration Confirmed");
    expect(String(welcome[0].text)).toContain("Welcome to Clinic Direct.");
    expect(String(welcome[0].text).endsWith("Regards,\nClinic Direct")).toBe(true);
    expect(String(welcome[0].text)).not.toMatch(/bank details/i);

    const others = sentMail.filter((m) => !String(m.subject).startsWith("Welcome"));
    expect(others).toHaveLength(1); // the rate email
    expect(others[0].attachments ?? []).toHaveLength(0);
  });

  it("retries rather than sending the welcome email without its PDF", async () => {
    const c = await makeClinic(welcomed);
    await queueNotification({ clinicId: c.id, type: "welcome", idempotencyKey: `welcome:${c.id}` });
    process.env.SCHEME_RULES_PDF = "/nowhere/missing.pdf";
    try {
      expect(await tick(new Date(Date.now() + 1000))).toMatchObject({ retry: 1, sent: 0 });
    } finally {
      delete process.env.SCHEME_RULES_PDF;
    }
    expect(sentMail).toHaveLength(0);
    expect((await db.notification.findFirst())?.lastError).toMatch(/Clinic-Scheme-Rules\.pdf is missing/);
  });

  it("never queues the same email twice", async () => {
    const c = await makeClinic(welcomed);
    expect(await queueNotification({ clinicId: c.id, type: "welcome", idempotencyKey: "k1" })).toBe(true);
    expect(await queueNotification({ clinicId: c.id, type: "welcome", idempotencyKey: "k1" })).toBe(false);
    expect(await db.notification.count()).toBe(1);
  });

  it("leaves an email claimed by another worker alone until its lease runs out", async () => {
    const c = await makeClinic(welcomed);
    const now = new Date();
    await db.notification.create({
      data: {
        clinicId: c.id, type: "welcome", idempotencyKey: "leased", payload: {},
        status: "sending", nextAttemptAt: now, scheduledAt: now,
        leaseUntil: new Date(now.getTime() + 60_000), lockedBy: "other-worker", attempts: 1,
      },
    });
    expect(await tick(now)).toMatchObject({ sent: 0 });
    expect(await tick(new Date(now.getTime() + 61_000))).toMatchObject({ sent: 1 });
  });

  it("retries a failed send with backoff, then gives up", async () => {
    const c = await makeClinic(welcomed);
    await queueNotification({ clinicId: c.id, type: "welcome", idempotencyKey: "retry" });
    mailFailures.next = 100;
    let now = new Date(Date.now() + 1000);

    expect(await tick(now)).toMatchObject({ retry: 1 });
    let n = await db.notification.findFirst();
    expect(n).toMatchObject({ status: "pending", attempts: 1 });
    expect(n!.nextAttemptAt.getTime()).toBe(now.getTime() + BACKOFF_MS[0]);
    expect(n!.lastError).not.toContain("clinic@example.com"); // addresses stripped

    expect(await tick(now)).toMatchObject({ retry: 0 }); // not yet due
    for (let i = 1; i < MAX_ATTEMPTS; i++) {
      now = new Date(n!.nextAttemptAt.getTime() + 1);
      await tick(now);
      n = await db.notification.findFirst();
    }
    expect(n).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(sentMail).toHaveLength(0);

    mailFailures.next = 0;
    expect(await retryNotification(n!.id)).toBe(true);
    expect(await tick(new Date(Date.now() + 1000))).toMatchObject({ sent: 1 });
  });

  it("skips the rate email of a rate cancelled before it went out", async () => {
    const c = await makeClinic(welcomed);
    const rate = await finaliseRate({ clinicId: c.id, rate: 10, effectiveFrom: new Date(Date.now() + 86_400_000) }, ADMIN);
    // Cancelled by hand after the cancel step's own skip, to test the worker's check.
    await db.notification.updateMany({ where: {}, data: { status: "pending" } });
    await db.commissionRate.update({ where: { id: rate.id }, data: { status: "cancelled" } });
    expect(await tick(new Date(Date.now() + 1000))).toMatchObject({ skipped: 1, sent: 0 });
  });

  it("sends the rate email with the rate and UK time", async () => {
    const c = await makeClinic(welcomed);
    await finaliseRate({ clinicId: c.id, rate: 12.5, effectiveFrom: T("2027-03-01T09:00:00Z") }, ADMIN);
    await tick(new Date(Date.now() + 1000));
    expect(sentMail).toHaveLength(1);
    expect(String(sentMail[0].text)).toContain("12.5%");
    expect(String(sentMail[0].text)).toContain("1 March 2027, 09:00 GMT");
  });

  it("sends nothing for a cancelled rate", async () => {
    const c = await makeClinic(welcomed);
    const rate = await finaliseRate({ clinicId: c.id, rate: 10, effectiveFrom: new Date(Date.now() + 86_400_000) }, ADMIN);
    await cancelRate(rate.id, ADMIN);
    await tick(new Date(Date.now() + 1000));
    expect(sentMail).toHaveLength(0);
  });

  it("backstops a missed welcome email for a new clinic, but never for an old one", async () => {
    const fresh = await makeClinic(); // created now, welcome never queued
    const old = await makeClinic();
    await db.clinic.update({ where: { id: old.id }, data: { createdAt: T("2024-01-01T00:00:00Z") } });
    const result = await tick(new Date(Date.now() + 1000));
    expect(result.queued.welcome).toBe(1);
    expect(sentMail.map((m) => m.to)).toEqual([fresh.email]);
  });

  it("skips an email to a clinic that has gone", async () => {
    await queueNotification({ clinicId: "f".repeat(24), type: "welcome", idempotencyKey: "gone" });
    expect(await tick(new Date(Date.now() + 1000))).toMatchObject({ skipped: 1 });
  });

  it("keeps email addresses and long errors out of stored messages", () => {
    const msg = safeError(new Error(`Mailbox someone@example.org rejected ${"x".repeat(500)}`));
    expect(msg).not.toContain("someone@example.org");
    expect(msg.length).toBeLessThanOrEqual(300);
  });
});

describe("11-month VAT reminder (D3)", () => {
  const base = { id: "c1", tag: "clinic" as const, status: "active" as const, schemeRulesAcceptedAt: null, joined: T("2025-01-01T00:00:00Z"), createdAt: T("2025-01-01T00:00:00Z") };
  const vatClinic = { ...base, vatRegistered: true, vatRecordedAt: T("2026-01-15T10:00:00Z") };

  it("is due from 11 months after VAT was recorded, until 12 months", () => {
    expect(vatReminderDue(vatClinic, T("2026-12-15T09:59:00Z"))).toBeNull();
    expect(vatReminderDue(vatClinic, T("2026-12-15T10:00:00Z"))).toMatchObject({ base: vatClinic.vatRecordedAt });
    expect(vatReminderDue(vatClinic, T("2027-01-15T10:00:00Z"))).toBeNull();
  });

  it("is only for VAT-registered clinics", () => {
    expect(vatReminderDue({ ...vatClinic, vatRegistered: false }, T("2026-12-20T00:00:00Z"))).toBeNull();
    expect(vatReminderDue({ ...vatClinic, vatRegistered: null }, T("2026-12-20T00:00:00Z"))).toBeNull();
  });

  it("restarts from a later Scheme Rules acceptance", () => {
    const c = { ...vatClinic, schemeRulesAcceptedAt: T("2026-06-01T00:00:00Z") };
    expect(vatReminderDue(c, T("2026-12-20T00:00:00Z"))).toBeNull();
    expect(vatReminderDue(c, T("2027-05-01T00:00:00Z"))).toMatchObject({ base: c.schemeRulesAcceptedAt });
  });

  it("is queued once by the worker and not sent if VAT was updated meanwhile", async () => {
    const c = await makeClinic({ ...welcomed, status: "active", vatRegistered: true, vatNumber: "GB123456789", vatRecordedAt: T("2025-12-01T00:00:00Z") });
    const now = T("2026-11-02T00:00:00Z");
    expect((await tickAt(now)).queued.vat).toBe(1);
    expect((await tickAt(now)).queued.vat).toBe(0);
    expect(sentMail.filter((m) => String(m.subject).match(/VAT/i))).toHaveLength(1);

    // A fresh reminder later, then VAT updated before it goes out: skipped.
    await db.clinic.update({ where: { id: c.id }, data: { vatRecordedAt: T("2026-01-01T00:00:00Z") } });
    const later = T("2026-12-02T00:00:00Z");
    await db.notification.create({
      data: { clinicId: c.id, type: "vat_reminder", idempotencyKey: "stale", payload: { base: "2025-12-01T00:00:00.000Z" }, nextAttemptAt: later, scheduledAt: later },
    });
    await db.clinic.update({ where: { id: c.id }, data: { vatRecordedAt: T("2026-11-30T00:00:00Z") } });
    expect(await tickAt(later)).toMatchObject({ skipped: 1 });
  });
});

describe("next reminder (Reminders page)", () => {
  const clinic = {
    id: "c1", tag: "clinic" as const, status: "active" as const,
    vatRegistered: true, vatRecordedAt: T("2026-01-15T10:00:00Z"),
    schemeRulesAcceptedAt: T("2026-01-15T10:00:00Z"),
    joined: T("2026-01-01T00:00:00Z"), createdAt: T("2026-01-01T00:00:00Z"),
  };

  it("is the 11-month VAT reminder for a VAT-registered clinic", () => {
    expect(nextReminder(clinic, T("2026-03-01T00:00:00Z"))).toEqual({ type: "vat_reminder", at: T("2026-12-15T10:00:00Z") });
  });

  it("is the first weekly Scheme Rules reminder after the VAT reminder has gone", () => {
    expect(nextReminder(clinic, T("2026-12-20T00:00:00Z"))).toEqual({ type: "scheme_rules_weekly", at: T("2027-01-15T10:00:00Z") });
  });

  it("is next week's reminder once weekly reminders have started", () => {
    expect(nextReminder(clinic, T("2027-01-16T00:00:00Z"))?.at).toEqual(T("2027-01-22T10:00:00Z"));
  });

  it("skips the VAT reminder for a clinic that isn't VAT registered", () => {
    expect(nextReminder({ ...clinic, vatRegistered: false }, T("2026-03-01T00:00:00Z"))?.type).toBe("scheme_rules_weekly");
  });

  it("is nothing for an inactive clinic", () => {
    expect(nextReminder({ ...clinic, status: "inactive" }, T("2026-03-01T00:00:00Z"))).toBeNull();
  });
});

describe("weekly Scheme Rules reminder", () => {
  const c = { id: "c1", tag: "clinic" as const, status: "active" as const, vatRegistered: null, vatRecordedAt: null, schemeRulesAcceptedAt: T("2025-03-01T12:00:00Z"), joined: T("2025-01-01T00:00:00Z"), createdAt: T("2025-01-01T00:00:00Z") };

  it("starts 12 months after the last acceptance and repeats weekly", () => {
    expect(schemeReminderDue(c, T("2026-03-01T11:59:00Z"))).toBeNull();
    expect(schemeReminderDue(c, T("2026-03-01T12:00:00Z"))).toMatchObject({ week: 0 });
    expect(schemeReminderDue(c, T("2026-03-08T11:59:00Z"))).toMatchObject({ week: 0 });
    expect(schemeReminderDue(c, T("2026-03-08T12:00:00Z"))).toMatchObject({ week: 1 });
  });

  it("falls back to the registration date when nothing was accepted", () => {
    expect(schemeReminderDue({ ...c, schemeRulesAcceptedAt: null }, T("2026-01-01T00:00:00Z"))).toMatchObject({ week: 0 });
  });

  it("is not sent to inactive clinics or patients", () => {
    expect(schemeReminderDue({ ...c, status: "inactive" }, T("2027-01-01T00:00:00Z"))).toBeNull();
    expect(schemeReminderDue({ ...c, tag: "client" }, T("2027-01-01T00:00:00Z"))).toBeNull();
  });

  it("is sent once a week, and stops once the current version is accepted", async () => {
    const clinic = await makeClinic({ ...welcomed, status: "active", schemeRulesVersion: "1", schemeRulesAcceptedAt: T("2025-03-01T12:00:00Z") });
    const week0 = T("2026-03-02T00:00:00Z");
    await tickAt(week0);
    await tickAt(new Date(week0.getTime() + 3600_000));
    await tickAt(T("2026-03-09T00:00:00Z"));
    expect(sentMail).toHaveLength(2);

    await db.clinic.update({ where: { id: clinic.id }, data: { schemeRulesAcceptedAt: T("2026-03-10T00:00:00Z") } });
    await tickAt(T("2026-03-16T00:00:00Z"));
    expect(sentMail).toHaveLength(2);
  });

  it("starts 12 months after registration for a clinic that never accepted", async () => {
    await makeClinic({ ...welcomed, status: "active", joined: T("2025-03-01T00:00:00Z"), createdAt: T("2025-03-01T00:00:00Z") });
    expect((await tickAt(T("2026-02-28T00:00:00Z"))).queued.scheme).toBe(0);
    expect((await tickAt(T("2026-03-02T00:00:00Z"))).queued.scheme).toBe(1);
  });
});
