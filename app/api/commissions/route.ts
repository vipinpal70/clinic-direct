import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireSession, handleApiError, ApiError } from "@/lib/api-utils";
import { PERIOD, runCommission } from "@/lib/commission-run";
import { logAudit, ipFromRequest } from "@/lib/audit";

const runSchema = z.object({
  period: z.string().regex(PERIOD),
  /** true = return what would change without saving anything. */
  preview: z.boolean().default(false),
});

// One saving run at a time in this process: two at once could each create a
// record for the same clinic and month.
const state = globalThis as unknown as { commissionRunActive?: boolean };

export async function GET(req: NextRequest) {
  try {
    await requireSession();
    const { searchParams } = new URL(req.url);
    const period = searchParams.get("period");
    const status = searchParams.get("status");
    const clinicId = searchParams.get("clinicId");

    const where: Prisma.CommissionWhereInput = {};
    if (period) where.period = period;
    if (status) where.status = status as Prisma.CommissionWhereInput["status"];
    if (clinicId) where.clinicId = clinicId;

    const commissions = await prisma.commission.findMany({
      where,
      include: { clinic: { select: { name: true, code: true, clinicCode: true } } },
      orderBy: [{ period: "desc" }, { createdAt: "desc" }],
    });

    return NextResponse.json({ data: commissions });
  } catch (error) {
    return handleApiError(error);
  }
}

/**
 * Recalculates one month's commission, or previews it. Only unpaid, uninvoiced
 * records can change. See lib/commission-run.ts for the rules.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession();
    const { period, preview } = runSchema.parse(await req.json());
    const user = { id: session.user.id, email: session.user.email ?? "unknown" };
    const ipAddress = ipFromRequest(req);

    if (preview) {
      const data = await runCommission({ period, apply: false, user, ipAddress });
      return NextResponse.json({ data });
    }

    if (state.commissionRunActive) {
      throw new ApiError(409, "Commission is already being recalculated. Please try again shortly.");
    }
    state.commissionRunActive = true;
    try {
      const data = await runCommission({ period, apply: true, user, ipAddress });
      await logAudit({
        userId: user.id,
        userEmail: user.email,
        action: "commission.run.completed",
        target: period,
        newValue: `${data.created} new, ${data.updated} updated, ${data.zeroed} set to 0, ${data.locked} locked, ${data.review.length} to review, ${data.failed} failed`,
        ipAddress,
      });
      return NextResponse.json({ data }, { status: 201 });
    } finally {
      state.commissionRunActive = false;
    }
  } catch (error) {
    return handleApiError(error);
  }
}
