"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { toast } from "@/lib/toast";

const ACTIONS: Record<string, { to: string; label: string; confirm?: string }[]> = {
  payable: [
    { to: "approved", label: "Approve" },
    { to: "cancelled", label: "Cancel", confirm: "Cancel this month's commission? A cancelled month stays cancelled when recalculating." },
  ],
  approved: [
    { to: "paid", label: "Mark paid", confirm: "Mark this month as paid? This can't be undone." },
    { to: "payable", label: "Reopen" },
  ],
  cancelled: [{ to: "payable", label: "Reopen" }],
  paid: [],
};

/** Approve / cancel / mark paid a monthly commission record (admin and finance). */
export function CommissionStatusActions({ id, status, invoiced }: { id: string; status: string; invoiced: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const actions = (ACTIONS[status] ?? []).filter((a) => !invoiced || a.to === "paid");

  async function change(to: string, confirmText?: string) {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    const res = await fetch(`/api/commissions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: to }),
    });
    setBusy(false);
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return toast.error(body.error ?? "Could not update this record.");
    toast.success(`Marked ${to}`);
    router.refresh();
  }

  if (actions.length === 0) return null;
  return (
    <div className="flex justify-end gap-1.5">
      {actions.map((a) => (
        <Button key={a.to} variant={a.to === "approved" ? "default" : "outline"} size="sm" disabled={busy} onClick={() => change(a.to, a.confirm)}>
          {a.label}
        </Button>
      ))}
    </div>
  );
}
