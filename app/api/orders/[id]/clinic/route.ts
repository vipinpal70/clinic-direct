import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { ApiError, handleApiError, requireRole } from "@/lib/api-utils";
import { ipFromRequest, logAudit } from "@/lib/audit";
import { orderCommission } from "@/lib/commission";
import { resolveOrderLink, type OrderLink } from "@/lib/order-link";
import { ADMIN_ROLES } from "@/lib/roles";
import { displayClinicCode } from "@/lib/utils";

const OBJECT_ID = /^[a-f0-9]{24}$/i;

const linkSchema = z.object({
  /** Clinic to link to, or null to remove a manual link. */
  clinicId: z.string().regex(OBJECT_ID).nullable(),
});

interface Params {
  params: Promise<{ id: string }>;
}

const CLINIC_LABEL = { name: true, code: true, clinicCode: true } as const;

// PATCH /api/orders/:id/clinic { clinicId } — link an order to a clinic by hand.
// Admins only, because it decides who earns commission. Orders already linked by
// their own clinic code can't be changed here.
export async function PATCH(req: NextRequest, { params }: Params) {
  try {
    const session = await requireRole(ADMIN_ROLES);
    const { id } = await params;
    if (!OBJECT_ID.test(id)) throw new ApiError(404, "Order not found");
    const { clinicId } = linkSchema.parse(await req.json());

    const order = await prisma.order.findUnique({
      where: { id },
      include: { clinic: { select: CLINIC_LABEL } },
    });
    if (!order) throw new ApiError(404, "Order not found");
    if (order.clinicLink === "payload" && order.clinicId) {
      throw new ApiError(
        409,
        "This order is linked by its own clinic code, so it can't be changed by hand",
      );
    }

    let next: OrderLink;
    if (clinicId) {
      const clinic = await prisma.clinic.findUnique({ where: { id: clinicId } });
      if (!clinic || clinic.tag === "client") throw new ApiError(404, "Clinic not found");
      next = { clinicId, clinicLink: "manual", clinicCode: order.clinicCode };
    } else {
      // Back to automatic: use the order's own code if we have it. Without one,
      // leave it unchecked so the next sync looks for the code again.
      next = order.clinicCode
        ? await resolveOrderLink(null, { known: true, code: order.clinicCode })
        : { clinicId: null, clinicLink: null, clinicCode: null };
    }

    const updated = await prisma.order.update({
      where: { id },
      data: {
        ...next,
        ...(await orderCommission(next.clinicId, order)),
      },
      include: { clinic: { select: CLINIC_LABEL } },
    });

    await logAudit({
      userId: session.user.id,
      userEmail: session.user.email ?? "unknown",
      action: clinicId ? "order.clinic.linked" : "order.clinic.unlinked",
      target: order.number,
      prevValue: displayClinicCode(order.clinic) ?? "not linked",
      newValue: displayClinicCode(updated.clinic) ?? "not linked",
      ipAddress: ipFromRequest(req),
    });

    return NextResponse.json({ data: updated });
  } catch (error) {
    return handleApiError(error);
  }
}
