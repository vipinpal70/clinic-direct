import Link from "next/link";
import { redirect } from "next/navigation";
import type { ReactNode } from "react";
import { PageHeader, PageBody } from "@/components/shared/page-header";
import { SectionCard } from "@/components/shared/section-card";
import { StatCard } from "@/components/shared/stat-card";
import { StatusPill } from "@/components/shared/status-pill";
import { prisma } from "@/lib/prisma";
import { isCommissionRole } from "@/lib/roles";
import { getSessionFromCookies } from "@/lib/session";
import { nextReminder, schemeReminderBase, schemeReminderDue, vatReminderBase, type NextReminder } from "@/lib/reminders";
import { NOTIFICATION_LABEL } from "@/lib/notifications";
import { CLINIC_STATUS_LABEL } from "@/lib/clinic-status";
import { addMonths, formatUk } from "@/lib/uk-time";
import { RetryEmailButton } from "../clinics/[id]/retry-email-button";

export const metadata = { title: "Reminders" };
export const dynamic = "force-dynamic";

const UPCOMING_DAYS = 60;
const EMAIL_TONE: Record<string, "success" | "warning" | "destructive" | "info" | "muted"> = {
  sent: "success",
  pending: "info",
  sending: "info",
  failed: "destructive",
  skipped: "muted",
};

type ClinicRow = Awaited<ReturnType<typeof prisma.clinic.findMany>>[number];

export default async function RemindersPage() {
  const session = await getSessionFromCookies();
  if (!isCommissionRole(session?.user.role)) redirect("/");
  const now = new Date();
  const horizon = new Date(now.getTime() + UPCOMING_DAYS * 24 * 60 * 60 * 1000);

  const [clinics, history, failed] = await Promise.all([
    prisma.clinic.findMany({ where: { tag: "clinic" }, orderBy: { name: "asc" } }),
    prisma.notification.findMany({
      where: { type: { in: ["vat_reminder", "scheme_rules_weekly"] } },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { clinic: true },
    }),
    prisma.notification.count({ where: { status: "failed" } }),
  ]);

  // Worked out once per clinic and shown in every section.
  const next = new Map<string, NextReminder | null>(clinics.map((c) => [c.id, nextReminder(c, now)]));
  const nextOf = (c: ClinicRow) => (next.has(c.id) ? next.get(c.id)! : nextReminder(c, now));

  // All clinics, soonest reminder first; clinics with none at the end.
  const all = [...clinics].sort((a, b) => {
    const x = nextOf(a)?.at.getTime() ?? Infinity;
    const y = nextOf(b)?.at.getTime() ?? Infinity;
    return x - y || a.name.localeCompare(b.name);
  });

  const upcomingVat = clinics
    .map((c) => {
      const base = vatReminderBase(c);
      return base ? { clinic: c, dueAt: addMonths(base, 11) } : null;
    })
    .filter((r): r is NonNullable<typeof r> => r !== null && r.dueAt >= now && r.dueAt <= horizon)
    .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());

  const overdue = clinics
    .map((c) => ({ clinic: c, due: schemeReminderDue(c, now), base: schemeReminderBase(c) }))
    .filter((r) => r.due !== null);
  const neverAccepted = clinics.filter((c) => c.status !== "inactive" && !c.schemeRulesAcceptedAt).length;

  return (
    <>
      <PageHeader
        title="Reminders"
        description="11-month VAT reminders (VAT-registered clinics) and weekly Scheme Rules reminders from 12 months. The background worker checks every minute and sends each reminder within a minute of its time."
      />
      <PageBody>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <StatCard label="VAT reminders due" value={upcomingVat.length} hint={`Next ${UPCOMING_DAYS} days`} />
          <StatCard label="Overdue confirmations" value={overdue.length} hint="Getting weekly reminders" />
          <StatCard label="Scheme Rules not accepted" value={neverAccepted} hint="No acceptance from Shopify yet" />
          <StatCard label="Failed emails" value={failed} hint="All types" />
        </div>

        <SectionCard
          title="All clinics"
          description={`${clinics.length} clinic${clinics.length === 1 ? "" : "s"}, soonest reminder first. The next reminder moves if the clinic updates its VAT details or accepts the Scheme Rules again.`}
        >
          <ClinicTable
            rows={all.map((c) => ({ key: c.id, clinic: c, next: nextOf(c) }))}
            empty="No clinics yet."
          />
        </SectionCard>

        <SectionCard title="Upcoming 11-month VAT reminders" description={`Due in the next ${UPCOMING_DAYS} days`}>
          <ClinicTable
            rows={upcomingVat.map((r) => ({ key: r.clinic.id, clinic: r.clinic, next: nextOf(r.clinic) }))}
            extra={{ label: "VAT reminder due", cell: (i) => formatUk(upcomingVat[i].dueAt) }}
            empty={`No VAT reminders due in the next ${UPCOMING_DAYS} days.`}
          />
        </SectionCard>

        <SectionCard title="Overdue Scheme Rules confirmations" description="12 months or more since the clinic last accepted in Shopify">
          <ClinicTable
            rows={overdue.map((r) => ({ key: r.clinic.id, clinic: r.clinic, next: nextOf(r.clinic) }))}
            extra={{
              label: "Weekly since",
              cell: (i) => {
                const base = overdue[i].base;
                return base ? formatUk(addMonths(base, 12)) : "—";
              },
            }}
            empty="Every clinic is up to date."
          />
        </SectionCard>

        <SectionCard title="Reminder history" description="Latest 50">
          <ClinicTable
            rows={history.map((n) => ({ key: n.id, clinic: n.clinic, next: n.clinic ? nextOf(n.clinic) : null }))}
            extra={{
              label: "Reminder sent",
              cell: (i) => {
                const n = history[i];
                return (
                  <div className="space-y-1">
                    <div>{NOTIFICATION_LABEL[n.type] ?? n.type}</div>
                    <div className="flex flex-wrap items-center gap-2">
                      <StatusPill tone={EMAIL_TONE[n.status] ?? "muted"}>{n.status}</StatusPill>
                      <span className="text-muted-foreground">Queued {formatUk(n.createdAt)}</span>
                      {n.status === "failed" && <RetryEmailButton id={n.id} />}
                    </div>
                    {n.lastError && <div className="text-muted-foreground">{n.lastError}</div>}
                  </div>
                );
              },
            }}
            empty="No reminders sent yet."
          />
        </SectionCard>
      </PageBody>
    </>
  );
}

/** The same clinic columns in every section, plus an optional section column. */
function ClinicTable({
  rows,
  extra,
  empty,
}: {
  rows: { key: string; clinic: ClinicRow | null; next: NextReminder | null }[];
  extra?: { label: string; cell: (index: number) => ReactNode };
  empty: string;
}) {
  if (rows.length === 0) return <p className="py-10 text-center text-sm text-muted-foreground">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[960px] text-sm">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th scope="col" className="px-5 py-2.5 font-medium">Clinic</th>
            <th scope="col" className="py-2.5 pr-4 font-medium">VAT number</th>
            <th scope="col" className="py-2.5 pr-4 font-medium">Created</th>
            <th scope="col" className="py-2.5 pr-4 font-medium">Scheme Rules version</th>
            <th scope="col" className="py-2.5 pr-4 font-medium">Accepted at</th>
            <th scope="col" className="py-2.5 pr-4 font-medium">Next reminder</th>
            {extra && <th scope="col" className="py-2.5 pr-5 font-medium">{extra.label}</th>}
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map(({ key, clinic, next }, i) => (
            <tr key={key} className="align-top">
              {clinic ? (
                <>
                  <td className="px-5 py-2.5">
                    <Link href={`/clinics/${clinic.id}`} className="font-medium hover:underline">{clinic.name}</Link>
                    <div className="text-xs text-muted-foreground">
                      {clinic.clinicCode ?? clinic.code}
                      {clinic.status === "inactive" && ` · ${CLINIC_STATUS_LABEL[clinic.status]}`}
                    </div>
                  </td>
                  <td className="py-2.5 pr-4 font-mono text-xs">
                    {clinic.vatNumber ?? (clinic.vatRegistered === false ? "Not VAT registered" : "—")}
                  </td>
                  <td className="py-2.5 pr-4 text-xs">{formatUk(clinic.joined ?? clinic.createdAt)}</td>
                  <td className="py-2.5 pr-4 font-mono text-xs">{clinic.schemeRulesVersion ?? "Not accepted"}</td>
                  <td className="py-2.5 pr-4 text-xs">{clinic.schemeRulesAcceptedAt ? formatUk(clinic.schemeRulesAcceptedAt) : "—"}</td>
                  <td className="py-2.5 pr-4 text-xs">
                    {next ? (
                      <>
                        <div className="font-medium">{formatUk(next.at)}</div>
                        <div className="text-muted-foreground">{NOTIFICATION_LABEL[next.type]}</div>
                      </>
                    ) : clinic.status === "inactive" ? (
                      <span className="text-muted-foreground">None (inactive)</span>
                    ) : (
                      "—"
                    )}
                  </td>
                </>
              ) : (
                <td colSpan={6} className="px-5 py-2.5 text-xs text-muted-foreground">Clinic removed</td>
              )}
              {extra && <td className="py-2.5 pr-5 text-xs">{extra.cell(i)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
