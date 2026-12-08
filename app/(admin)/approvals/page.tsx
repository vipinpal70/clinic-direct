import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { PageHeader, PageBody } from "@/components/shared/page-header";
import { SectionCard } from "@/components/shared/section-card";
import { StatusPill } from "@/components/shared/status-pill";
import { Button } from "@/components/ui/button";
import { prisma } from "@/lib/prisma";
import { needsRate } from "@/lib/clinic-status";
import { currentSchemeRules } from "@/lib/scheme-rules";
import { VAT_PROBLEM_LABEL } from "@/lib/vat";
import { dateFmt, displayClinicCode } from "@/lib/utils";

export const metadata = { title: "Commission setup" };
export const dynamic = "force-dynamic";

// New clinics wait here until Admin or Finance finalise a commission rate on
// the clinic's page. There is no agreement or approval step any more.
export default async function CommissionSetupPage() {
  const [clinics, rules] = await Promise.all([
    prisma.clinic.findMany({
      where: { tag: "clinic", status: { not: "inactive" } },
      orderBy: { createdAt: "desc" },
    }),
    currentSchemeRules(),
  ]);
  const waiting = clinics.filter((c) => needsRate(c.status));
  const problems = clinics.filter((c) => !needsRate(c.status) && (c.vatIssue || c.bankIssue || c.schemeRulesIssue));

  return (
    <>
      <PageHeader
        title="Commission setup"
        description="Clinics register in Shopify and start here. Set and finalise each clinic's commission rate on its page: the clinic is emailed, and commission counts orders from the rate's effective time."
      />
      <PageBody>
        <SectionCard
          title="Waiting for a commission rate"
          description={`${waiting.length} clinic${waiting.length === 1 ? "" : "s"}`}
        >
          <ClinicList
            clinics={waiting}
            currentVersion={rules?.version ?? null}
            empty="Every clinic has a commission rate."
            action="Set rate"
          />
        </SectionCard>

        {problems.length > 0 && (
          <SectionCard
            title="Shopify data to fix"
            description="Active clinics whose latest Shopify details couldn't all be used."
          >
            <ClinicList clinics={problems} currentVersion={rules?.version ?? null} empty="" action="View" />
          </SectionCard>
        )}
      </PageBody>
    </>
  );
}

type Row = Awaited<ReturnType<typeof prisma.clinic.findMany>>[number];

function ClinicList({
  clinics,
  currentVersion,
  empty,
  action,
}: {
  clinics: Row[];
  currentVersion: string | null;
  empty: string;
  action: string;
}) {
  if (clinics.length === 0) {
    return (
      <div className="flex flex-col items-center gap-3 px-5 py-12 text-center">
        <CheckCircle2 className="h-10 w-10 text-success/50" aria-hidden />
        <p className="text-sm text-muted-foreground">{empty}</p>
      </div>
    );
  }
  return (
    <ul className="divide-y divide-border">
      {clinics.map((c) => (
        <li key={c.id} className="flex flex-col gap-3 px-5 py-4 md:flex-row md:items-center">
          <div className="min-w-0 flex-1">
            <div className="font-medium">{c.name}</div>
            <div className="break-words text-xs text-muted-foreground">
              {displayClinicCode(c)} · {c.email || "No email"} · Registered {dateFmt(c.joined)}
            </div>
            <div className="mt-1 flex flex-wrap gap-1.5">
              {currentVersion && c.schemeRulesVersion !== currentVersion && (
                <StatusPill tone="warning">Scheme Rules not accepted</StatusPill>
              )}
              {c.vatIssue && <StatusPill tone="warning">{VAT_PROBLEM_LABEL[c.vatIssue] ?? "VAT problem"}</StatusPill>}
              {c.bankIssue && <StatusPill tone="warning">Bank details incomplete</StatusPill>}
              {c.schemeRulesIssue && <StatusPill tone="warning">Unknown Scheme Rules version</StatusPill>}
              {!c.email && <StatusPill tone="destructive">No email address</StatusPill>}
            </div>
          </div>
          <Button variant="outline" size="sm" asChild>
            <Link href={`/clinics/${c.id}`}>{action}</Link>
          </Button>
        </li>
      ))}
    </ul>
  );
}
