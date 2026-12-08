import type { CommissionRate, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

// Commission rules (decisions D5, D6, D8, D9):
// - A clinic's rate comes only from its rate history (CommissionRate): the rate
//   in force at an order's time is the latest `final` rate whose effectiveFrom
//   is at or before it. No rate in force means no commission.
// - The order time is Shopify's processed_at, falling back to created_at.
// - Commission is worked out on the order total after refunds and edits,
//   including VAT and shipping. Cancelled orders earn nothing.
// - Every linked order counts, including a clinic's own orders.

type Db = Pick<Prisma.TransactionClient, "commissionRate">;

export function computeCommission(amount: number, pct: number): number {
  return Math.round(amount * pct) / 100;
}

export function orderTime(order: { processedAt?: Date | null; shopifyCreatedAt: Date }): Date {
  return order.processedAt ?? order.shopifyCreatedAt;
}

/** What commission is worked out on: the total after refunds, never below 0. */
export function commissionBase(order: {
  status: string;
  total: number;
  currentTotal?: number | null;
}): number {
  if (order.status === "cancelled") return 0;
  return Math.max(0, order.currentTotal ?? order.total);
}

/** The finalised rate in force for a clinic at a moment, if any. */
export function rateAt(clinicId: string, at: Date, db: Db = prisma): Promise<CommissionRate | null> {
  return db.commissionRate.findFirst({
    where: { clinicId, status: "final", effectiveFrom: { lte: at } },
    orderBy: { effectiveFrom: "desc" },
  });
}

/** The next finalised rate that hasn't started yet, if any. */
export function scheduledRate(clinicId: string, now = new Date(), db: Db = prisma) {
  return db.commissionRate.findFirst({
    where: { clinicId, status: "final", effectiveFrom: { gt: now } },
    orderBy: { effectiveFrom: "asc" },
  });
}

export interface OrderCommission {
  commissionPct: number;
  commission: number;
  commissionRateId: string | null;
}

export interface CommissionOrder {
  status: string;
  total: number;
  currentTotal?: number | null;
  processedAt?: Date | null;
  shopifyCreatedAt: Date;
}

/** Rate and commission to store on an order linked to `clinicId`. */
export async function orderCommission(
  clinicId: string | null,
  order: CommissionOrder,
  db: Db = prisma,
): Promise<OrderCommission> {
  const none = { commissionPct: 0, commission: 0, commissionRateId: null };
  if (!clinicId) return none;
  const rate = await rateAt(clinicId, orderTime(order), db);
  if (!rate) return none;
  return {
    commissionPct: rate.rate,
    commission: computeCommission(commissionBase(order), rate.rate),
    commissionRateId: rate.id,
  };
}

/** The default rule's rate, used only to pre-fill the "new rate" box (D5). */
export async function suggestedRate(): Promise<number | null> {
  const rule = await prisma.commissionRule.findFirst({
    where: { scope: "default", active: true, basis: "percentage" },
    orderBy: { priority: "desc" },
  });
  return rule?.value ?? null;
}
