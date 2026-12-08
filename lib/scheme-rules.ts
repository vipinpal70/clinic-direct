import type { Prisma, SchemeRules } from "@prisma/client";
import { prisma } from "@/lib/prisma";

// Scheme Rules versions. Admins publish them here; clinics read the linked
// document and accept a version by name in Shopify. "Current" is the version
// published most recently.

type Db = Pick<Prisma.TransactionClient, "schemeRules">;

export function currentSchemeRules(db: Db = prisma): Promise<SchemeRules | null> {
  return db.schemeRules.findFirst({ orderBy: { publishedAt: "desc" } });
}

/** The first version ever published: what older "accepted terms" notes count as (D10). */
export function firstSchemeRules(db: Db = prisma): Promise<SchemeRules | null> {
  return db.schemeRules.findFirst({ orderBy: { publishedAt: "asc" } });
}

export class SchemeRulesError extends Error {
  constructor(message: string, public status = 400) {
    super(message);
  }
}

export async function publishSchemeRules(
  input: { version: string; title: string; documentUrl: string },
  actor: { id: string; email: string },
) {
  const version = input.version.trim();
  const title = input.title.trim();
  const documentUrl = input.documentUrl.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/.test(version)) {
    throw new SchemeRulesError("Use a short version name of letters, numbers, dots or dashes, e.g. 2026-01.");
  }
  if (!title) throw new SchemeRulesError("Enter a title.");
  let url: URL;
  try {
    url = new URL(documentUrl);
  } catch {
    throw new SchemeRulesError("Enter the full link to the Scheme Rules document, starting with https://");
  }
  if (url.protocol !== "https:") throw new SchemeRulesError("The document link must start with https://");

  return prisma.$transaction(async (tx) => {
    if (await tx.schemeRules.findUnique({ where: { version } })) {
      throw new SchemeRulesError(`Version ${version} has already been published.`, 409);
    }
    const created = await tx.schemeRules.create({
      data: { version, title, documentUrl: url.toString(), publishedByEmail: actor.email },
    });
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userEmail: actor.email,
        action: "scheme_rules.published",
        target: version,
        newValue: `${title} · ${url.toString()}`,
      },
    });
    return created;
  });
}
