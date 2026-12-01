"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Eye, RefreshCw } from "lucide-react";
import { SectionCard } from "@/components/shared/section-card";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { relativeTime } from "@/lib/utils";
import type { OrderSyncResult } from "@/lib/order-sync";

interface Job {
  status: "running" | "done" | "failed" | "interrupted";
  preview: boolean;
  processed: number;
  total: number;
  result: OrderSyncResult | null;
  error: string | null;
  startedBy: string;
  startedAt: string;
}

const POLL_MS = 2000;

/** Starts the order sync and shows its progress and results. Admins only. */
export function SyncPanel() {
  const router = useRouter();
  const [job, setJob] = useState<Job | null>(null);
  const [starting, setStarting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wasRunning = useRef(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/orders/sync", { cache: "no-store" });
      if (!res.ok) throw new Error();
      const { data } = (await res.json()) as { data: Job | null };
      setJob(data);
      setError(null);
      const running = data?.status === "running";
      // Show the new links as soon as a real run finishes.
      if (wasRunning.current && !running && data && !data.preview) router.refresh();
      wasRunning.current = running;
    } catch {
      setError("Could not load the sync status. Retrying…");
    }
  }, [router]);

  useEffect(() => {
    void load();
  }, [load]);

  const running = job?.status === "running";
  useEffect(() => {
    if (!running && !error) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [running, error, load]);

  async function start(preview: boolean) {
    setConfirming(false);
    setStarting(true);
    setError(null);
    try {
      const res = await fetch("/api/orders/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ preview }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) setError(body.error ?? "Could not start the sync");
      else {
        setJob(body.data);
        wasRunning.current = true;
      }
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setStarting(false);
    }
  }

  const busy = starting || running;
  const pct = job && job.total > 0 ? Math.round((job.processed / job.total) * 100) : 0;

  return (
    <SectionCard
      title="Synchronize orders"
      description="Refreshes every saved order's products, totals and status, and links it to its clinic. Manual links are kept."
      actions={
        <>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => start(true)}>
            <Eye className="h-4 w-4" />
            Preview
          </Button>
          <Button size="sm" disabled={busy} onClick={() => setConfirming(true)}>
            <RefreshCw className={`h-4 w-4 ${running ? "motion-safe:animate-spin" : ""}`} />
            {running ? "Running…" : "Start synchronization"}
          </Button>
        </>
      }
    >
      {(job || error) && (
        <div className="space-y-3 p-5 text-sm" aria-live="polite">
          {error && <p className="text-destructive">{error}</p>}
          {job && running && (
            <div className="space-y-1.5">
              <div className="flex justify-between text-xs text-muted-foreground">
                <span>{job.preview ? "Previewing" : "Synchronizing"}. You can leave this page.</span>
                <span className="tabular-nums">
                  {job.processed} / {job.total}
                </span>
              </div>
              <progress
                className="h-2 w-full accent-primary"
                value={pct}
                max={100}
                aria-label="Sync progress"
              />
            </div>
          )}
          {job && !running && (
            <p className="text-xs text-muted-foreground">
              Last {job.preview ? "preview" : "synchronization"}: {relativeTime(job.startedAt)} by{" "}
              {job.startedBy}
            </p>
          )}
          {job?.status === "interrupted" && (
            <p className="text-warning-foreground">
              This run stopped after {job.processed} of {job.total} orders, probably because the
              server restarted. It&apos;s safe to start it again.
            </p>
          )}
          {job?.status === "failed" && (
            <p className="text-destructive">
              The run failed after {job.processed} orders: {job.error}. It&apos;s safe to start it
              again.
            </p>
          )}
          {job?.status === "done" && job.result && (
            <Result result={job.result} preview={job.preview} />
          )}
        </div>
      )}

      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Start synchronization?</DialogTitle>
            <DialogDescription>
              Every saved order gets its latest products, totals and status, and is checked
              against its own clinic code. Orders with no code, or
              with a code no clinic uses, are unlinked unless you linked them by hand. When an
              order&apos;s clinic or total changes, its commission is recalculated. Run a preview
              first to see the changes.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button onClick={() => start(false)}>Start synchronization</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SectionCard>
  );
}

function Result({ result: r, preview }: { result: OrderSyncResult; preview: boolean }) {
  const changed = r.linked + r.moved + r.unlinked;
  const stats: [string, number][] = [
    ["Checked", r.checked],
    [preview ? "Details to update" : "Details updated", r.detailsUpdated ?? 0],
    [preview ? "Would be linked" : "Linked", r.linked],
    [preview ? "Would move clinic" : "Moved clinic", r.moved],
    [preview ? "Would be unlinked" : "Unlinked", r.unlinked],
    ["Same clinic", r.unchanged],
    ["Manual links kept", r.manualKept],
    ["No clinic code", r.withoutCode],
    ["Code not matched", r.unmatchedCode],
    ["Not verified (left as is)", r.notVerified],
    ["Failed", r.failed],
  ];
  const codes = Object.entries(r.unmatchedCodes).sort((a, b) => b[1] - a[1]);

  return (
    <div className="space-y-3">
      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-5">
        {stats.map(([label, value]) => (
          <div key={label}>
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd
              className={`font-semibold tabular-nums ${label === "Failed" && value > 0 ? "text-destructive" : ""}`}
            >
              {value}
            </dd>
          </div>
        ))}
      </dl>
      {r.warnings.map((w) => (
        <p key={w} className="text-xs text-warning-foreground">
          {w}
        </p>
      ))}
      {codes.length > 0 && (
        <p className="break-words text-xs text-muted-foreground">
          Codes no clinic uses:{" "}
          {codes
            .slice(0, 20)
            .map(([code, n]) => `${code} (${n})`)
            .join(", ")}
          {codes.length > 20 && ` and ${codes.length - 20} more`}
        </p>
      )}
      {r.changes.length > 0 && (
        <details>
          <summary className="cursor-pointer text-xs font-medium">
            {preview ? "Show planned changes" : "Show changes"} ({changed})
          </summary>
          <div className="mt-2 max-h-72 overflow-auto rounded-md border border-border">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-border text-left text-muted-foreground">
                  <th className="px-3 py-2 font-medium">Order</th>
                  <th className="py-2 font-medium">From</th>
                  <th className="py-2 pr-3 font-medium">To</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border font-mono">
                {r.changes.map((c, i) => (
                  <tr key={`${c.order}-${i}`}>
                    <td className="px-3 py-1.5">{c.order}</td>
                    <td className="py-1.5">{c.from ?? "Not linked"}</td>
                    <td className="py-1.5 pr-3">{c.to ?? "Not linked"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {changed > r.changes.length && (
            <p className="mt-1 text-xs text-muted-foreground">
              Showing the first {r.changes.length} of {changed}.
            </p>
          )}
        </details>
      )}
      {!preview && (changed > 0 || r.detailsUpdated > 0) && (
        <p className="text-xs text-muted-foreground">
          Monthly commission records don&apos;t update by themselves. Review the affected months on
          the Commission page.
        </p>
      )}
    </div>
  );
}
