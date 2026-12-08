import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { orderCommission } from "@/lib/commission";
import { ORDER_LINK_SELECT, resolveOrderLink } from "@/lib/order-link";
import { fetchOrdersForSync, shopifyConfigured } from "@/lib/shopify";
import {
  isStaleOrder,
  orderDetails,
  readClinicCode,
  type ClinicCodeRead,
  type ShopifyOrder,
} from "@/lib/shopify-transform";

// Re-checks stored orders: refreshes their details (products, quantities,
// totals, payment and shipping status) and links them to the right clinic. Used
// by "Start synchronization" (lib/order-sync-job.ts), "Sync this order" on the
// order page, and prisma/sync-orders.ts.
//
// Where the data comes from, best first:
//   1. Shopify, asking only for the fields we use (never names, emails,
//      phone numbers or addresses)
//   2. for the clinic code: the one saved when the order was last received
//   3. a stored Audit request whose Shopify signature was valid (unsigned ones
//      could be forged, so they are never used)
// Whatever isn't available is left exactly as it is.
//
// Commission is recalculated when an order's clinic changes. If only its total
// changes, it keeps the rate already saved on the order.

const BATCH = 100;
const MAX_LISTED = 200;

export interface OrderSyncChange {
  order: string;
  from: string | null;
  to: string | null;
}

export interface OrderSyncResult {
  checked: number;
  detailsUpdated: number;
  linked: number;
  moved: number;
  unlinked: number;
  /** Orders whose clinic stayed the same. */
  unchanged: number;
  manualKept: number;
  /** Checked, and the order carries no usable clinic code. */
  withoutCode: number;
  /** The order has a code, but no clinic uses it. */
  unmatchedCode: number;
  /** No source for the code, so the link was left as it was. */
  notVerified: number;
  failed: number;
  unmatchedCodes: Record<string, number>;
  /** First MAX_LISTED clinic changes; every applied one is also in the audit log. */
  changes: OrderSyncChange[];
  warnings: string[];
}

interface StartedBy {
  id?: string | null;
  email: string;
}

export interface OrderSyncOptions {
  /** false = preview: work everything out, write nothing. */
  apply: boolean;
  startedBy: StartedBy;
  onProgress?: (processed: number, total: number) => Promise<void>;
}

/** Newest trusted Audit payload per order that carries its code or details. */
async function ordersFromAudit(shopifyIds: string[]): Promise<Map<string, ShopifyOrder>> {
  const found = new Map<string, ShopifyOrder>();
  if (shopifyIds.length === 0) return found;
  const events = await prisma.webhookEvent.findMany({
    where: {
      resourceId: { in: shopifyIds },
      endpoint: { in: ["shopify", "clinic-order-data"] },
      topic: { startsWith: "orders/" },
      signatureValid: true,
    },
    orderBy: { receivedAt: "desc" },
    select: { resourceId: true, payload: true },
  });
  for (const e of events) {
    if (!e.resourceId || found.has(e.resourceId)) continue;
    if (!readClinicCode(e.payload).known) continue;
    found.set(e.resourceId, e.payload as unknown as ShopifyOrder);
  }
  return found;
}

const SYNC_SELECT = {
  ...ORDER_LINK_SELECT,
  id: true,
  number: true,
  status: true,
  total: true,
  currentTotal: true,
  processedAt: true,
  commission: true,
  commissionPct: true,
  commissionRateId: true,
  shopifyCreatedAt: true,
  shopifyUpdatedAt: true,
} as const;

interface OrderOutcome {
  order: string;
  read: ClinicCodeRead;
  from: string | null;
  link: { clinicId: string | null; clinicLink: string | null; clinicCode: string | null };
  clinicChanged: boolean;
  detailsChanged: boolean;
}

/** Work out, and optionally save, what one order should look like. */
async function syncOrder(
  id: string,
  shopify: ShopifyOrder | undefined,
  audit: ShopifyOrder | undefined,
  { apply, startedBy, label }: {
    apply: boolean;
    startedBy: StartedBy;
    label: (clinicId: string | null) => string | null;
  },
): Promise<OrderOutcome | null> {
  // Read just before deciding, so a manual link or webhook that landed while a
  // long sync was running is respected.
  const order = await prisma.order.findUnique({ where: { id }, select: SYNC_SELECT });
  if (!order) return null;

  const newest = shopify ?? audit;
  // A webhook may have saved something newer than what we fetched.
  const stale = newest ? isStaleOrder(newest, order.shopifyUpdatedAt) : false;

  const fetched = newest && !stale ? readClinicCode(newest) : null;
  const useFetched = fetched?.known && (shopify !== undefined || !order.clinicLink);
  const read: ClinicCodeRead = useFetched
    ? fetched
    : order.clinicLink
      ? { known: true, code: order.clinicCode }
      : { known: false, code: null };
  const link = await resolveOrderLink(order, read);

  // Nothing newer than what we have means nothing to refresh.
  const details = newest && !stale ? orderDetails(newest) : null;
  const detailsChanged =
    details !== null &&
    (!order.shopifyUpdatedAt ||
      (details.shopifyUpdatedAt !== undefined &&
        details.shopifyUpdatedAt.getTime() > order.shopifyUpdatedAt.getTime()));

  const from = order.clinicId ?? null;
  const clinicChanged = link.clinicId !== from;
  const outcome: OrderOutcome = {
    order: order.number,
    read,
    from,
    link,
    clinicChanged,
    detailsChanged,
  };

  const linkInfoChanged =
    link.clinicLink !== (order.clinicLink ?? null) ||
    link.clinicCode !== (order.clinicCode ?? null);
  if (!apply || (!clinicChanged && !detailsChanged && !linkInfoChanged)) return outcome;

  // Commission always follows the rate history for the order's time. Rates
  // can't be backdated, so this only changes when the clinic, total or time does.
  const commission = await orderCommission(link.clinicId, {
    status: detailsChanged ? details.status : order.status,
    total: detailsChanged ? details.total : order.total,
    currentTotal: detailsChanged ? details.currentTotal : order.currentTotal,
    processedAt: detailsChanged ? (details.processedAt ?? order.processedAt) : order.processedAt,
    shopifyCreatedAt: order.shopifyCreatedAt,
  });
  const data: Prisma.OrderUncheckedUpdateInput = {
    ...link,
    ...(detailsChanged ? { ...details, lineItems: toJson(details.lineItems) } : {}),
    ...commission,
  };
  await prisma.order.update({ where: { id }, data });

  if (clinicChanged) {
    await prisma.auditLog.create({
      data: {
        userId: startedBy.id ?? undefined,
        userEmail: startedBy.email,
        action: "order.clinic.synced",
        target: order.number,
        prevValue: label(from) ?? "not linked",
        newValue: label(link.clinicId) ?? "not linked",
      },
    });
  }
  return outcome;
}

/** undefined leaves the stored value alone. */
function toJson(value: unknown): Prisma.InputJsonValue | undefined {
  return value === undefined ? undefined : (value as Prisma.InputJsonValue);
}

async function clinicLabels() {
  const clinics = await prisma.clinic.findMany({
    select: { id: true, code: true, clinicCode: true },
  });
  const labels = new Map(clinics.map((c) => [c.id, c.clinicCode || c.code]));
  return (id: string | null) => (id ? (labels.get(id) ?? id) : null);
}

const isShopifyId = (id: string) => /^\d+$/.test(id);

export async function runOrderSync({
  apply,
  startedBy,
  onProgress,
}: OrderSyncOptions): Promise<OrderSyncResult> {
  const result: OrderSyncResult = {
    checked: 0,
    detailsUpdated: 0,
    linked: 0,
    moved: 0,
    unlinked: 0,
    unchanged: 0,
    manualKept: 0,
    withoutCode: 0,
    unmatchedCode: 0,
    notVerified: 0,
    failed: 0,
    unmatchedCodes: {},
    changes: [],
    warnings: [],
  };
  const label = await clinicLabels();

  let useShopify = shopifyConfigured();
  if (!useShopify) {
    result.warnings.push("Shopify is not configured, so only saved data was used.");
  }

  const total = await prisma.order.count();
  await onProgress?.(0, total);

  let cursor: string | undefined;
  for (;;) {
    const batch = await prisma.order.findMany({
      orderBy: { id: "asc" },
      take: BATCH,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      select: { id: true, shopifyId: true, clinicLink: true, shopifyUpdatedAt: true },
    });
    if (batch.length === 0) break;
    cursor = batch[batch.length - 1].id;

    let fromShopify = new Map<string, ShopifyOrder>();
    if (useShopify) {
      try {
        const ids = batch.map((o) => o.shopifyId).filter(isShopifyId);
        fromShopify = new Map((await fetchOrdersForSync(ids)).map((o) => [String(o.id), o]));
      } catch (error) {
        useShopify = false;
        result.warnings.push(
          `Stopped checking Shopify after ${result.checked} orders (${
            error instanceof Error ? error.message : "unknown error"
          }). The rest used saved data.`,
        );
      }
    }
    const fromAudit = await ordersFromAudit(
      batch
        .filter((o) => !fromShopify.has(o.shopifyId) && (!o.clinicLink || !o.shopifyUpdatedAt))
        .map((o) => o.shopifyId),
    );

    for (const { id, shopifyId } of batch) {
      result.checked++;
      try {
        const outcome = await syncOrder(id, fromShopify.get(shopifyId), fromAudit.get(shopifyId), {
          apply,
          startedBy,
          label,
        });
        if (!outcome) continue;
        const { read, from, link } = outcome;

        if (outcome.detailsChanged) result.detailsUpdated++;
        if (outcome.clinicChanged) {
          if (!from) result.linked++;
          else if (link.clinicId) result.moved++;
          else result.unlinked++;
          if (result.changes.length < MAX_LISTED) {
            result.changes.push({
              order: outcome.order,
              from: label(from),
              to: label(link.clinicId),
            });
          }
        } else {
          result.unchanged++;
        }

        if (link.clinicLink === "manual") result.manualKept++;
        else if (!read.known) result.notVerified++;
        else if (!link.clinicCode) result.withoutCode++;
        else if (!link.clinicId) {
          result.unmatchedCode++;
          result.unmatchedCodes[link.clinicCode] =
            (result.unmatchedCodes[link.clinicCode] ?? 0) + 1;
        }
      } catch (error) {
        result.failed++;
        console.error(
          `Order sync failed for ${shopifyId}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
    await onProgress?.(result.checked, Math.max(total, result.checked));
  }

  return result;
}

export interface SingleOrderSync {
  source: "shopify" | "audit";
  detailsChanged: boolean;
  clinicChanged: boolean;
}

/**
 * Sync one order now. Falls back to Audit only when Shopify isn't set up or no
 * longer returns the order; a Shopify error is thrown so the admin sees it.
 * Returns null when there is no data to sync from.
 */
export async function syncSingleOrder(
  order: { id: string; shopifyId: string },
  startedBy: StartedBy,
): Promise<SingleOrderSync | null> {
  const shopify =
    shopifyConfigured() && isShopifyId(order.shopifyId)
      ? (await fetchOrdersForSync([order.shopifyId])).find((o) => String(o.id) === order.shopifyId)
      : undefined;
  const audit = shopify
    ? undefined
    : (await ordersFromAudit([order.shopifyId])).get(order.shopifyId);
  if (!shopify && !audit) return null;

  const outcome = await syncOrder(order.id, shopify, audit, {
    apply: true,
    startedBy,
    label: await clinicLabels(),
  });
  return (
    outcome && {
      source: shopify ? "shopify" : "audit",
      detailsChanged: outcome.detailsChanged,
      clinicChanged: outcome.clinicChanged,
    }
  );
}
