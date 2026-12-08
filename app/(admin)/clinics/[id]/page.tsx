import { notFound } from "next/navigation";
import Link from "next/link";
import {
  ArrowLeft,
  Mail,
  Phone,
  MapPin,
  Globe,
  Percent,
  ShoppingBag,
  FileText,
  Calendar,
  TrendingUp,
} from "lucide-react";
import { PageHeader, PageBody } from "@/components/shared/page-header";
import { SectionCard } from "@/components/shared/section-card";
import { StatCard } from "@/components/shared/stat-card";
import { StatusPill } from "@/components/shared/status-pill";
import { Button } from "@/components/ui/button";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { prisma } from "@/lib/prisma";
import { getClinicWithStats } from "@/lib/stats";
import { currency, dateFmt, relativeTime } from "@/lib/utils";
import { CLINIC_STATUS_LABEL, CLINIC_STATUS_TONE } from "@/lib/clinic-status";
import { suggestedRate } from "@/lib/commission";
import { currentSchemeRules } from "@/lib/scheme-rules";
import { schemeReminderDue, vatReminderBase, schemeReminderBase } from "@/lib/reminders";
import { addMonths, formatUk, ukDateTimeParts } from "@/lib/uk-time";
import { VAT_PROBLEM_LABEL } from "@/lib/vat";
import { NOTIFICATION_LABEL } from "@/lib/notifications";
import { isCommissionRole } from "@/lib/roles";
import { getSessionFromCookies } from "@/lib/session";
import { EditClinicDialog } from "./edit-clinic-dialog";
import { CommissionRatePanel, type RateRow } from "./commission-rate-panel";
import { RetryEmailButton } from "./retry-email-button";

interface Props {
  params: Promise<{ id: string }>;
}

const OBJECT_ID = /^[a-f0-9]{24}$/i;

export async function generateMetadata({ params }: Props) {
  const { id } = await params;
  if (!OBJECT_ID.test(id)) return { title: "Clinic" };
  const clinic = await prisma.clinic.findUnique({ where: { id }, select: { name: true } });
  return { title: clinic?.name ?? "Clinic" };
}

const EMAIL_TONE: Record<string, "success" | "warning" | "destructive" | "info" | "muted"> = {
  sent: "success",
  pending: "info",
  sending: "info",
  failed: "destructive",
  skipped: "muted",
};

export default async function ClinicProfilePage({ params }: Props) {
  const { id } = await params;
  if (!OBJECT_ID.test(id)) notFound();
  const [clinic, session] = await Promise.all([getClinicWithStats(id), getSessionFromCookies()]);
  if (!clinic) notFound();
  const canManage = isCommissionRole(session?.user.role);
  const now = new Date();

  const [clinicOrders, rates, acceptances, emails, rules, suggested] = await Promise.all([
    prisma.order.findMany({ where: { clinicId: clinic.id }, orderBy: { shopifyCreatedAt: "desc" }, take: 20 }),
    prisma.commissionRate.findMany({ where: { clinicId: clinic.id }, orderBy: { effectiveFrom: "desc" } }),
    prisma.schemeRulesAcceptance.findMany({ where: { clinicId: clinic.id }, orderBy: { acceptedAt: "desc" }, take: 20 }),
    prisma.notification.findMany({ where: { clinicId: clinic.id }, orderBy: { createdAt: "desc" }, take: 30 }),
    currentSchemeRules(),
    suggestedRate(),
  ]);

  // The rate in force is the latest final rate that has started.
  const inForce = rates.find((r) => r.status === "final" && r.effectiveFrom <= now) ?? null;
  const rateRows: RateRow[] = rates.map((r) => ({
    id: r.id,
    rate: r.rate,
    effectiveFrom: r.effectiveFrom.toISOString(),
    effectiveFromUk: formatUk(r.effectiveFrom),
    status: r.status,
    previousRate: r.previousRate,
    reason: r.reason,
    setByEmail: r.setByEmail,
    createdAtUk: formatUk(r.createdAt),
    cancelledByEmail: r.cancelledByEmail,
    state:
      r.status === "cancelled" ? "cancelled" : r.effectiveFrom > now ? "scheduled" : r.id === inForce?.id ? "current" : "past",
  }));

  const schemeUpToDate = Boolean(rules && clinic.schemeRulesVersion === rules.version);
  const vatBase = vatReminderBase(clinic);
  const vatDue = vatBase ? addMonths(vatBase, 11) : null;
  const schemeBase = schemeReminderBase(clinic);
  const weeklyFrom = schemeBase ? addMonths(schemeBase, 12) : null;
  const weekly = rules ? schemeReminderDue(clinic, now) : null;
  const pending = clinic.pendingVat as { registered?: boolean; number?: string | null; receivedAt?: string } | null;
  const bank = clinic.bankDetails;

  return (
    <>
      <PageHeader
        title={clinic.name}
        description={`Clinic code: ${clinic.clinicCode ?? "—"} · Unique code: ${clinic.code} · Registered ${dateFmt(clinic.joined)}`}
        actions={
          <>
            <Button variant="outline" size="sm" asChild>
              <Link href="/clinics">
                <ArrowLeft className="h-4 w-4" />
                All clinics
              </Link>
            </Button>
            <EditClinicDialog
              clinic={{
                id: clinic.id,
                website: clinic.website,
                notes: clinic.notes,
                status: clinic.status,
                hasRate: rates.some((r) => r.status === "final"),
              }}
              canChangeStatus={canManage}
            />
          </>
        }
      />
      <PageBody>
        <div className="flex flex-wrap items-center gap-3">
          <StatusPill tone={CLINIC_STATUS_TONE[clinic.status]} className="px-3 py-1 text-sm">
            {CLINIC_STATUS_LABEL[clinic.status]}
          </StatusPill>
          <span className="text-xs text-muted-foreground">
            Commission: <strong>{inForce ? `${inForce.rate}%` : "not set"}</strong>
          </span>
          <StatusPill tone={schemeUpToDate ? "success" : "warning"}>
            {schemeUpToDate ? "Scheme Rules accepted" : "Scheme Rules acceptance outstanding"}
          </StatusPill>
          {clinic.vatIssue && <StatusPill tone="warning">{VAT_PROBLEM_LABEL[clinic.vatIssue] ?? "VAT data problem"}</StatusPill>}
          {clinic.bankIssue && <StatusPill tone="warning">{clinic.bankIssue}</StatusPill>}
        </div>

        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <StatCard label="Orders MTD" value={clinic.ordersMtd} hint="This month" icon={<ShoppingBag className="h-4 w-4" />} />
          <StatCard label="Sales MTD" value={currency(clinic.monthSales)} hint="Gross revenue" icon={<TrendingUp className="h-4 w-4" />} />
          <StatCard
            label="Commission MTD"
            value={currency(clinic.commissionMtd)}
            hint={inForce ? `${inForce.rate}% rate` : "No rate in force"}
            icon={<Percent className="h-4 w-4" />}
          />
          <StatCard label="Total commission" value={currency(clinic.totalCommission)} hint="All time" icon={<FileText className="h-4 w-4" />} />
        </div>

        <Tabs defaultValue="details">
          <TabsList className="flex-wrap">
            <TabsTrigger value="details">Details</TabsTrigger>
            <TabsTrigger value="commission">Commission</TabsTrigger>
            <TabsTrigger value="vat">VAT &amp; Scheme Rules</TabsTrigger>
            <TabsTrigger value="emails">Emails ({emails.length})</TabsTrigger>
            <TabsTrigger value="orders">Orders ({clinicOrders.length})</TabsTrigger>
          </TabsList>

          <TabsContent value="details" className="mt-4 space-y-4">
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <SectionCard title="Contact information" description="From Shopify. Edit it there.">
                <div className="space-y-4 p-5">
                  <Field icon={<Mail className="h-4 w-4" />} label="Email" value={clinic.email || "—"} />
                  {clinic.phone && <Field icon={<Phone className="h-4 w-4" />} label="Phone" value={clinic.phone} />}
                  {clinic.address && <Field icon={<MapPin className="h-4 w-4" />} label="Address" value={clinic.address} />}
                  {clinic.businessName && <Field label="Registered business name" value={clinic.businessName} />}
                  {clinic.website && <Field icon={<Globe className="h-4 w-4" />} label="Website" value={clinic.website} link />}
                  <Field icon={<Calendar className="h-4 w-4" />} label="Registered" value={dateFmt(clinic.joined)} />
                </div>
              </SectionCard>

              <SectionCard
                title="Bank details"
                description="From Shopify, and used for self-billed invoices. Edit them in Shopify."
              >
                <div className="grid grid-cols-1 gap-y-4 p-5 md:grid-cols-2">
                  <Field label="Account holder" value={bank?.accountHolderName || "—"} />
                  <Field label="Bank name" value={bank?.bankName || "—"} />
                  <Field label="Account number" value={bank?.accountNumber || "—"} />
                  <Field label="Sort code" value={bank?.sortCode || "—"} />
                </div>
                {clinic.bankIssue && <p className="px-5 pb-5 text-xs text-warning-foreground">{clinic.bankIssue}.</p>}
              </SectionCard>
            </div>

            {clinic.notes && (
              <SectionCard title="Internal notes">
                <p className="whitespace-pre-wrap p-5 text-sm text-muted-foreground">{clinic.notes}</p>
              </SectionCard>
            )}
          </TabsContent>

          <TabsContent value="commission" className="mt-4">
            <SectionCard
              title="Commission rate"
              description="Each order earns the rate in force when it was placed, on its total after refunds (including VAT)."
            >
              <CommissionRatePanel
                clinicId={clinic.id}
                clinicName={clinic.name}
                clinicCode={clinic.clinicCode ?? clinic.code}
                rates={rateRows}
                suggestedRate={suggested}
                nowUk={ukDateTimeParts(now)}
                canEdit={canManage}
                hasEmail={Boolean(clinic.email)}
              />
            </SectionCard>
          </TabsContent>

          <TabsContent value="vat" className="mt-4 space-y-4">
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
              <SectionCard title="VAT" description="From Shopify. GB followed by 9 digits.">
                <div className="space-y-4 p-5">
                  <Field
                    label="VAT registered"
                    value={clinic.vatRegistered === null ? "Not recorded" : clinic.vatRegistered ? "Yes" : "No, not VAT registered in the UK"}
                  />
                  <Field label="VAT number" value={clinic.vatNumber ?? "—"} />
                  <Field label="Last recorded" value={clinic.vatRecordedAt ? formatUk(clinic.vatRecordedAt) : "—"} />
                  {clinic.vatIssue && (
                    <p className="rounded-md bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
                      {VAT_PROBLEM_LABEL[clinic.vatIssue] ?? clinic.vatIssue}. The last valid details are still in use.
                    </p>
                  )}
                  {pending && (
                    <p className="rounded-md bg-info/10 px-3 py-2 text-xs">
                      Held: Shopify sent{" "}
                      <strong>{pending.registered ? pending.number : "not VAT registered"}</strong>
                      {pending.receivedAt ? ` on ${formatUk(new Date(pending.receivedAt))}` : ""}. It will be used once the
                      clinic accepts the current Scheme Rules.
                    </p>
                  )}
                </div>
              </SectionCard>

              <SectionCard
                title="Scheme Rules"
                description={rules ? `Current version: ${rules.version}` : "No version published yet"}
              >
                <div className="space-y-4 p-5">
                  <Field
                    label="Accepted version"
                    value={clinic.schemeRulesVersion ? `${clinic.schemeRulesVersion}${schemeUpToDate ? " (current)" : " (not current)"}` : "None recorded"}
                  />
                  <Field label="Accepted at" value={clinic.schemeRulesAcceptedAt ? formatUk(clinic.schemeRulesAcceptedAt) : "—"} />
                  {clinic.schemeRulesIssue && (
                    <p className="rounded-md bg-warning/15 px-3 py-2 text-xs text-warning-foreground">{clinic.schemeRulesIssue}.</p>
                  )}
                  <Field
                    label="11-month VAT reminder"
                    value={vatDue ? `Due ${formatUk(vatDue)}` : "Not applicable (VAT-registered clinics only)"}
                  />
                  <Field
                    label="Weekly reminders"
                    value={
                      !rules
                        ? "Start once Scheme Rules are published"
                        : weekly
                          ? `Being sent weekly (since ${weeklyFrom ? formatUk(weeklyFrom) : "—"})`
                          : weeklyFrom
                            ? `From ${formatUk(weeklyFrom)} unless accepted again`
                            : "—"
                    }
                  />
                </div>
              </SectionCard>
            </div>

            <SectionCard title="Acceptance history">
              {acceptances.length === 0 ? (
                <EmptyState message="No Scheme Rules acceptances recorded." />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border text-left text-xs text-muted-foreground">
                        <th className="px-5 py-2.5 font-medium">Version</th>
                        <th className="py-2.5 font-medium">Accepted at</th>
                        <th className="py-2.5 font-medium">By</th>
                        <th className="py-2.5 pr-5 font-medium">Source</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {acceptances.map((a) => (
                        <tr key={a.id}>
                          <td className="px-5 py-2.5 font-mono text-xs">{a.version}</td>
                          <td className="py-2.5">{formatUk(a.acceptedAt)}</td>
                          <td className="py-2.5 text-muted-foreground">{a.acceptedBy ?? "—"}</td>
                          <td className="py-2.5 pr-5 text-xs text-muted-foreground">{a.source.replace(/_/g, " ")}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </SectionCard>
          </TabsContent>

          <TabsContent value="emails" className="mt-4">
            <SectionCard title="Emails" description="Sent by the background worker. Retries happen automatically.">
              {emails.length === 0 ? (
                <EmptyState message="No emails for this clinic yet." />
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-border text-left text-xs text-muted-foreground">
                        <th className="px-5 py-2.5 font-medium">Email</th>
                        <th className="py-2.5 font-medium">Status</th>
                        <th className="py-2.5 font-medium">Queued</th>
                        <th className="py-2.5 font-medium">Sent</th>
                        <th className="py-2.5 pr-5 font-medium"><span className="sr-only">Actions</span></th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {emails.map((n) => (
                        <tr key={n.id}>
                          <td className="px-5 py-2.5">
                            {NOTIFICATION_LABEL[n.type] ?? n.type}
                            {n.lastError && <div className="text-xs text-muted-foreground">{n.lastError}</div>}
                          </td>
                          <td className="py-2.5">
                            <StatusPill tone={EMAIL_TONE[n.status] ?? "muted"}>{n.status}</StatusPill>
                            {n.attempts > 1 && <div className="text-xs text-muted-foreground">{n.attempts} attempts</div>}
                          </td>
                          <td className="py-2.5 text-xs text-muted-foreground">{formatUk(n.createdAt)}</td>
                          <td className="py-2.5 text-xs text-muted-foreground">{n.sentAt ? formatUk(n.sentAt) : "—"}</td>
                          <td className="py-2.5 pr-5 text-right">
                            {canManage && n.status === "failed" && <RetryEmailButton id={n.id} />}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </SectionCard>
          </TabsContent>

          <TabsContent value="orders" className="mt-4">
            <SectionCard title="Clinic orders" description={`Latest ${clinicOrders.length} orders`}>
              {clinicOrders.length === 0 ? <EmptyState message="No orders yet for this clinic." /> : <OrderTable orders={clinicOrders} />}
            </SectionCard>
          </TabsContent>
        </Tabs>
      </PageBody>
    </>
  );
}

function Field({ icon, label, value, link }: { icon?: React.ReactNode; label: string; value: string; link?: boolean }) {
  return (
    <div className="flex items-start gap-3">
      {icon && <div className="mt-0.5 shrink-0 text-muted-foreground">{icon}</div>}
      <div className="min-w-0 flex-1">
        <div className="text-xs text-muted-foreground">{label}</div>
        {link ? (
          <a href={value} target="_blank" rel="noopener noreferrer" className="break-all text-sm text-primary hover:underline">
            {value}
          </a>
        ) : (
          <div className="break-words text-sm font-medium">{value}</div>
        )}
      </div>
    </div>
  );
}

type OrderRow = Awaited<ReturnType<typeof prisma.order.findMany>>[number];

function OrderTable({ orders }: { orders: OrderRow[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="px-5 py-2.5 font-medium">Order</th>
            <th className="py-2.5 text-right font-medium">Total</th>
            <th className="py-2.5 text-right font-medium">Commission</th>
            <th className="py-2.5 pl-4 font-medium">Status</th>
            <th className="py-2.5 pr-5 font-medium">Date</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {orders.map((o) => (
            <tr key={o.id} className="hover:bg-muted/40">
              <td className="px-5 py-2.5 font-mono text-xs font-medium">
                <Link href={`/orders/${o.id}`} className="underline-offset-4 hover:underline">
                  {o.number}
                </Link>
              </td>
              <td className="py-2.5 text-right tabular-nums">{currency(o.total)}</td>
              <td className="py-2.5 text-right tabular-nums text-muted-foreground">
                {o.commissionPct ? `${currency(o.commission)} · ${o.commissionPct}%` : currency(o.commission)}
              </td>
              <td className="py-2.5 pl-4">
                <OrderStatusPill status={o.status} />
              </td>
              <td className="py-2.5 pr-5 text-xs text-muted-foreground">{relativeTime(o.processedAt ?? o.shopifyCreatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OrderStatusPill({ status }: { status: string }) {
  const toneMap: Record<string, "success" | "warning" | "destructive" | "info" | "muted"> = {
    fulfilled: "success",
    processing: "info",
    pending: "warning",
    refunded: "destructive",
    cancelled: "muted",
  };
  return <StatusPill tone={toneMap[status] ?? "muted"}>{status}</StatusPill>;
}

function EmptyState({ message }: { message: string }) {
  return <div className="py-12 text-center text-sm text-muted-foreground">{message}</div>;
}
