import crypto from "crypto";
import fs from "fs";
import type { Notification } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { transporter } from "@/lib/mailer";
import {
  commissionRateEmail,
  schemeRulesReminderEmail,
  vatReminderEmail,
  welcomeEmail,
  type Email,
} from "@/lib/email-templates";
import { isStillDue, scheduleReminders } from "@/lib/reminders";
import { currentSchemeRules } from "@/lib/scheme-rules";
import { hasBankDetails } from "@/lib/bank-details";

// The background worker's work, one tick at a time (scripts/worker.ts runs it
// every minute). A tick queues due reminders, then sends due emails.
//
// - Claiming is atomic: a notification is claimed in a transaction, so two
//   workers can't take the same one (MongoDB rejects the second write).
// - A claim holds a lease. If a worker dies mid-send, the lease expires and the
//   email is retried, so delivery is at-least-once.
// - Failures retry with backoff, then stop as "failed".

const LEASE_MS = 5 * 60 * 1000;
export const BACKOFF_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 60 * 60_000, 12 * 60 * 60_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length + 1;
const BATCH = 50;

export const WORKER_ID = `${process.pid}-${crypto.randomBytes(4).toString("hex")}`;

/** Error text that may be stored: no email addresses, short. */
export function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[^\s<>@]+@[^\s<>@]+/g, "[email]").slice(0, 300);
}

async function claimNext(now: Date, workerId: string): Promise<Notification | null> {
  try {
    return await prisma.$transaction(async (tx) => {
      const next = await tx.notification.findFirst({
        where: {
          status: { in: ["pending", "sending"] },
          nextAttemptAt: { lte: now },
          OR: [{ leaseUntil: null }, { leaseUntil: { isSet: false } }, { leaseUntil: { lt: now } }],
        },
        orderBy: { nextAttemptAt: "asc" },
      });
      if (!next) return null;
      return tx.notification.update({
        where: { id: next.id, status: next.status },
        data: {
          status: "sending",
          leaseUntil: new Date(now.getTime() + LEASE_MS),
          lockedBy: workerId,
          attempts: { increment: 1 },
        },
      });
    });
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === "P2034" || code === "P2025") return null; // another worker took it
    throw error;
  }
}

/** Builds the email, or a reason to skip it. */
async function compose(n: Notification, now: Date): Promise<{ to: string; email: Email } | { skip: string }> {
  const clinic = n.clinicId ? await prisma.clinic.findUnique({ where: { id: n.clinicId } }) : null;
  if (!clinic || clinic.tag !== "clinic") return { skip: "Clinic no longer exists" };
  if (!clinic.email) return { skip: "Clinic has no email address" };
  const payload = (n.payload ?? {}) as Record<string, unknown>;
  if (!isStillDue(n.type, payload, clinic, now)) return { skip: "No longer due" };

  switch (n.type) {
    case "welcome":
      return {
        to: clinic.email,
        email: welcomeEmail(clinic, {
          schemeRulesVersion: clinic.schemeRulesVersion,
          bankDetailsMissing: !isCompleteBank(clinic.bankDetails),
        }),
      };
    case "commission_rate_final": {
      const rate = n.relatedVersion
        ? await prisma.commissionRate.findUnique({ where: { id: n.relatedVersion } })
        : null;
      if (!rate || rate.status !== "final") return { skip: "Rate was cancelled" };
      return {
        to: clinic.email,
        email: commissionRateEmail(clinic, {
          rate: rate.rate,
          effectiveFromUk: String(payload.effectiveFromUk),
          revised: Boolean(payload.revised),
        }),
      };
    }
    case "vat_reminder": {
      const rules = await currentSchemeRules();
      return {
        to: clinic.email,
        email: vatReminderEmail(clinic, {
          schemeRulesVersion: rules?.version ?? null,
          schemeRulesUrl: rules?.documentUrl ?? null,
        }),
      };
    }
    case "scheme_rules_weekly": {
      const rules = await currentSchemeRules();
      if (!rules) return { skip: "No Scheme Rules published" };
      return {
        to: clinic.email,
        email: schemeRulesReminderEmail(clinic, {
          schemeRulesVersion: rules.version,
          schemeRulesUrl: rules.documentUrl,
        }),
      };
    }
    default:
      return { skip: `Unknown email type ${n.type}` };
  }
}

function isCompleteBank(b: { accountHolderName: string; bankName: string; accountNumber: string; sortCode: string } | null) {
  return Boolean(b && hasBankDetails(b) && b.accountHolderName && b.bankName && b.accountNumber && b.sortCode);
}

async function deliver(n: Notification, now: Date): Promise<"sent" | "skipped" | "retry" | "failed"> {
  const finish = (data: Record<string, unknown>) =>
    prisma.notification.update({
      where: { id: n.id, lockedBy: n.lockedBy },
      data: { ...data, leaseUntil: null, lockedBy: null },
    });
  try {
    const composed = await compose(n, now);
    if ("skip" in composed) {
      await finish({ status: "skipped", lastError: composed.skip });
      return "skipped";
    }
    // Never send without the attachment: retry (and show as failed) instead.
    for (const a of composed.email.attachments ?? []) {
      if (!fs.existsSync(a.path)) throw new Error(`Attachment ${a.filename} is missing on the server`);
    }
    const info = await transporter.sendMail({
      from: process.env.MAIL_FROM,
      to: composed.to,
      subject: composed.email.subject,
      text: composed.email.text,
      html: composed.email.html,
      attachments: composed.email.attachments,
    });
    await finish({
      status: "sent",
      sentAt: new Date(),
      providerMessageId: typeof info?.messageId === "string" ? info.messageId : null,
      lastError: null,
    });
    return "sent";
  } catch (error) {
    const giveUp = n.attempts >= MAX_ATTEMPTS;
    await finish({
      status: giveUp ? "failed" : "pending",
      nextAttemptAt: new Date(now.getTime() + BACKOFF_MS[Math.min(n.attempts - 1, BACKOFF_MS.length - 1)]),
      lastError: safeError(error),
    }).catch(() => undefined);
    return giveUp ? "failed" : "retry";
  }
}

export interface TickResult {
  queued: { vat: number; scheme: number; welcome: number };
  sent: number;
  skipped: number;
  retry: number;
  failed: number;
}

export async function tick(now = new Date(), workerId = WORKER_ID): Promise<TickResult> {
  const result: TickResult = { queued: await scheduleReminders(now), sent: 0, skipped: 0, retry: 0, failed: 0 };
  for (let i = 0; i < BATCH; i++) {
    const n = await claimNext(now, workerId);
    if (!n) break;
    result[await deliver(n, now)]++;
  }
  return result;
}

/** Puts a failed email back in the queue (admin "Retry"). */
export async function retryNotification(id: string): Promise<boolean> {
  const { count } = await prisma.notification.updateMany({
    where: { id, status: "failed" },
    data: { status: "pending", attempts: 0, nextAttemptAt: new Date(), lastError: null },
  });
  return count === 1;
}
