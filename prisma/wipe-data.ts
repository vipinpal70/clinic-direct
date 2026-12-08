/**
 * Deletes all business data. Keeps user logins, credentials and settings.
 *
 *   npx tsx prisma/wipe-data.ts                                 # preview: counts only, deletes nothing
 *   npx tsx prisma/wipe-data.ts --apply --confirm=<db name>     # delete
 *   ... --keep-config                                           # also keep commission rules and Scheme Rules versions
 *
 * KEPT:    admin_users (logins, roles, passwords, 2FA), sessions (nobody is
 *          signed out), integration_configs (integration credentials).
 * DELETED: clinics, orders, commissions, invoices, commission rates, Scheme
 *          Rules acceptances, emails, audit log, webhook logs and captures,
 *          sync jobs. Also commission rules and Scheme Rules versions, unless
 *          --keep-config is given.
 *
 * This can't be undone. Back up first (Atlas snapshot or mongodump), and stop
 * the email worker (pm2 stop clinic-direct-worker) so it doesn't send anything
 * while the data is being removed. Collections that aren't in the Prisma schema
 * are listed and left alone.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const KEEP_CONFIG = args.includes("--keep-config");
const confirm = args.find((a) => a.startsWith("--confirm="))?.slice("--confirm=".length);

const KEEP = ["admin_users", "sessions", "integration_configs"];
const CONFIG = ["commission_rules", "scheme_rules"];

// Collection → Prisma model. Order doesn't matter to MongoDB, but children go first.
const MODELS: [collection: string, model: string][] = [
  ["notifications", "notification"],
  ["scheme_rules_acceptances", "schemeRulesAcceptance"],
  ["commission_rates", "commissionRate"],
  ["invoices", "invoice"],
  ["commissions", "commission"],
  ["orders", "order"],
  ["clinics", "clinic"],
  ["audit_logs", "auditLog"],
  ["webhook_events", "webhookEvent"],
  ["webhook_logs", "webhookLog"],
  ["sync_jobs", "syncJob"],
  ["commission_rules", "commissionRule"],
  ["scheme_rules", "schemeRules"],
];

type Delegate = { count: () => Promise<number>; deleteMany: () => Promise<{ count: number }> };
const delegate = (model: string) => (prisma as unknown as Record<string, Delegate>)[model];

/** Database name and host from DATABASE_URL, without the credentials. */
function target(): { db: string; host: string } {
  const url = new URL(process.env.DATABASE_URL ?? "");
  return { db: decodeURIComponent(url.pathname.replace(/^\//, "")), host: url.hostname };
}

async function main() {
  const { db, host } = target();
  if (!db) throw new Error("DATABASE_URL has no database name, so there's nothing to confirm against.");
  console.log(`Database: ${db} on ${host}`);
  console.log(APPLY ? "APPLY: deleting data\n" : "PREVIEW: nothing is deleted\n");

  if (APPLY && confirm !== db) {
    throw new Error(`To delete, add --confirm=${db} (the database name). Nothing was deleted.`);
  }

  const toDelete = MODELS.filter(([c]) => !(KEEP_CONFIG && CONFIG.includes(c)));
  const kept = [...KEEP, ...(KEEP_CONFIG ? CONFIG : [])];

  console.log("Kept:");
  for (const c of kept) {
    const model = c === "admin_users" ? "adminUser" : c === "sessions" ? "session" : c === "integration_configs" ? "integrationConfig" : MODELS.find(([m]) => m === c)![1];
    console.log(`  ${c.padEnd(26)} ${await delegate(model).count()}`);
  }

  console.log(APPLY ? "\nDeleting:" : "\nWould delete:");
  let total = 0;
  for (const [collection, model] of toDelete) {
    const count = await delegate(model).count();
    total += count;
    if (APPLY && count > 0) {
      const { count: deleted } = await delegate(model).deleteMany();
      console.log(`  ${collection.padEnd(26)} ${deleted} deleted`);
    } else {
      console.log(`  ${collection.padEnd(26)} ${count}`);
    }
  }

  // Anything in the database the schema doesn't know about: reported, never touched.
  const listed = (await prisma.$runCommandRaw({ listCollections: 1, nameOnly: true })) as {
    cursor?: { firstBatch?: { name: string }[] };
  };
  const known = new Set([...KEEP, ...MODELS.map(([c]) => c)]);
  const unknown = (listed.cursor?.firstBatch ?? []).map((c) => c.name).filter((n) => !known.has(n) && !n.startsWith("system."));
  if (unknown.length) console.log(`\nNot in the schema, left alone: ${unknown.join(", ")}`);

  console.log(
    APPLY
      ? `\nDone: ${total} documents deleted. User logins and credentials are untouched.`
      : `\nPreview only: ${total} documents would be deleted. To delete: --apply --confirm=${db}`,
  );
}

main()
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
