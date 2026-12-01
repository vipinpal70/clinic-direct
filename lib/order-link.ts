import { prisma } from "@/lib/prisma";
import { findClinicByCode } from "@/lib/clinic-code";
import { orderCommission } from "@/lib/commission";
import type { ClinicCodeRead } from "@/lib/shopify-transform";

// The one set of rules for which clinic an order belongs to, used by webhooks,
// API pulls, the sync and manual edits.
//
// `Order.clinicLink` records how the current link was decided:
//   payload  the order's own clinic code matched a clinic
//   manual   an admin chose the clinic; nothing automatic changes it
//   none     the order was checked: no code, or no clinic has that code
//   (unset)  saved before links were tracked and not checked yet

export interface OrderLink {
  clinicId: string | null;
  clinicLink: string | null;
  /** Code read from the order itself, even when no clinic matches it. */
  clinicCode: string | null;
}

export const ORDER_LINK_SELECT = { clinicId: true, clinicLink: true, clinicCode: true } as const;

/**
 * The clinic for the value an order carries: a clinic code or, from some
 * `clinic_id_` tags, the clinic's Shopify customer id. Codes are tried first.
 * Patient rows from older imports never match.
 */
async function findLinkableClinic(value: string) {
  const byCode = await findClinicByCode(value);
  if (byCode && byCode.tag !== "client") return byCode;

  if (!/^\d{10,20}$/.test(value)) return null;
  const byShopifyId = await prisma.clinic.findFirst({ where: { shopifyCustomerId: value } });
  return byShopifyId && byShopifyId.tag !== "client" ? byShopifyId : null;
}

export async function resolveOrderLink(
  existing: OrderLink | null,
  read: ClinicCodeRead,
): Promise<OrderLink> {
  const current: OrderLink = {
    clinicId: existing?.clinicId ?? null,
    clinicLink: existing?.clinicLink ?? null,
    clinicCode: existing?.clinicCode ?? null,
  };

  // The payload didn't include the fields that carry a code: learn nothing.
  if (!read.known) return current;

  if (current.clinicLink === "manual" && current.clinicId) {
    return { ...current, clinicCode: read.code };
  }
  if (!read.code) return { clinicId: null, clinicLink: "none", clinicCode: null };

  // Already matched by this same code: keep it, so a clinic changing its code
  // (or another clinic taking it over) doesn't move past orders.
  if (
    current.clinicLink === "payload" &&
    current.clinicId &&
    current.clinicCode === read.code
  ) {
    return current;
  }

  const clinic = await findLinkableClinic(read.code);
  return clinic
    ? { clinicId: clinic.id, clinicLink: "payload", clinicCode: read.code }
    : { clinicId: null, clinicLink: "none", clinicCode: read.code };
}

/** Commission to store on an order for the clinic it is linked to (0 if none). */
export async function commissionForLink(
  clinicId: string | null,
  total: number,
  placedAt: Date,
): Promise<{ commissionPct: number; commission: number }> {
  const clinic = clinicId
    ? await prisma.clinic.findUnique({
        where: { id: clinicId },
        select: { id: true, status: true, activatedAt: true },
      })
    : null;
  if (!clinic) return { commissionPct: 0, commission: 0 };
  return orderCommission(clinic, total, placedAt);
}
