import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ApiError, handleApiError, requireRole } from "@/lib/api-utils";
import { cancelRate, RateError } from "@/lib/commission-rates";
import { COMMISSION_ROLES } from "@/lib/roles";

const schema = z.object({ action: z.literal("cancel") });

interface Params {
  params: Promise<{ id: string }>;
}

// PATCH /api/commission-rates/:id { action: "cancel" } — cancel a rate that
// hasn't started yet. Admin, super admin and finance only.
export async function PATCH(req: NextRequest, { params }: Params) {
  try {
    const session = await requireRole(COMMISSION_ROLES);
    const { id } = await params;
    if (!/^[a-f0-9]{24}$/i.test(id)) throw new ApiError(404, "Rate not found");
    schema.parse(await req.json());
    const rate = await cancelRate(id, { id: session.user.id, email: session.user.email ?? "unknown" });
    return NextResponse.json({ data: rate });
  } catch (error) {
    if (error instanceof RateError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return handleApiError(error);
  }
}
