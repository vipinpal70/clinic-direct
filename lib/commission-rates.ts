import { prisma } from "@/lib/prisma";
import { rateAt } from "@/lib/commission";
import { queueNotification } from "@/lib/notifications";
import { formatUk } from "@/lib/uk-time";

// Setting and cancelling commission rates (Admin and Finance only; the API
// checks roles). See lib/commission.ts for how rates are applied.

/** A rate set "now" may be up to this far in the past by the time it is saved. */
const NOW_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_RATE = 100;

export class RateError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

interface Actor {
  id: string;
  email: string;
}

export interface FinaliseInput {
  clinicId: string;
  rate: number;
  /** null = effective immediately. */
  effectiveFrom: Date | null;
  reason?: string | null;
}

/**
 * Finalises a new rate. In one transaction: checks the rules, adds the rate,
 * activates a new clinic, writes the audit log and queues the clinic's email.
 * A rate can't start in the past (decision D4), so this never changes
 * commission on orders already placed.
 */
export async function finaliseRate(input: FinaliseInput, actor: Actor, now = new Date()) {
  const rate = Math.round(input.rate * 100) / 100;
  if (!Number.isFinite(rate) || rate <= 0 || rate > MAX_RATE) {
    throw new RateError("Enter a rate above 0% and no more than 100%.");
  }
  const effectiveFrom = input.effectiveFrom ?? now;
  if (effectiveFrom.getTime() < now.getTime() - NOW_TOLERANCE_MS) {
    throw new RateError("The effective time can't be in the past. Choose now or a later time.");
  }
  const reason = input.reason?.trim().slice(0, 500) || null;

  return prisma.$transaction(async (tx) => {
    const clinic = await tx.clinic.findUnique({ where: { id: input.clinicId } });
    if (!clinic || clinic.tag === "client") throw new RateError("Clinic not found", 404);
    if (!clinic.email) throw new RateError("This clinic has no email address, so it can't be told about its rate.");

    const clash = await tx.commissionRate.findFirst({
      where: { clinicId: clinic.id, status: "final", effectiveFrom },
    });
    if (clash) throw new RateError("This clinic already has a rate starting at exactly that time.", 409);

    const previous = await rateAt(clinic.id, effectiveFrom, tx);
    const created = await tx.commissionRate.create({
      data: {
        clinicId: clinic.id,
        rate,
        scope: "all",
        effectiveFrom,
        previousRate: previous?.rate ?? null,
        reason,
        setById: actor.id,
        setByEmail: actor.email,
      },
    });

    if (clinic.status === "new" || clinic.status === "in_progress" || clinic.status === "pending") {
      await tx.clinic.update({ where: { id: clinic.id }, data: { status: "active" } });
    }

    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userEmail: actor.email,
        action: "commission.rate.finalised",
        target: `${clinic.clinicCode ?? clinic.code} · ${clinic.name}`,
        prevValue: previous ? `${previous.rate}%` : "none",
        newValue: `${rate}% from ${effectiveFrom.toISOString()}${reason ? ` · ${reason}` : ""}`,
      },
    });

    await queueNotification(
      {
        clinicId: clinic.id,
        type: "commission_rate_final",
        idempotencyKey: `commission-final:${created.id}`,
        relatedVersion: created.id,
        payload: {
          rate,
          effectiveFrom: effectiveFrom.toISOString(),
          effectiveFromUk: formatUk(effectiveFrom),
          revised: previous !== null,
        },
      },
      tx,
    );
    return created;
  });
}

/** Cancels a rate that hasn't started yet. Rates already in force can't be cancelled. */
export async function cancelRate(rateId: string, actor: Actor, now = new Date()) {
  return prisma.$transaction(async (tx) => {
    const rate = await tx.commissionRate.findUnique({ where: { id: rateId } });
    if (!rate || rate.status !== "final") throw new RateError("Rate not found", 404);
    if (rate.effectiveFrom.getTime() <= now.getTime()) {
      throw new RateError("This rate is already in force, so it can't be cancelled. Set a new rate instead.", 409);
    }
    const updated = await tx.commissionRate.update({
      where: { id: rate.id, status: "final" },
      data: { status: "cancelled", cancelledAt: now, cancelledByEmail: actor.email },
    });
    // A clinic left with no rate at all goes back to New (it needs one set).
    const remaining = await tx.commissionRate.count({ where: { clinicId: rate.clinicId, status: "final" } });
    if (remaining === 0) {
      await tx.clinic.updateMany({ where: { id: rate.clinicId, status: "active" }, data: { status: "new" } });
    }
    // Its email may not have gone yet: don't announce a cancelled rate.
    await tx.notification.updateMany({
      where: { idempotencyKey: `commission-final:${rate.id}`, status: "pending" },
      data: { status: "skipped", lastError: "Rate cancelled before sending" },
    });
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userEmail: actor.email,
        action: "commission.rate.cancelled",
        target: rate.clinicId,
        prevValue: `${rate.rate}% from ${rate.effectiveFrom.toISOString()}`,
        newValue: "cancelled",
      },
    });
    return updated;
  });
}
