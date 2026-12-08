import { redirect } from "next/navigation";
import { PageHeader, PageBody } from "@/components/shared/page-header";
import { SectionCard } from "@/components/shared/section-card";
import { StatusPill } from "@/components/shared/status-pill";
import { prisma } from "@/lib/prisma";
import { isAdminRole } from "@/lib/roles";
import { getSessionFromCookies } from "@/lib/session";
import { formatUk } from "@/lib/uk-time";
import { PublishForm } from "./publish-form";

export const metadata = { title: "Scheme Rules" };
export const dynamic = "force-dynamic";

export default async function SchemeRulesPage() {
  const session = await getSessionFromCookies();
  if (!isAdminRole(session?.user.role)) redirect("/");

  const [versions, acceptedCounts, clinicCount] = await Promise.all([
    prisma.schemeRules.findMany({ orderBy: { publishedAt: "desc" } }),
    prisma.clinic.groupBy({ by: ["schemeRulesVersion"], where: { tag: "clinic" }, _count: { _all: true } }),
    prisma.clinic.count({ where: { tag: "clinic", status: { not: "inactive" } } }),
  ]);
  const accepted = new Map(acceptedCounts.map((g) => [g.schemeRulesVersion, g._count._all]));

  return (
    <>
      <PageHeader
        title="Scheme Rules"
        description="Publish each version here. Clinics read the linked document and accept the version by name in Shopify. The newest version is the current one."
      />
      <PageBody>
        <SectionCard title="Publish a new version" description="It becomes current straight away. Clinics that haven't accepted it are reminded on the usual schedule.">
          <PublishForm />
        </SectionCard>

        <SectionCard title="Published versions" description={`${clinicCount} clinics in total`}>
          {versions.length === 0 ? (
            <p className="py-12 text-center text-sm text-muted-foreground">
              No version published yet. Reminders about Scheme Rules start once one is.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="px-5 py-2.5 font-medium">Version</th>
                    <th className="py-2.5 font-medium">Title</th>
                    <th className="py-2.5 font-medium">Published</th>
                    <th className="py-2.5 pr-5 text-right font-medium">Clinics on it</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {versions.map((v, i) => (
                    <tr key={v.id}>
                      <td className="px-5 py-2.5 font-mono text-xs">
                        {v.version} {i === 0 && <StatusPill tone="success">Current</StatusPill>}
                      </td>
                      <td className="py-2.5">
                        <a href={v.documentUrl} target="_blank" rel="noopener noreferrer" className="text-primary underline-offset-4 hover:underline">
                          {v.title}
                        </a>
                      </td>
                      <td className="py-2.5 text-xs text-muted-foreground">
                        {formatUk(v.publishedAt)}
                        <div>{v.publishedByEmail}</div>
                      </td>
                      <td className="py-2.5 pr-5 text-right tabular-nums">{accepted.get(v.version) ?? 0}</td>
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
