import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { ApiError, handleApiError, requireRole } from "@/lib/api-utils";
import { finaliseRate, RateError } from "@/lib/commission-rates";
import { COMMISSION_ROLES } from "@/lib/roles";
import { ukLocalToUtc } from "@/lib/uk-time";

const OBJECT_ID = /^[a-f0-9]{24}$/i;

const finaliseSchema = z.object({
  rate: z.number(),
  /** "now", or a UK date and time. */
  effective: z.union([
    z.literal("now"),
    z.object({ date: z.string(), time: z.string() }),
  ]),
  reason: z.string().max(500).optional(),
});

interface Params {
  params: Promise<{ id: string }>;
}

// GET /api/clinics/:id/commission-rates — the clinic's full rate history.
export async function GET(_req: NextRequest, { params }: Params) {
  try {
    await requireRole(COMMISSION_ROLES);
    const { id } = await params;
    if (!OBJECT_ID.test(id)) throw new ApiError(404, "Clinic not found");
    const rates = await prisma.commissionRate.findMany({
      where: { clinicId: id },
      orderBy: { effectiveFrom: "desc" },
    });
    return NextResponse.json({ data: rates });
  } catch (error) {
    return handleApiError(error);
  }
}

// POST /api/clinics/:id/commission-rates — finalise a new rate. Admin, super
// admin and finance only. The clinic is emailed once the rate is saved.
export async function POST(req: NextRequest, { params }: Params) {
  try {
    const session = await requireRole(COMMISSION_ROLES);
    const { id } = await params;
    if (!OBJECT_ID.test(id)) throw new ApiError(404, "Clinic not found");
    const input = finaliseSchema.parse(await req.json());

    let effectiveFrom: Date | null = null;
    if (input.effective !== "now") {
      effectiveFrom = ukLocalToUtc(input.effective.date, input.effective.time);
      if (!effectiveFrom) {
        throw new ApiError(400, "Enter a valid UK date and time. (The hour skipped when the clocks go forward doesn't exist.)");
      }
    }

    const rate = await finaliseRate(
      { clinicId: id, rate: input.rate, effectiveFrom, reason: input.reason },
      { id: session.user.id, email: session.user.email ?? "unknown" },
    );
    return NextResponse.json({ data: rate }, { status: 201 });
  } catch (error) {
    if (error instanceof RateError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return handleApiError(error);
  }
}
