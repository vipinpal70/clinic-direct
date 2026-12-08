import Link from "next/link";
import { redirect } from "next/navigation";
import { PageHeader, PageBody } from "@/components/shared/page-header";
import { SectionCard } from "@/components/shared/section-card";
import { StatCard } from "@/components/shared/stat-card";
import { StatusPill } from "@/components/shared/status-pill";
import { prisma } from "@/lib/prisma";
import { isCommissionRole } from "@/lib/roles";
import { getSessionFromCookies } from "@/lib/session";
import { currentSchemeRules } from "@/lib/scheme-rules";
import { schemeReminderBase, schemeReminderDue, vatReminderBase } from "@/lib/reminders";
import { NOTIFICATION_LABEL } from "@/lib/notifications";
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

export default async function RemindersPage() {
  const session = await getSessionFromCookies();
  if (!isCommissionRole(session?.user.role)) redirect("/");
  const now = new Date();
  const horizon = new Date(now.getTime() + UPCOMING_DAYS * 24 * 60 * 60 * 1000);

  const [clinics, rules, history, failed] = await Promise.all([
    prisma.clinic.findMany({ where: { tag: "clinic", status: { not: "inactive" } }, orderBy: { name: "asc" } }),
    currentSchemeRules(),
    prisma.notification.findMany({
      where: { type: { in: ["vat_reminder", "scheme_rules_weekly"] } },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: { clinic: true },
    }),
    prisma.notification.count({ where: { status: "failed" } }),
  ]);

  const upcomingVat = clinics
    .map((c) => {
      const base = vatReminderBase(c);
      return base ? { clinic: c, dueAt: addMonths(base, 11) } : null;
    })
    .filter((r): r is NonNullable<typeof r> => r !== null && r.dueAt >= now && r.dueAt <= horizon)
    .sort((a, b) => a.dueAt.getTime() - b.dueAt.getTime());

  const overdue = rules
    ? clinics
        .map((c) => ({ clinic: c, due: schemeReminderDue(c, now), base: schemeReminderBase(c) }))
        .filter((r) => r.due !== null)
    : [];

  return (
    <>
      <PageHeader
        title="Reminders"
        description="11-month VAT reminders (VAT-registered clinics) and weekly Scheme Rules reminders from 12 months. The background worker sends them."
      />
      <PageBody>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <StatCard label="VAT reminders due" value={upcomingVat.length} hint={`Next ${UPCOMING_DAYS} days`} />
          <StatCard label="Overdue confirmations" value={overdue.length} hint="Getting weekly reminders" />
          <StatCard label="Current Scheme Rules" value={rules?.version ?? "None"} hint={rules ? formatUk(rules.publishedAt) : "Publish a version"} />
          <StatCard label="Failed emails" value={failed} hint="All types" />
        </div>

        <SectionCard title="Upcoming 11-month VAT reminders">
          <ReminderTable
            rows={upcomingVat.map((r) => ({ clinic: r.clinic, detail: formatUk(r.dueAt) }))}
            detailLabel="Due"
            empty={`No VAT reminders due in the next ${UPCOMING_DAYS} days.`}
          />
        </SectionCard>

        <SectionCard title="Overdue Scheme Rules confirmations" description={rules ? `Current version ${rules.version}` : undefined}>
          <ReminderTable
            rows={overdue.map((r) => ({
              clinic: r.clinic,
              detail: `Weekly since ${r.base ? formatUk(addMonths(r.base, 12)) : "—"}${r.clinic.schemeRulesVersion ? ` · accepted ${r.clinic.schemeRulesVersion}` : " · never accepted"}`,
            }))}
            detailLabel="Status"
            empty={rules ? "Every clinic is up to date." : "Weekly reminders start once Scheme Rules are published."}
          />
        </SectionCard>

        <SectionCard title="Reminder history" description="Latest 50">
          {history.length === 0 ? (
            <p className="py-12 text-center text-sm text-muted-foreground">No reminders sent yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="px-5 py-2.5 font-medium">Clinic</th>
                    <th className="py-2.5 font-medium">Reminder</th>
                    <th className="py-2.5 font-medium">Status</th>
                    <th className="py-2.5 font-medium">Queued</th>
                    <th className="py-2.5 pr-5 font-medium"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {history.map((n) => (
                    <tr key={n.id}>
                      <td className="px-5 py-2.5">
                        {n.clinic ? <Link href={`/clinics/${n.clinic.id}`} className="hover:underline">{n.clinic.name}</Link> : "—"}
                      </td>
                      <td className="py-2.5">
                        {NOTIFICATION_LABEL[n.type] ?? n.type}
                        {n.lastError && <div className="text-xs text-muted-foreground">{n.lastError}</div>}
                      </td>
                      <td className="py-2.5"><StatusPill tone={EMAIL_TONE[n.status] ?? "muted"}>{n.status}</StatusPill></td>
                      <td className="py-2.5 text-xs text-muted-foreground">{formatUk(n.createdAt)}</td>
                      <td className="py-2.5 pr-5 text-right">{n.status === "failed" && <RetryEmailButton id={n.id} />}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>
      </PageBody>
    </>
  );
}

type ClinicRow = Awaited<ReturnType<typeof prisma.clinic.findMany>>[number];

function ReminderTable({ rows, detailLabel, empty }: { rows: { clinic: ClinicRow; detail: string }[]; detailLabel: string; empty: string }) {
  if (rows.length === 0) return <p className="py-10 text-center text-sm text-muted-foreground">{empty}</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="px-5 py-2.5 font-medium">Clinic</th>
            <th className="py-2.5 font-medium">VAT</th>
            <th className="py-2.5 pr-5 font-medium">{detailLabel}</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map(({ clinic, detail }) => (
            <tr key={clinic.id}>
              <td className="px-5 py-2.5">
                <Link href={`/clinics/${clinic.id}`} className="font-medium hover:underline">{clinic.name}</Link>
                <div className="text-xs text-muted-foreground">{clinic.clinicCode ?? clinic.code}</div>
              </td>
              <td className="py-2.5 font-mono text-xs">{clinic.vatRegistered ? clinic.vatNumber : clinic.vatRegistered === false ? "Not registered" : "—"}</td>
              <td className="py-2.5 pr-5 text-xs">{detail}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
