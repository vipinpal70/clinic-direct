import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getClinicWithStats } from "@/lib/stats";
import { requireRole, requireSession, handleApiError, ApiError } from "@/lib/api-utils";
import { logAudit, ipFromRequest } from "@/lib/audit";
import { MANUAL_STATUSES } from "@/lib/clinic-status";
import { COMMISSION_ROLES } from "@/lib/roles";

// Contact details, VAT and bank details come from Shopify and would be
// overwritten by its next webhook, so only internal fields can be edited here.
// Commission rates have their own routes (lib/commission-rates.ts).
const updateClinicSchema = z
  .object({
    website: z.string().url().optional().or(z.literal("")),
    notes: z.string().max(5000).optional(),
    // Suspend or deactivate; "active" re-activates a clinic that has a rate.
    status: z.enum([...MANUAL_STATUSES, "active"]).optional(),
  })
  .strict();

interface Params {
  params: Promise<{ id: string }>;
}

export async function GET(_req: NextRequest, { params }: Params) {
  try {
    await requireSession();
    const { id } = await params;
    const clinic = await getClinicWithStats(id);
    if (!clinic) throw new ApiError(404, "Clinic not found");
    return NextResponse.json({ data: clinic });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function PATCH(req: NextRequest, { params }: Params) {
  try {
    const session = await requireSession();
    const { id } = await params;
    const input = updateClinicSchema.parse(await req.json());
    if (input.status !== undefined) await requireRole(COMMISSION_ROLES);

    const existing = await prisma.clinic.findUnique({ where: { id } });
    if (!existing) throw new ApiError(404, "Clinic not found");

    if (input.status === "active" && existing.status !== "active") {
      const hasRate = await prisma.commissionRate.count({ where: { clinicId: id, status: "final" } });
      if (!hasRate) {
        throw new ApiError(400, "Set and finalise a commission rate first. That makes the clinic active.");
      }
    }

    const clinic = await prisma.clinic.update({
      where: { id },
      data: { ...input, website: input.website || undefined },
    });

    if (input.status && input.status !== existing.status) {
      await logAudit({
        userId: session.user.id,
        userEmail: session.user.email ?? "unknown",
        action: "clinic.status.updated",
        target: clinic.name,
        prevValue: existing.status,
        newValue: clinic.status,
        ipAddress: ipFromRequest(req),
      });
    }

    return NextResponse.json({ data: clinic });
  } catch (error) {
    return handleApiError(error);
  }
}

export async function DELETE(req: NextRequest, { params }: Params) {
  try {
    const session = await requireSession();
    const { id } = await params;

    // Clean up relations first to prevent orphaned records in MongoDB
    await prisma.order.deleteMany({ where: { clinicId: id } });
    await prisma.commission.deleteMany({ where: { clinicId: id } });
    await prisma.invoice.deleteMany({ where: { clinicId: id } });

    const clinic = await prisma.clinic.delete({ where: { id } });

    await logAudit({
      userId: session.user.id,
      userEmail: session.user.email ?? "unknown",
      action: "clinic.deleted",
      target: clinic.name,
      ipAddress: ipFromRequest(req),
    });

    return NextResponse.json({ data: clinic });
  } catch (error) {
    return handleApiError(error);
  }
}
