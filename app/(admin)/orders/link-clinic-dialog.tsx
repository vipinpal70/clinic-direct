"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { Link2, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { toast } from "@/lib/toast";

export interface ClinicOption {
  id: string;
  name: string;
  /** Clinic code, or the unique code when there is none. */
  code: string;
}

interface Props {
  orderId: string;
  orderNumber: string;
  /** Code on the order that no clinic uses, if any. */
  orderCode: string | null;
  currentClinicId: string | null;
  isManual: boolean;
  clinics: ClinicOption[];
}

/** Link an order to a clinic by hand, when its own code didn't do it. */
export function LinkClinicDialog({
  orderId,
  orderNumber,
  orderCode,
  currentClinicId,
  isManual,
  clinics,
}: Props) {
  const router = useRouter();
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState(currentClinicId ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const q = search.trim().toLowerCase();
  const matches = clinics.filter(
    (c) => !q || c.name.toLowerCase().includes(q) || c.code.toLowerCase().includes(q),
  );
  const visibleSelection = matches.some((c) => c.id === selected) ? selected : "";

  function onOpenChange(next: boolean) {
    setOpen(next);
    if (next) {
      setSearch("");
      setSelected(currentClinicId ?? "");
      setError(null);
    }
  }

  async function save(clinicId: string | null) {
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/orders/${orderId}/clinic`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clinicId }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.error ?? "Could not save. Please try again.");
        return;
      }
      toast.success(
        clinicId ? `Order ${orderNumber} linked` : `Manual link removed from ${orderNumber}`,
      );
      setOpen(false);
      router.refresh();
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm" aria-label={`Link order ${orderNumber} to a clinic`}>
          {currentClinicId ? <Pencil className="h-4 w-4" /> : <Link2 className="h-4 w-4" />}
          {currentClinicId ? "Edit" : "Link"}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Link order {orderNumber}</DialogTitle>
          <DialogDescription>
            {orderCode
              ? `This order has the code ${orderCode}, but no clinic uses it.`
              : "Choose the clinic this order belongs to."}{" "}
            A manual link stays until you change it, and the clinic earns commission if the
            order was placed after it became active.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div>
            <label htmlFor={`${fieldId}-search`} className="text-xs text-muted-foreground">
              Search clinics
            </label>
            <input
              id={`${fieldId}-search`}
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Name or code…"
              className="mt-1 h-9 w-full rounded-md border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40"
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-clinic`} className="text-xs text-muted-foreground">
              Clinic
            </label>
            <select
              id={`${fieldId}-clinic`}
              size={7}
              value={visibleSelection}
              onChange={(e) => setSelected(e.target.value)}
              className="mt-1 w-full rounded-md border border-input bg-background p-1 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40"
            >
              {matches.map((c) => (
                <option key={c.id} value={c.id} className="rounded px-2 py-1">
                  {c.code} · {c.name}
                </option>
              ))}
            </select>
            {matches.length === 0 && (
              <p className="mt-1 text-xs text-muted-foreground">
                {clinics.length === 0 ? "There are no clinics yet." : "No clinics match."}
              </p>
            )}
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
        </div>

        <DialogFooter>
          {isManual && (
            <Button variant="outline" disabled={saving} onClick={() => save(null)}>
              Remove manual link
            </Button>
          )}
          <Button
            disabled={
              saving || !visibleSelection || (isManual && visibleSelection === currentClinicId)
            }
            onClick={() => save(visibleSelection)}
          >
            {saving ? "Saving…" : "Save link"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
