import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { requireRole, handleApiError, ApiError } from "@/lib/api-utils";
import { logAudit, ipFromRequest } from "@/lib/audit";
import { COMMISSION_ROLES } from "@/lib/roles";

const updateSchema = z.object({
  status: z.enum(["payable", "approved", "paid", "cancelled"]).optional(),
  notes: z.string().max(2000).optional(),
});

/** Status changes allowed from each status. Paid is final. */
const ALLOWED: Record<string, string[]> = {
  payable: ["approved", "cancelled"],
  approved: ["payable", "paid", "cancelled"],
  cancelled: ["payable"],
  paid: [],
};

interface Params {
  params: Promise<{ id: string }>;
}

// PATCH /api/commissions/:id — approve, cancel, reopen or mark a month paid.
// Admin, super admin and finance only. Invoiced records can only be marked paid.
export async function PATCH(req: NextRequest, { params }: Params) {
  try {
    const session = await requireRole(COMMISSION_ROLES);
    const { id } = await params;
    if (!/^[a-f0-9]{24}$/i.test(id)) throw new ApiError(404, "Commission record not found");
    const input = updateSchema.parse(await req.json());

    const existing = await prisma.commission.findUnique({ where: { id } });
    if (!existing) throw new ApiError(404, "Commission record not found");

    if (input.status && input.status !== existing.status) {
      if (!ALLOWED[existing.status]?.includes(input.status)) {
        throw new ApiError(409, `A ${existing.status} record can't be changed to ${input.status}.`);
      }
      if (existing.invoiceId && input.status !== "paid") {
        throw new ApiError(409, "This month has been invoiced, so it can only be marked paid.");
      }
      if (input.status === "approved" && existing.commission <= 0) {
        throw new ApiError(409, "There's no commission to approve for this month.");
      }
    }

    // Only apply if nobody changed the status in the meantime.
    const commission = await prisma.commission.update({
      where: { id, status: existing.status },
      data: input,
    });

    if (input.status && input.status !== existing.status) {
      await logAudit({
        userId: session.user.id,
        userEmail: session.user.email ?? "unknown",
        action: "commission.status.updated",
        target: `${commission.period} · ${commission.clinicId}`,
        prevValue: existing.status,
        newValue: commission.status,
        ipAddress: ipFromRequest(req),
      });
    }

    return NextResponse.json({ data: commission });
  } catch (error) {
    return handleApiError(error);
  }
}
