// Clinic statuses. Pure, safe for client components.
//
//   new        registered from Shopify; no finalised commission rate yet
//   active     has a finalised commission rate (lib/commission-rates.ts)
//   suspended  set by an admin
//   inactive   set by an admin
//
// `in_progress` and `pending` are left over from the removed agreement workflow;
// prisma/migrate-scheme-rules.ts converts them. Until then they read as New.

export const CLINIC_STATUSES = ["new", "active", "suspended", "inactive"] as const;

/** Statuses an admin can set by hand. Active needs a finalised rate instead. */
export const MANUAL_STATUSES = ["suspended", "inactive"] as const;

export function needsRate(status: string): boolean {
  return status === "new" || status === "in_progress" || status === "pending";
}

export const CLINIC_STATUS_LABEL: Record<string, string> = {
  new: "New",
  active: "Active",
  suspended: "Suspended",
  inactive: "Inactive",
  in_progress: "New",
  pending: "New",
};

export const CLINIC_STATUS_TONE: Record<string, "success" | "warning" | "destructive" | "info" | "muted"> = {
  new: "info",
  in_progress: "info",
  pending: "info",
  active: "success",
  suspended: "destructive",
  inactive: "muted",
};
