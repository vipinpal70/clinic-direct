// Central role → allowed-path rules, used by middleware (redirects) and the
// sidebar (nav). API routes enforce roles themselves with requireRole().

export type Role =
  | "super_admin"
  | "admin"
  | "finance"
  | "support"
  | "read_only";

/** Roles with admin-level access. */
export const ADMIN_ROLES = ["super_admin", "admin"] as const;

/** Roles that may view, set and finalise commission rates and approve commission. */
export const COMMISSION_ROLES = ["super_admin", "admin", "finance"] as const;

/** Paths a finance user is allowed to open (prefix match). */
const FINANCE_ALLOWED = ["/invoices", "/profile", "/commission", "/clinics", "/reminders", "/approvals"];

/** Paths only ADMIN_ROLES may open: raw webhook data, and publishing Scheme Rules. */
const ADMIN_ONLY = ["/audit", "/scheme-rules"];

/** Paths only COMMISSION_ROLES may open. */
const COMMISSION_ONLY = ["/reminders"];

/** Where a blocked finance user is sent. */
export const FINANCE_HOME = "/invoices";

const matches = (pathname: string, prefixes: string[]) =>
  prefixes.some((p) => pathname === p || pathname.startsWith(p + "/"));

export function isAdminRole(role: string | undefined): boolean {
  return (ADMIN_ROLES as readonly string[]).includes(role ?? "");
}

export function isCommissionRole(role: string | undefined): boolean {
  return (COMMISSION_ROLES as readonly string[]).includes(role ?? "");
}

export function canAccessPath(role: string | undefined, pathname: string): boolean {
  if (matches(pathname, ADMIN_ONLY) && !isAdminRole(role)) return false;
  if (matches(pathname, COMMISSION_ONLY) && !isCommissionRole(role)) return false;
  if (role === "finance") return matches(pathname, FINANCE_ALLOWED);
  return true;
}

/** Landing page for a user who hit a path their role can't open. */
export function homeFor(role: string | undefined): string {
  return role === "finance" ? FINANCE_HOME : "/";
}
