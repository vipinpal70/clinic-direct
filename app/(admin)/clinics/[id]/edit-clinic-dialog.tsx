"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Edit } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

interface Props {
  clinic: {
    id: string;
    website: string | null;
    notes: string | null;
    status: string;
    hasRate: boolean;
  };
  /** Admin, super admin and finance can change the status. */
  canChangeStatus: boolean;
}

const STATUS_OPTIONS = [
  { value: "active", label: "Active" },
  { value: "suspended", label: "Suspended" },
  { value: "inactive", label: "Inactive" },
];

/**
 * Edits the clinic's internal fields. Contact details, VAT and bank details come
 * from Shopify (edit them there); commission rates have their own section.
 */
export function EditClinicDialog({ clinic, canChangeStatus }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [website, setWebsite] = useState(clinic.website ?? "");
  const [notes, setNotes] = useState(clinic.notes ?? "");
  const [status, setStatus] = useState(clinic.status);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/clinics/${clinic.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          website,
          notes,
          ...(canChangeStatus && status !== clinic.status ? { status } : {}),
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.error ?? "Could not save the changes.");
        return;
      }
      setOpen(false);
      router.refresh();
    } catch {
      setError("Could not reach the server. Please try again.");
    } finally {
      setLoading(false);
    }
  }

  const statusChoices = STATUS_OPTIONS.filter((o) => o.value !== "active" || clinic.hasRate);

  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Edit className="h-4 w-4" />
        Edit
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Edit clinic</DialogTitle>
            <DialogDescription>
              Name, contact, VAT and bank details come from Shopify. Change them there.
            </DialogDescription>
          </DialogHeader>
          <form className="space-y-4" onSubmit={onSubmit}>
            <div>
              <Label htmlFor="clinic-website" className="text-xs">Website</Label>
              <Input
                id="clinic-website"
                type="url"
                value={website}
                onChange={(e) => setWebsite(e.target.value)}
                placeholder="https://…"
                className="mt-1.5"
              />
            </div>
            <div>
              <Label htmlFor="clinic-notes" className="text-xs">Internal notes</Label>
              <textarea
                id="clinic-notes"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                rows={4}
                className="mt-1.5 w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40"
              />
            </div>
            {canChangeStatus && clinic.status !== "new" && (
              <div>
                <Label htmlFor="clinic-status" className="text-xs">Status</Label>
                <select
                  id="clinic-status"
                  value={status}
                  onChange={(e) => setStatus(e.target.value)}
                  className="mt-1.5 h-9 w-full rounded-md border border-input bg-background px-3 text-sm focus:outline-none focus:ring-2 focus:ring-ring/40"
                >
                  {statusChoices.map((o) => (
                    <option key={o.value} value={o.value}>{o.label}</option>
                  ))}
                </select>
                <p className="mt-1 text-xs text-muted-foreground">
                  Suspended and inactive clinics don&apos;t get new monthly commission records.
                </p>
              </div>
            )}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={loading}>
                Cancel
              </Button>
              <Button type="submit" disabled={loading}>
                {loading ? "Saving…" : "Save"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}
