/**
 * Re-checks every stored order's clinic code and links it to the right clinic.
 * Same work as "Start synchronization" on the Orders page (lib/order-sync.ts).
 *
 *   npx tsx prisma/sync-orders.ts           # preview — changes nothing
 *   npx tsx prisma/sync-orders.ts --apply   # execute (back up first)
 *
 * Don't run it while a sync started from the page is still running.
 */
import { loadEnvConfig } from "@next/env";

const APPLY = process.argv.includes("--apply");

async function main() {
  // Load the same env files as the app before anything reads them.
  loadEnvConfig(process.cwd());
  const { runOrderSync } = await import("../lib/order-sync");
  const { prisma } = await import("../lib/prisma");

  try {
    console.log(APPLY ? "APPLY mode — changes will be written." : "PREVIEW — nothing will change.");
    const { changes, unmatchedCodes, warnings, ...counts } = await runOrderSync({
      apply: APPLY,
      startedBy: { email: "sync-orders script" },
      onProgress: async (done, total) => console.log(`  ${done} / ${total}`),
    });

    for (const w of warnings) console.log(`⚠ ${w}`);
    console.table(counts);
    for (const c of changes) {
      console.log(`  ${c.order}: ${c.from ?? "not linked"} → ${c.to ?? "not linked"}`);
    }
    const changed = counts.linked + counts.moved + counts.unlinked;
    if (changed > changes.length) console.log(`  … and ${changed - changes.length} more`);
    if (Object.keys(unmatchedCodes).length) {
      console.log("Codes no clinic uses:");
      console.table(unmatchedCodes);
    }
    if (!APPLY) console.log("Preview complete — back up, then re-run with --apply.");
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
