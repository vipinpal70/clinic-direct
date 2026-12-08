"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { toast } from "@/lib/toast";

/** Puts a failed email back in the queue. */
export function RetryEmailButton({ id }: { id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  async function retry() {
    setBusy(true);
    const res = await fetch(`/api/notifications/${id}/retry`, { method: "POST" });
    setBusy(false);
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      return toast.error(body.error ?? "Could not retry the email.");
    }
    toast.success("Email queued again");
    router.refresh();
  }
  return (
    <Button variant="outline" size="sm" onClick={retry} disabled={busy}>
      {busy ? "Queuing…" : "Retry"}
    </Button>
  );
}
