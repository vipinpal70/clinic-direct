"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusPill } from "@/components/shared/status-pill";
import { toast } from "@/lib/toast";

export interface RateRow {
  id: string;
  rate: number;
  effectiveFrom: string;
  effectiveFromUk: string;
  status: string;
  previousRate: number | null;
  reason: string | null;
  setByEmail: string;
  createdAtUk: string;
  cancelledByEmail: string | null;
  /** in force now / starts later / replaced / cancelled */
  state: "current" | "scheduled" | "past" | "cancelled";
}

interface Props {
  clinicId: string;
  clinicName: string;
  clinicCode: string;
  rates: RateRow[];
  /** Pre-fill: the default rule's rate (decision D5), if any. */
  suggestedRate: number | null;
  /** UK "now", to pre-fill the date and time. */
  nowUk: { date: string; time: string };
  canEdit: boolean;
  hasEmail: boolean;
}

const STATE_PILL: Record<RateRow["state"], { tone: "success" | "info" | "muted" | "warning"; label: string }> = {
  current: { tone: "success", label: "In force" },
  scheduled: { tone: "info", label: "Starts later" },
  past: { tone: "muted", label: "Replaced" },
  cancelled: { tone: "warning", label: "Cancelled" },
};

/** The clinic's commission rate: history, and setting a new one (admin and finance). */
export function CommissionRatePanel({
  clinicId,
  clinicName,
  clinicCode,
  rates,
  suggestedRate,
  nowUk,
  canEdit,
  hasEmail,
}: Props) {
  const router = useRouter();
  const [rate, setRate] = useState(suggestedRate !== null ? String(suggestedRate) : "");
  const [when, setWhen] = useState<"now" | "later">("now");
  const [date, setDate] = useState(nowUk.date);
  const [time, setTime] = useState(nowUk.time);
  const [reason, setReason] = useState("");
  const [reviewing, setReviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const current = rates.find((r) => r.state === "current");
  const scheduled = rates.filter((r) => r.state === "scheduled");
  const rateValue = Number(rate);
  const rateValid = rate.trim() !== "" && Number.isFinite(rateValue) && rateValue > 0 && rateValue <= 100;

  function review(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (!rateValid) return setError("Enter a rate above 0% and no more than 100%.");
    if (when === "later" && (!date || !time)) return setError("Choose the date and time it takes effect.");
    setReviewing(true);
  }

  async function finalise() {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/clinics/${clinicId}/commission-rates`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          rate: rateValue,
          effective: when === "now" ? "now" : { date, time },
          reason: reason.trim() || undefined,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error ?? "Could not finalise the rate.");
        setReviewing(false);
        return;
      }
      toast.success(`Rate finalised. ${clinicName} will be emailed shortly.`);
      setReviewing(false);
      setReason("");
      router.refresh();
    } catch {
      setError("Could not reach the server. Reload the page to check before trying again.");
    } finally {
      setSaving(false);
    }
  }

  async function cancel(id: string) {
    if (!window.confirm("Cancel this rate? It hasn't started, so no commission changes.")) return;
    const res = await fetch(`/api/commission-rates/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "cancel" }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return toast.error(body.error ?? "Could not cancel the rate.");
    toast.success("Scheduled rate cancelled");
    router.refresh();
  }

  return (
    <div className="space-y-6 p-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <div className="text-xs text-muted-foreground">Current rate</div>
          <div className="text-2xl font-semibold tabular-nums">{current ? `${current.rate}%` : "Not set"}</div>
          <div className="text-xs text-muted-foreground">
            {current
              ? `On all eligible products, since ${current.effectiveFromUk}`
              : "No commission is earned until a rate is finalised and in force."}
          </div>
        </div>
        {scheduled.length > 0 && (
          <div>
            <div className="text-xs text-muted-foreground">Scheduled</div>
            {scheduled.map((s) => (
              <div key={s.id} className="text-sm">
                <strong>{s.rate}%</strong> from {s.effectiveFromUk}
              </div>
            ))}
          </div>
        )}
      </div>

      {canEdit && (
        <form onSubmit={review} className="space-y-4 rounded-lg border border-border p-4">
          <h4 className="text-sm font-medium">Set a new rate</h4>
          {!hasEmail && (
            <p className="text-sm text-destructive">
              This clinic has no email address in Shopify, so it can&apos;t be told about a new rate. Add one there first.
            </p>
          )}
          <div className="grid gap-4 sm:grid-cols-[140px_1fr]">
            <div>
              <Label htmlFor="rate" className="text-xs">Rate (%)</Label>
              <Input
                id="rate"
                type="number"
                inputMode="decimal"
                min={0.01}
                max={100}
                step={0.01}
                value={rate}
                onChange={(e) => {
                  setRate(e.target.value);
                  setReviewing(false);
                }}
                className="mt-1.5"
                required
              />
            </div>
            <fieldset>
              <legend className="text-xs font-medium">Takes effect (UK time)</legend>
              <div className="mt-2 flex flex-wrap items-center gap-4 text-sm">
                <label className="flex items-center gap-2">
                  <input type="radio" name="when" checked={when === "now"} onChange={() => { setWhen("now"); setReviewing(false); }} />
                  Immediately
                </label>
                <label className="flex items-center gap-2">
                  <input type="radio" name="when" checked={when === "later"} onChange={() => { setWhen("later"); setReviewing(false); }} />
                  From
                </label>
                <Input
                  type="date"
                  aria-label="Effective date"
                  value={date}
                  min={nowUk.date}
                  disabled={when !== "later"}
                  onChange={(e) => { setDate(e.target.value); setReviewing(false); }}
                  className="h-9 w-40"
                />
                <Input
                  type="time"
                  aria-label="Effective time"
                  value={time}
                  disabled={when !== "later"}
                  onChange={(e) => { setTime(e.target.value); setReviewing(false); }}
                  className="h-9 w-28"
                />
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                It can&apos;t start in the past. Orders placed from this time earn the new rate.
              </p>
            </fieldset>
          </div>
          <div>
            <Label htmlFor="reason" className="text-xs">Reason (optional)</Label>
            <Input id="reason" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} className="mt-1.5" />
          </div>

          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}

          {reviewing ? (
            <div className="space-y-3 rounded-md bg-muted/50 p-3 text-sm" role="status">
              <p>
                Finalise <strong>{rateValue}%</strong> on all eligible products for <strong>{clinicName}</strong> ({clinicCode}),
                effective <strong>{when === "now" ? "immediately" : `${date} at ${time} UK time`}</strong>?
              </p>
              <p className="text-xs text-muted-foreground">
                A finalised rate can&apos;t be edited. The clinic is emailed the rate and effective time.
              </p>
              <div className="flex gap-2">
                <Button type="button" onClick={finalise} disabled={saving}>
                  {saving ? "Finalising…" : "Finalise rate"}
                </Button>
                <Button type="button" variant="outline" onClick={() => setReviewing(false)} disabled={saving}>
                  Back
                </Button>
              </div>
            </div>
          ) : (
            <Button type="submit" disabled={!hasEmail}>Review</Button>
          )}
        </form>
      )}

      <div>
        <h4 className="mb-2 text-sm font-medium">History</h4>
        {rates.length === 0 ? (
          <p className="text-sm text-muted-foreground">No rates yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border text-left text-xs text-muted-foreground">
                  <th className="py-2 pr-4 font-medium">Rate</th>
                  <th className="py-2 pr-4 font-medium">Effective from (UK)</th>
                  <th className="py-2 pr-4 font-medium">Previous</th>
                  <th className="py-2 pr-4 font-medium">Set by</th>
                  <th className="py-2 pr-4 font-medium">Status</th>
                  <th className="py-2 font-medium"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rates.map((r) => (
                  <tr key={r.id}>
                    <td className="py-2 pr-4 font-semibold tabular-nums">{r.rate}%</td>
                    <td className="py-2 pr-4 whitespace-nowrap">{r.effectiveFromUk}</td>
                    <td className="py-2 pr-4 tabular-nums text-muted-foreground">
                      {r.previousRate !== null ? `${r.previousRate}%` : "—"}
                    </td>
                    <td className="py-2 pr-4 text-xs">
                      {r.setByEmail}
                      <div className="text-muted-foreground">{r.createdAtUk}</div>
                      {r.reason && <div className="text-muted-foreground">{r.reason}</div>}
                    </td>
                    <td className="py-2 pr-4">
                      <StatusPill tone={STATE_PILL[r.state].tone}>{STATE_PILL[r.state].label}</StatusPill>
                      {r.cancelledByEmail && (
                        <div className="text-xs text-muted-foreground">by {r.cancelledByEmail}</div>
                      )}
                    </td>
                    <td className="py-2 text-right">
                      {canEdit && r.state === "scheduled" && (
                        <Button variant="outline" size="sm" onClick={() => cancel(r.id)}>Cancel</Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
