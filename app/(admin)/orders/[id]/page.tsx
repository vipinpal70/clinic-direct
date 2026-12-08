import type { ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { PageBody, PageHeader } from "@/components/shared/page-header";
import { SectionCard } from "@/components/shared/section-card";
import { StatCard } from "@/components/shared/stat-card";
import { StatusPill } from "@/components/shared/status-pill";
import { Button } from "@/components/ui/button";
import { orderTime, rateAt } from "@/lib/commission";
import {
  humanise,
  lineTotal,
  linkLabel,
  money,
  ORDER_STATUS_TONE,
  parseLineItems,
  unitCount,
} from "@/lib/order-display";
import { prisma } from "@/lib/prisma";
import { isAdminRole } from "@/lib/roles";
import { getSessionFromCookies } from "@/lib/session";
import { dateFmt, displayClinicCode, timeFmt } from "@/lib/utils";
import { LinkClinicDialog, type ClinicOption } from "../link-clinic-dialog";
import { SyncOrderButton } from "./sync-order-button";

export const metadata = { title: "Order" };
export const dynamic = "force-dynamic";

const OBJECT_ID = /^[a-f0-9]{24}$/i;

const when = (d: Date | null) => (d ? `${dateFmt(d)}, ${timeFmt(d)}` : "—");

export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!OBJECT_ID.test(id)) notFound();

  const [order, session] = await Promise.all([
    prisma.order.findUnique({
      where: { id },
      // Only what the page shows: never the old customer name / email fields.
      omit: { customerName: true, customerEmail: true, customerKey: true },
      include: {
        clinic: {
          select: {
            id: true,
            name: true,
            code: true,
            clinicCode: true,
            status: true,
          },
        },
      },
    }),
    getSessionFromCookies(),
  ]);
  if (!order) notFound();

  const canEdit = isAdminRole(session?.user.role);
  const linkedByOrder = order.clinicLink === "payload" && Boolean(order.clinicId);
  const clinicOptions: ClinicOption[] =
    canEdit && !linkedByOrder
      ? (
          await prisma.clinic.findMany({
            select: { id: true, name: true, code: true, clinicCode: true, tag: true },
            orderBy: { name: "asc" },
          })
        )
          .filter((c) => c.tag !== "client")
          .map((c) => ({ id: c.id, name: c.name, code: displayClinicCode(c) ?? c.code }))
      : [];

  const items = parseLineItems(order.lineItems);
  const units = items.length > 0 ? unitCount(items) : order.items;
  const cur = order.currency;
  const synced = order.shopifyUpdatedAt !== null;
  const link = linkLabel(order);

  const store = process.env.SHOPIFY_STORE_URL?.replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const shopifyUrl =
    store && /^\d+$/.test(order.shopifyId)
      ? `https://${store}/admin/orders/${order.shopifyId}`
      : null;

  let commissionNote: string | null = null;
  if (!order.clinic) commissionNote = "No commission, because the order isn't linked to a clinic.";
  else if (order.status === "cancelled") commissionNote = "No commission, because the order was cancelled.";
  else if (order.commissionPct === 0) {
    const firstRate = await prisma.commissionRate.findFirst({
      where: { clinicId: order.clinic.id, status: "final" },
      orderBy: { effectiveFrom: "asc" },
    });
    const inForce = await rateAt(order.clinic.id, orderTime(order));
    commissionNote = inForce
      ? "No commission was worked out yet. Sync this order to update it."
      : firstRate
        ? `No commission: the order was placed before the clinic's first rate took effect on ${when(firstRate.effectiveFrom)}.`
        : "No commission: the clinic has no finalised commission rate yet.";
  } else if (order.currentTotal !== null && order.currentTotal !== order.total) {
    commissionNote = `Worked out on the total after refunds or edits (${money(order.currentTotal, order.currency)}).`;
  }

  return (
    <>
      <PageHeader
        title={`Order ${order.number}`}
        description={`Placed ${when(orderTime(order))}`}
        actions={
          <>
            <Button variant="outline" size="sm" asChild>
              <Link href="/orders">
                <ArrowLeft className="h-4 w-4" />
                All orders
              </Link>
            </Button>
            {shopifyUrl && (
              <Button variant="outline" size="sm" asChild>
                <a href={shopifyUrl} target="_blank" rel="noopener noreferrer">
                  <ExternalLink className="h-4 w-4" />
                  Open in Shopify
                </a>
              </Button>
            )}
            {canEdit && <SyncOrderButton orderId={order.id} />}
          </>
        }
      />
      <PageBody>
        {!synced && (
          <p className="rounded-md bg-warning/15 px-4 py-3 text-sm text-warning-foreground">
            Some details haven&apos;t been loaded for this order yet.{" "}
            {canEdit ? "Click Sync this order to load them." : "An admin can sync it."}
          </p>
        )}

        <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
          <StatCard
            label="Total"
            value={money(order.total, cur)}
            hint={
              order.currentTotal !== null && order.currentTotal !== order.total
                ? `${money(order.currentTotal, cur)} after changes`
                : undefined
            }
          />
          <StatCard
            label="Quantity"
            value={units}
            hint={
              items.length > 0
                ? `${items.length} product${items.length === 1 ? "" : "s"}`
                : undefined
            }
          />
          <StatCard
            label="Order status"
            value={
              <StatusPill tone={ORDER_STATUS_TONE[order.status] ?? "muted"}>
                {order.status}
              </StatusPill>
            }
          />
          <StatCard
            label="Commission"
            value={money(order.commission, cur)}
            hint={`${order.commissionPct}% rate`}
          />
        </div>

        <SectionCard title="Products">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="px-5 py-2.5 font-medium">Product</th>
                  <th className="py-2.5 pr-4 font-medium">SKU</th>
                  <th className="py-2.5 pr-4 font-medium">Product ID</th>
                  <th className="py-2.5 pr-4 text-right font-medium">Price</th>
                  <th className="py-2.5 pr-4 text-right font-medium">Quantity</th>
                  <th className="py-2.5 pr-4 text-right font-medium">Discount</th>
                  <th className="py-2.5 pr-5 text-right font-medium">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {items.length === 0 && (
                  <tr>
                    <td
                      colSpan={7}
                      className="py-12 text-center text-sm text-muted-foreground"
                    >
                      No products are saved for this order.
                    </td>
                  </tr>
                )}
                {items.map((item, i) => (
                  <tr key={`${item.variantId ?? item.sku}-${i}`}>
                    <td className="min-w-[180px] px-5 py-3">
                      <div className="font-medium">{item.title}</div>
                      {item.variantTitle && (
                        <div className="text-xs text-muted-foreground">{item.variantTitle}</div>
                      )}
                    </td>
                    <td className="py-3 pr-4 font-mono text-xs">{item.sku || "—"}</td>
                    <td className="py-3 pr-4 font-mono text-xs">{item.productId ?? "—"}</td>
                    <td className="py-3 pr-4 text-right tabular-nums">
                      {money(Number(item.price), cur)}
                    </td>
                    <td className="py-3 pr-4 text-right tabular-nums">
                      {item.quantity}
                      {item.currentQuantity !== null &&
                        item.currentQuantity !== item.quantity && (
                          <div className="text-xs text-muted-foreground">
                            {item.currentQuantity} after changes
                          </div>
                        )}
                    </td>
                    <td className="py-3 pr-4 text-right tabular-nums text-muted-foreground">
                      {!synced ? "—" : item.discount > 0 ? money(-item.discount, cur) : money(0, cur)}
                    </td>
                    <td className="py-3 pr-5 text-right font-medium tabular-nums">
                      {synced ? money(lineTotal(item), cur) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </SectionCard>

        <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-3">
          <SectionCard title="Payment summary">
            <dl className="space-y-2.5 p-5 text-sm">
              <Row label="Subtotal (after discount)">{money(order.subtotal, cur)}</Row>
              <Row label="Discount given">{money(order.discountTotal, cur)}</Row>
              <Row label="Shipping">{money(order.shippingTotal, cur)}</Row>
              <Row label={order.taxesIncluded ? "VAT (included in prices)" : "VAT"}>
                {money(order.taxTotal, cur)}
              </Row>
              <Row label="Total" strong>
                {money(order.total, cur)}
              </Row>
              {order.currentTotal !== null && order.currentTotal !== order.total && (
                <Row label="Total after refunds or edits">{money(order.currentTotal, cur)}</Row>
              )}
            </dl>
          </SectionCard>

          <SectionCard
            title="Clinic and commission"
            actions={
              canEdit && !linkedByOrder ? (
                <LinkClinicDialog
                  orderId={order.id}
                  orderNumber={order.number}
                  orderCode={order.clinicId ? null : order.clinicCode}
                  currentClinicId={order.clinicId}
                  isManual={order.clinicLink === "manual"}
                  clinics={clinicOptions}
                />
              ) : undefined
            }
          >
            <dl className="space-y-2.5 p-5 text-sm">
              <Row label="Clinic">
                {order.clinic ? (
                  <Link
                    href={`/clinics/${order.clinic.id}`}
                    className="text-primary underline-offset-4 hover:underline"
                  >
                    {order.clinic.name}
                  </Link>
                ) : (
                  "Not linked"
                )}
              </Row>
              <Row label="Clinic code">{displayClinicCode(order.clinic) ?? "—"}</Row>
              <Row label="Code on the order">{order.clinicCode ?? "—"}</Row>
              <Row label="Link">
                <StatusPill tone={link.tone} className="normal-case">
                  {link.text}
                </StatusPill>
              </Row>
              <Row label="Rate">{order.commissionPct}%</Row>
              <Row label="Commission" strong>
                {money(order.commission, cur)}
              </Row>
            </dl>
            {commissionNote && (
              <p className="px-5 pb-5 text-xs text-muted-foreground">{commissionNote}</p>
            )}
          </SectionCard>

          <SectionCard title="Order information">
            <dl className="space-y-2.5 p-5 text-sm">
              <Row label="Payment">{humanise(order.financialStatus)}</Row>
              <Row label="Shipping status">
                {synced ? humanise(order.fulfillmentStatus, "Not shipped") : "—"}
              </Row>
              <Row label="Created from">{humanise(order.source)}</Row>
              <Row label="Created in Shopify">{when(order.shopifyCreatedAt)}</Row>
              <Row label="Processed (commission time)">{when(orderTime(order))}</Row>
              <Row label="Updated in Shopify">{when(order.shopifyUpdatedAt)}</Row>
              {order.cancelledAt && <Row label="Cancelled">{when(order.cancelledAt)}</Row>}
              <Row label="Shopify order ID">
                <span className="break-all font-mono text-xs">{order.shopifyId}</span>
              </Row>
              {order.notes && <Row label="Notes">{order.notes}</Row>}
            </dl>
          </SectionCard>
        </div>
      </PageBody>
    </>
  );
}

function Row({
  label,
  strong,
  children,
}: {
  label: string;
  strong?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={`flex items-start justify-between gap-4 ${
        strong ? "border-t border-border pt-2.5 font-semibold" : ""
      }`}
    >
      <dt className={strong ? "" : "text-muted-foreground"}>{label}</dt>
      <dd className="text-right tabular-nums">{children}</dd>
    </div>
  );
}
