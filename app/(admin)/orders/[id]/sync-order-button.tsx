"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { toast } from "@/lib/toast";

/** Refresh this order's details and clinic link. */
export function SyncOrderButton({ orderId }: { orderId: string }) {
  const router = useRouter();
  const [syncing, setSyncing] = useState(false);

  async function sync() {
    setSyncing(true);
    try {
      const res = await fetch(`/api/orders/${orderId}/sync`, { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body.error ?? "Could not sync this order");
        return;
      }
      const { detailsChanged, clinicChanged, source } = body.data;
      const from = source === "audit" ? " from the last saved webhook" : "";
      toast.success(
        detailsChanged || clinicChanged
          ? `Order updated${from}`
          : "Order is already up to date",
      );
      router.refresh();
    } catch {
      toast.error("Could not reach the server. Please try again.");
    } finally {
      setSyncing(false);
    }
  }

  return (
    <Button size="sm" onClick={sync} disabled={syncing}>
      <RefreshCw className={`h-4 w-4 ${syncing ? "motion-safe:animate-spin" : ""}`} />
      {syncing ? "Syncing…" : "Sync this order"}
    </Button>
  );
}
