import { NextRequest, NextResponse } from "next/server";
import { ApiError, handleApiError, requireRole } from "@/lib/api-utils";
import { ipFromRequest, logAudit } from "@/lib/audit";
import { COMMISSION_ROLES } from "@/lib/roles";
import { retryNotification } from "@/lib/worker";

interface Params {
  params: Promise<{ id: string }>;
}

// POST /api/notifications/:id/retry — put a failed email back in the queue.
export async function POST(req: NextRequest, { params }: Params) {
  try {
    const session = await requireRole(COMMISSION_ROLES);
    const { id } = await params;
    if (!/^[a-f0-9]{24}$/i.test(id)) throw new ApiError(404, "Email not found");
    if (!(await retryNotification(id))) throw new ApiError(409, "Only failed emails can be retried.");
    await logAudit({
      userId: session.user.id,
      userEmail: session.user.email ?? "unknown",
      action: "notification.retried",
      target: id,
      ipAddress: ipFromRequest(req),
    });
    return NextResponse.json({ data: { id } });
  } catch (error) {
    return handleApiError(error);
  }
}
