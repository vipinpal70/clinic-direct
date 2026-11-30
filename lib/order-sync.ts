import { prisma } from "@/lib/prisma";
import { commissionForLink, ORDER_LINK_SELECT, resolveOrderLink } from "@/lib/order-link";
import { fetchOrderCodeFields, shopifyConfigured } from "@/lib/shopify";
import { readClinicCode, type ClinicCodeRead } from "@/lib/shopify-transform";

// Re-checks every stored order against the clinics we have. Used by the "Start
// synchronization" button (lib/order-sync-job.ts) and prisma/sync-orders.ts.
//
// Where an order's code comes from, best first:
//   1. Shopify, asking only for the fields that carry the code
//   2. the code saved on the order when it was last received
//   3. a stored Audit request whose Shopify signature was valid (unsigned ones
//      could be forged, so they are never used)
// If none is available the order is left exactly as it is ("not verified").
// Commission is only recalculated on orders whose clinic changes.

const BATCH = 100;
const MAX_LISTED = 200;

export interface OrderSyncChange {
  order: string;
  from: string | null;
  to: string | null;
}

export interface OrderSyncResult {
  checked: number;
  linked: number;
  moved: number;
  unlinked: number;
  unchanged: number;
  manualKept: number;
  /** Checked, and the order carries no usable clinic code. */
  withoutCode: number;
  /** The order has a code, but no clinic uses it. */
  unmatchedCode: number;
  /** No source for the code, so the order was left as it was. */
  notVerified: number;
  failed: number;
  unmatchedCodes: Record<string, number>;
  /** First MAX_LISTED changes; every applied change is also in the audit log. */
  changes: OrderSyncChange[];
  warnings: string[];
}

export interface OrderSyncOptions {
  /** false = preview: work everything out, write nothing. */
  apply: boolean;
  startedBy: { id?: string | null; email: string };
  onProgress?: (processed: number, total: number) => Promise<void>;
}

const UNKNOWN: ClinicCodeRead = { known: false, code: null };

/** Newest trusted Audit payload per order that actually carries code fields. */
async function codesFromAudit(shopifyIds: string[]): Promise<Map<string, ClinicCodeRead>> {
  const found = new Map<string, ClinicCodeRead>();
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
    const read = readClinicCode(e.payload);
    if (read.known) found.set(e.resourceId, read);
  }
  return found;
}

export async function runOrderSync({
  apply,
  startedBy,
  onProgress,
}: OrderSyncOptions): Promise<OrderSyncResult> {
  const result: OrderSyncResult = {
    checked: 0,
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

  const clinics = await prisma.clinic.findMany({
    select: { id: true, code: true, clinicCode: true },
  });
  const labels = new Map(clinics.map((c) => [c.id, c.clinicCode || c.code]));
  const label = (id: string | null) => (id ? (labels.get(id) ?? id) : null);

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
      select: { id: true, shopifyId: true, clinicLink: true },
    });
    if (batch.length === 0) break;
    cursor = batch[batch.length - 1].id;

    let fromShopify = new Map<string, ClinicCodeRead>();
    if (useShopify) {
      try {
        const ids = batch.map((o) => o.shopifyId).filter((id) => /^\d+$/.test(id));
        fromShopify = new Map(
          (await fetchOrderCodeFields(ids)).map((o) => [String(o.id), readClinicCode(o)]),
        );
      } catch (error) {
        useShopify = false;
        result.warnings.push(
          `Stopped checking Shopify after ${result.checked} orders (${
            error instanceof Error ? error.message : "unknown error"
          }). The rest used saved data.`,
        );
      }
    }
    const fromAudit = await codesFromAudit(
      batch
        .filter((o) => !o.clinicLink && !fromShopify.get(o.shopifyId)?.known)
        .map((o) => o.shopifyId),
    );

    for (const { id, shopifyId } of batch) {
      result.checked++;
      try {
        // Re-read just before deciding, so a manual link or webhook that landed
        // while this was running is respected.
        const order = await prisma.order.findUnique({
          where: { id },
          select: { ...ORDER_LINK_SELECT, number: true, total: true, shopifyCreatedAt: true },
        });
        if (!order) continue;

        const shopify = fromShopify.get(shopifyId);
        const read: ClinicCodeRead = shopify?.known
          ? shopify
          : order.clinicLink
            ? { known: true, code: order.clinicCode }
            : (fromAudit.get(shopifyId) ?? UNKNOWN);

        const next = await resolveOrderLink(order, read);
        const before = order.clinicId ?? null;
        const clinicChanged = next.clinicId !== before;

        if (clinicChanged) {
          if (!before) result.linked++;
          else if (next.clinicId) result.moved++;
          else result.unlinked++;
          if (result.changes.length < MAX_LISTED) {
            result.changes.push({ order: order.number, from: label(before), to: label(next.clinicId) });
          }
        } else {
          result.unchanged++;
        }
        if (next.clinicLink === "manual") result.manualKept++;
        else if (!read.known) result.notVerified++;
        else if (!next.clinicCode) result.withoutCode++;
        else if (!next.clinicId) {
          result.unmatchedCode++;
          result.unmatchedCodes[next.clinicCode] = (result.unmatchedCodes[next.clinicCode] ?? 0) + 1;
        }

        if (!apply) continue;
        if (
          !clinicChanged &&
          next.clinicLink === (order.clinicLink ?? null) &&
          next.clinicCode === (order.clinicCode ?? null)
        ) {
          continue;
        }

        await prisma.order.update({
          where: { id },
          data: {
            ...next,
            ...(clinicChanged
              ? await commissionForLink(next.clinicId, order.total, order.shopifyCreatedAt)
              : {}),
          },
        });
        if (clinicChanged) {
          await prisma.auditLog.create({
            data: {
              userId: startedBy.id ?? undefined,
              userEmail: startedBy.email,
              action: "order.clinic.synced",
              target: order.number,
              prevValue: label(before) ?? "not linked",
              newValue: label(next.clinicId) ?? "not linked",
            },
          });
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
