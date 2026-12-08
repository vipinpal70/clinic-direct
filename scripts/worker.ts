/**
 * Background worker: queues due reminders and sends queued emails.
 *
 *   npm run worker          # runs every minute until stopped (PM2: clinic-direct-worker)
 *   npm run worker -- --once  # one tick, then exits
 *
 * Runs as its own process, never inside the Next.js app. Several can run at
 * once: claims are atomic and every email has an idempotency key.
 */
import { loadEnvConfig } from "@next/env";

const INTERVAL_MS = 60_000;
const once = process.argv.includes("--once");

async function main() {
  loadEnvConfig(process.cwd());
  const { tick, WORKER_ID } = await import("../lib/worker");
  const { prisma } = await import("../lib/prisma");

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);

  console.log(`Worker ${WORKER_ID} started${once ? " (one tick)" : ""}`);
  do {
    try {
      const r = await tick();
      const queued = r.queued.vat + r.queued.scheme + r.queued.welcome;
      if (queued || r.sent || r.skipped || r.retry || r.failed) {
        console.log(
          `${new Date().toISOString()} queued ${queued} (vat ${r.queued.vat}, weekly ${r.queued.scheme}, welcome ${r.queued.welcome}); sent ${r.sent}, skipped ${r.skipped}, retry ${r.retry}, failed ${r.failed}`,
        );
      }
    } catch (error) {
      console.error("Worker tick failed:", error instanceof Error ? error.message : error);
    }
    if (once) break;
    for (let waited = 0; waited < INTERVAL_MS && !stopping; waited += 1000) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  } while (!stopping);

  await prisma.$disconnect();
  console.log("Worker stopped");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
