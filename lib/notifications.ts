import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

// The email job store. Code that wants an email sent adds a Notification here,
// often inside the same transaction as the change it reports, so an email is
// never queued for a change that was rolled back. The worker (lib/worker.ts)
// sends them. Each has an idempotency key, so the same email is queued once.

export type NotificationType =
  | "welcome"
  | "commission_rate_final"
  | "vat_reminder"
  | "scheme_rules_weekly";

export interface QueueInput {
  clinicId: string | null;
  type: NotificationType;
  idempotencyKey: string;
  payload?: Record<string, unknown>;
  relatedVersion?: string | null;
  scheduledAt?: Date;
}

type Db = Pick<Prisma.TransactionClient, "notification">;

const isUniqueViolation = (e: unknown) =>
  !!e && typeof e === "object" && (e as { code?: string }).code === "P2002";

/**
 * Queues an email. Returns false if one with the same key already exists.
 * Inside a transaction, the unique-key clash would abort the transaction, so
 * check first; the unique index still guards against two writers at once.
 */
export async function queueNotification(input: QueueInput, db: Db = prisma): Promise<boolean> {
  const existing = await db.notification.findUnique({
    where: { idempotencyKey: input.idempotencyKey },
    select: { id: true },
  });
  if (existing) return false;
  const when = input.scheduledAt ?? new Date();
  try {
    await db.notification.create({
      data: {
        clinicId: input.clinicId,
        type: input.type,
        idempotencyKey: input.idempotencyKey,
        payload: (input.payload ?? {}) as Prisma.InputJsonValue,
        relatedVersion: input.relatedVersion ?? null,
        scheduledAt: when,
        nextAttemptAt: when,
      },
    });
    return true;
  } catch (error) {
    if (isUniqueViolation(error)) return false;
    throw error;
  }
}

export const NOTIFICATION_LABEL: Record<string, string> = {
  welcome: "Welcome email",
  commission_rate_final: "Commission rate finalised",
  vat_reminder: "11-month VAT reminder",
  scheme_rules_weekly: "Weekly Scheme Rules reminder",
};
