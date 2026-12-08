"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/lib/toast";

export function PublishForm() {
  const router = useRouter();
  const [version, setVersion] = useState("");
  const [title, setTitle] = useState("");
  const [documentUrl, setDocumentUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!window.confirm(`Publish version ${version}? It becomes the current Scheme Rules straight away and can't be removed.`)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/scheme-rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ version, title, documentUrl }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return setError(body.error ?? "Could not publish this version.");
      toast.success(`Version ${version} published`);
      setVersion("");
      setTitle("");
      setDocumentUrl("");
      router.refresh();
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-4 p-5 md:grid-cols-[160px_1fr]">
      <div>
        <Label htmlFor="sr-version" className="text-xs">Version</Label>
        <Input id="sr-version" value={version} onChange={(e) => setVersion(e.target.value)} placeholder="2026-01" className="mt-1.5" required maxLength={40} />
      </div>
      <div>
        <Label htmlFor="sr-title" className="text-xs">Title</Label>
        <Input id="sr-title" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Clinic Direct Scheme Rules" className="mt-1.5" required maxLength={200} />
      </div>
      <div className="md:col-span-2">
        <Label htmlFor="sr-url" className="text-xs">Document link</Label>
        <Input id="sr-url" type="url" value={documentUrl} onChange={(e) => setDocumentUrl(e.target.value)} placeholder="https://…" className="mt-1.5" required />
        <p className="mt-1 text-xs text-muted-foreground">
          The page or PDF your Shopify form shows. Clinics must accept this exact version name in Shopify.
        </p>
      </div>
      {error && <p role="alert" className="text-sm text-destructive md:col-span-2">{error}</p>}
      <div className="md:col-span-2">
        <Button type="submit" disabled={busy}>{busy ? "Publishing…" : "Publish version"}</Button>
      </div>
    </form>
  );
}
