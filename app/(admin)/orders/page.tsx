import { Suspense } from "react";
import Link from "next/link";
import { ChevronLeft, ChevronRight, Download, ShoppingBag } from "lucide-react";
import { Prisma } from "@prisma/client";
import { PageHeader, PageBody } from "@/components/shared/page-header";
import { SectionCard } from "@/components/shared/section-card";
import { StatCard } from "@/components/shared/stat-card";
import { StatusPill } from "@/components/shared/status-pill";
import { Button } from "@/components/ui/button";
import { prisma } from "@/lib/prisma";
import { currency, displayClinicCode, relativeTime } from "@/lib/utils";
import { paginate } from "@/lib/audit-query";
import { isAdminRole } from "@/lib/roles";
import { getSessionFromCookies } from "@/lib/session";
import {
  linkLabel,
  money,
  ORDER_STATUS_TONE,
  parseLineItems,
  unitCount,
} from "@/lib/order-display";
import { LinkClinicDialog, type ClinicOption } from "./link-clinic-dialog";
import { OrderFilters } from "./order-filters";
import { OrderRow } from "./order-row";
import { SyncPanel } from "./sync-panel";

export const metadata = { title: "Orders" };
export const dynamic = "force-dynamic";

const PAGE_SIZE = 50;

interface Props {
  searchParams: Promise<{
    search?: string;
    status?: string;
    clinicId?: string;
    link?: string;
    page?: string;
  }>;
}

// On MongoDB a missing field and an explicit null are different, so match both.
const NOT_LINKED: Prisma.OrderWhereInput = {
  OR: [{ clinicId: null }, { clinicId: { isSet: false } }],
};

export default async function OrdersPage({ searchParams }: Props) {
  const params = await searchParams;
  const { search, status, clinicId, link } = params;

  const where: Prisma.OrderWhereInput = {};
  if (status) where.status = status as Prisma.OrderWhereInput["status"];
  if (clinicId) where.clinicId = clinicId;
  if (search) where.number = { contains: search, mode: "insensitive" };
  if (link === "unlinked") where.AND = [NOT_LINKED];
  else if (link === "manual" || link === "payload") where.clinicLink = link;

  const session = await getSessionFromCookies();
  const canEdit = isAdminRole(session?.user.role);

  const matching = await prisma.order.count({ where });
  const info = paginate(matching, parseInt(params.page ?? "1", 10) || 1, PAGE_SIZE);
  const pageHref = (page: number) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries({ search, status, clinicId, link })) if (v) qs.set(k, v);
    if (page > 1) qs.set("page", String(page));
    return `/orders?${qs.toString()}`;
  };

  const [orders, allClinics, unlinkedCount, totalCount, fulfilledCount, activeAgg] = await Promise.all([
    prisma.order.findMany({
      where,
      include: { clinic: { select: { name: true, code: true, clinicCode: true } } },
      orderBy: { shopifyCreatedAt: "desc" },
      skip: info.offset,
      take: info.pageSize,
    }),
    prisma.clinic.findMany({
      select: { id: true, name: true, code: true, clinicCode: true, tag: true },
      orderBy: { name: "asc" },
    }),
    prisma.order.count({ where: NOT_LINKED }),
    prisma.order.count(),
    prisma.order.count({ where: { status: "fulfilled" } }),
    prisma.order.aggregate({
      where: { status: { notIn: ["refunded", "cancelled"] } },
      _sum: { total: true, commission: true },
    }),
  ]);
  const clinics = allClinics.filter((c) => c.tag !== "client");
  const clinicOptions: ClinicOption[] = clinics.map((c) => ({
    id: c.id,
    name: c.name,
    code: displayClinicCode(c) ?? c.code,
  }));

  return (
    <>
      <PageHeader
        title="Orders"
        description="Orders are linked to a clinic by the clinic code on the order. Orders without one can be linked by hand."
        actions={
          <Button variant="outline" size="sm" asChild>
            {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- file download, not a page navigation */}
            <a href="/api/orders/export">
              <Download className="h-4 w-4" />
              Export
            </a>
          </Button>
        }
      />
      <PageBody>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <StatCard
            label="Total orders"
            value={totalCount}
            hint="All time"
            icon={<ShoppingBag className="h-4 w-4" />}
          />
          <StatCard
            label="Not linked"
            value={unlinkedCount}
            hint={`No clinic · ${fulfilledCount} orders shipped`}
          />
          <StatCard
            label="Gross revenue"
            value={currency(activeAgg._sum.total ?? 0)}
            hint="Excl. refunds"
          />
          <StatCard
            label="Total commission"
            value={currency(activeAgg._sum.commission ?? 0)}
            hint="All active orders"
          />
        </div>

        {canEdit && <SyncPanel />}

        <SectionCard title="All orders" description={`${matching.toLocaleString("en-GB")} orders`}>
          <Suspense fallback={null}>
            <OrderFilters clinics={clinics} />
          </Suspense>

          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-muted-foreground border-b border-border">
                  <th className="font-medium px-5 py-2.5">Order</th>
                  <th className="font-medium py-2.5">Products</th>
                  <th className="font-medium py-2.5 pr-4 text-right">Qty</th>
                  <th className="font-medium py-2.5">Clinic</th>
                  <th className="font-medium py-2.5">Link</th>
                  <th className="font-medium py-2.5 text-right">Total</th>
                  <th className="font-medium py-2.5 text-right">Commission</th>
                  <th className="font-medium py-2.5 pl-4">Status</th>
                  <th className="font-medium py-2.5 pr-5">Date</th>
                  {canEdit && (
                    <th className="font-medium py-2.5 pr-5">
                      <span className="sr-only">Edit link</span>
                    </th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {orders.length === 0 && (
                  <tr>
                    <td colSpan={canEdit ? 10 : 9} className="py-12 text-center text-sm text-muted-foreground">
                      No orders match your filters.
                    </td>
                  </tr>
                )}
                {orders.map((o) => {
                  const items = parseLineItems(o.lineItems);
                  const first = items[0];
                  return (
                  <OrderRow key={o.id} href={`/orders/${o.id}`}>
                    <td className="px-5 py-2.5">
                      <Link
                        href={`/orders/${o.id}`}
                        className="font-mono text-xs font-medium underline-offset-4 hover:underline"
                      >
                        {o.number}
                      </Link>
                    </td>
                    <td className="min-w-[180px] max-w-[260px] py-2.5 pr-4">
                      <div className="truncate text-xs font-medium" title={first?.title}>
                        {first?.title ?? "—"}
                      </div>
                      {first && (
                        <div className="truncate text-[11px] text-muted-foreground">
                          {first.sku || "No SKU"}
                          {items.length > 1 && ` · +${items.length - 1} more`}
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 pr-4 text-right tabular-nums">
                      {items.length > 0 ? unitCount(items) : o.items}
                    </td>
                    <td className="py-2.5">
                      <div className="text-xs font-medium">{displayClinicCode(o.clinic) ?? "—"}</div>
                      <div className="text-[11px] text-muted-foreground">
                        {o.clinic?.name ??
                          (o.clinicCode ? `Order code: ${o.clinicCode}` : "No clinic code")}
                      </div>
                    </td>
                    <td className="py-2.5 pr-4">
                      <StatusPill tone={linkLabel(o).tone} className="whitespace-nowrap normal-case">
                        {linkLabel(o).text}
                      </StatusPill>
                    </td>
                    <td className="py-2.5 text-right tabular-nums font-medium">
                      {money(o.total, o.currency)}
                    </td>
                    <td className="py-2.5 text-right tabular-nums text-muted-foreground">
                      {money(o.commission, o.currency)}
                    </td>
                    <td className="py-2.5 pl-4 pr-4">
                      <StatusPill tone={ORDER_STATUS_TONE[o.status] ?? "muted"}>
                        {o.status}
                      </StatusPill>
                    </td>
                    <td className="py-2.5 pr-5 text-xs text-muted-foreground">
                      {relativeTime(o.shopifyCreatedAt)}
                    </td>
                    {canEdit && (
                      <td className="py-2.5 pr-5 text-right">
                        {!(o.clinicLink === "payload" && o.clinicId) && (
                          <LinkClinicDialog
                            orderId={o.id}
                            orderNumber={o.number}
                            orderCode={o.clinicId ? null : o.clinicCode}
                            currentClinicId={o.clinicId}
                            isManual={o.clinicLink === "manual"}
                            clinics={clinicOptions}
                          />
                        )}
                      </td>
                    )}
                  </OrderRow>
                  );
                })}
              </tbody>
            </table>
          </div>

          {info.totalPages > 1 && (
            <nav
              aria-label="Pagination"
              className="flex items-center justify-between gap-3 border-t border-border px-5 py-3 text-xs text-muted-foreground"
            >
              <span className="tabular-nums">
                {info.from}–{info.to} of {info.total} · page {info.page} of {info.totalPages}
              </span>
              <span className="flex gap-2">
                {info.hasPrev && (
                  <Button variant="outline" size="sm" asChild>
                    <Link href={pageHref(info.page - 1)}>
                      <ChevronLeft className="h-4 w-4" />
                      Previous
                    </Link>
                  </Button>
                )}
                {info.hasNext && (
                  <Button variant="outline" size="sm" asChild>
                    <Link href={pageHref(info.page + 1)}>
                      Next
                      <ChevronRight className="h-4 w-4" />
                    </Link>
                  </Button>
                )}
              </span>
            </nav>
          )}
        </SectionCard>
      </PageBody>
    </>
  );
}
