"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Settings2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { currencyExact } from "@/lib/utils";
import type { CommissionRunResult } from "@/lib/commission-run";

const amount = (n: number | null) => (n === null ? "—" : currencyExact(n));

/** Previews a month's recalculation, then saves it once confirmed. */
export function RecalculateButton({ period }: { period: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [result, setResult] = useState<CommissionRunResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function run(preview: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/commissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ period, preview }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Could not recalculate. Please try again.");
        return;
      }
      setResult(body.data);
      if (!preview) {
        setSaved(true);
        router.refresh();
      }
    } catch {
      setError("Could not reach the server. Reload the page to check before trying again.");
    } finally {
      setBusy(false);
    }
  }

  function start() {
    setOpen(true);
    setSaved(false);
    setResult(null);
    void run(true);
  }

  const changes = result?.changes ?? [];

  return (
    <>
      <Button variant="outline" size="sm" onClick={start}>
        <Settings2 className="h-4 w-4" />
        Recalculate
      </Button>

      <Dialog open={open} onOpenChange={(next) => !busy && setOpen(next)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              {saved ? `${period} recalculated` : `Recalculate ${period}`}
            </DialogTitle>
            <DialogDescription>
              Only unpaid commission can change. Approved, paid, cancelled and invoiced
              months are locked.
            </DialogDescription>
          </DialogHeader>

          <div className="max-h-[60vh] space-y-4 overflow-y-auto text-sm" aria-live="polite">
            {error && (
              <p role="alert" className="text-destructive">
                {error}
              </p>
            )}
            {busy && !result && <p className="text-muted-foreground">Checking orders…</p>}

            {result && (
              <>
                <p>
                  {saved ? "Saved: " : "This would save: "}
                  <strong>{result.created}</strong> new, <strong>{result.updated}</strong>{" "}
                  updated and <strong>{result.zeroed}</strong> set to £0.{" "}
                  <span className="text-muted-foreground">
                    {result.unchanged} unchanged, {result.locked} locked
                    {result.failed > 0 && `, ${result.failed} failed`}.
                  </span>
                </p>

                {result.review.length > 0 && (
                  <section className="rounded-md bg-warning/15 p-3 text-warning-foreground">
                    <h3 className="font-medium">Needs your review (not changed)</h3>
                    <ul className="mt-2 space-y-2 text-xs">
                      {result.review.map((r, i) => (
                        <li key={i}>
                          <span className="font-medium">{r.clinic}:</span> {r.reason}
                          {(r.saved !== null || r.calculated !== null) && (
                            <span className="block tabular-nums">
                              Saved {amount(r.saved)} · Expected {amount(r.calculated)}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {changes.length > 0 ? (
                  <table className="w-full text-xs">
                    <thead>
                      <tr className="border-b border-border text-left text-muted-foreground">
                        <th className="py-2 pr-3 font-medium">Clinic</th>
                        <th className="py-2 pr-3 text-right font-medium">Before</th>
                        <th className="py-2 text-right font-medium">After</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-border">
                      {changes.map((c, i) => (
                        <tr key={i}>
                          <td className="py-2 pr-3">
                            {c.clinic}
                            {c.note && (
                              <span className="block text-muted-foreground">{c.note}</span>
                            )}
                          </td>
                          <td className="py-2 pr-3 text-right tabular-nums">
                            {c.from === null ? "New" : currencyExact(c.from)}
                          </td>
                          <td className="py-2 text-right font-medium tabular-nums">
                            {currencyExact(c.to)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <p className="text-muted-foreground">There was nothing to change.</p>
                )}
              </>
            )}
          </div>

          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              {saved ? "Close" : "Cancel"}
            </Button>
            {!saved && error && !result && (
              <Button disabled={busy} onClick={() => run(true)}>
                Try again
              </Button>
            )}
            {!saved && changes.length > 0 && (
              <Button disabled={busy} onClick={() => run(false)}>
                {busy ? "Saving…" : "Save changes"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
