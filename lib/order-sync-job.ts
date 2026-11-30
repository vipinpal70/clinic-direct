import crypto from "crypto";
import type { Prisma, SyncJob } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { runOrderSync } from "@/lib/order-sync";

// Background runner for the order sync. It runs inside the app process (no
// separate worker) and saves its progress in one `sync_jobs` row, so the page
// can be closed and reopened. If the server restarts mid-run the progress stops
// updating and the job shows as interrupted; running it again is safe.

const JOB_ID = "orders";
const STALE_MS = 2 * 60 * 1000;

// Stops a double click starting two runs in this process.
const state = globalThis as unknown as { orderSyncRun?: string };

interface StartedBy {
  id: string;
  email: string;
}

export type SyncJobView = Omit<SyncJob, "id" | "runId">;

function isStale(job: SyncJob): boolean {
  return job.status === "running" && Date.now() - job.heartbeatAt.getTime() > STALE_MS;
}

export async function getOrderSyncJob(): Promise<SyncJobView | null> {
  const job = await prisma.syncJob.findUnique({ where: { id: JOB_ID } });
  if (!job) return null;
  const { id, runId, ...view } = job;
  void id;
  void runId;
  return isStale(job) ? { ...view, status: "interrupted" } : view;
}

/** Records a new run and returns the function that does the work, or null if one is running. */
export async function startOrderSync(
  preview: boolean,
  user: StartedBy,
): Promise<(() => Promise<void>) | null> {
  if (state.orderSyncRun) return null;
  const runId = crypto.randomUUID();
  state.orderSyncRun = runId;

  try {
    const current = await prisma.syncJob.findUnique({ where: { id: JOB_ID } });
    if (current?.status === "running" && !isStale(current)) {
      state.orderSyncRun = undefined;
      return null;
    }
    const now = new Date();
    const fresh = {
      runId,
      status: "running",
      preview,
      processed: 0,
      total: 0,
      result: null,
      error: null,
      startedBy: user.email,
      startedAt: now,
      heartbeatAt: now,
      finishedAt: null,
    };
    await prisma.syncJob.upsert({
      where: { id: JOB_ID },
      create: { id: JOB_ID, ...fresh },
      update: fresh,
    });
  } catch (error) {
    state.orderSyncRun = undefined;
    throw error;
  }

  return () => execute(runId, preview, user);
}

async function execute(runId: string, preview: boolean, user: StartedBy) {
  try {
    const result = await runOrderSync({
      apply: !preview,
      startedBy: user,
      onProgress: async (processed, total) => {
        const job = await prisma.syncJob.findUnique({ where: { id: JOB_ID } });
        if (job?.runId !== runId) throw new Error("Replaced by a newer run");
        await prisma.syncJob.update({
          where: { id: JOB_ID },
          data: { processed, total, heartbeatAt: new Date() },
        });
      },
    });
    await finish(runId, {
      status: "done",
      result: result as unknown as Prisma.InputJsonValue,
    });
  } catch (error) {
    console.error("Order sync failed:", error);
    await finish(runId, {
      status: "failed",
      error: error instanceof Error ? error.message : "Unknown error",
    });
  } finally {
    if (state.orderSyncRun === runId) state.orderSyncRun = undefined;
  }
}

async function finish(runId: string, data: Prisma.SyncJobUpdateInput) {
  try {
    const job = await prisma.syncJob.findUnique({ where: { id: JOB_ID } });
    if (job?.runId !== runId) return;
    const now = new Date();
    await prisma.syncJob.update({
      where: { id: JOB_ID },
      data: { ...data, heartbeatAt: now, finishedAt: now },
    });
  } catch (error) {
    console.error("Could not save the order sync result:", error);
  }
}
