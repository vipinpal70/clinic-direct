import { after, NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ApiError, handleApiError, requireRole } from "@/lib/api-utils";
import { ipFromRequest, logAudit } from "@/lib/audit";
import { getOrderSyncJob, startOrderSync } from "@/lib/order-sync-job";
import { ADMIN_ROLES } from "@/lib/roles";

const startSchema = z.object({ preview: z.boolean() });

// GET /api/orders/sync — progress / result of the latest run. Admins only.
export async function GET() {
  try {
    await requireRole(ADMIN_ROLES);
    return NextResponse.json(
      { data: await getOrderSyncJob() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return handleApiError(error);
  }
}

// POST /api/orders/sync { preview } — start a run in the background. Admins only.
export async function POST(req: NextRequest) {
  try {
    const session = await requireRole(ADMIN_ROLES);
    const { preview } = startSchema.parse(await req.json().catch(() => ({})));
    const user = { id: session.user.id, email: session.user.email ?? "unknown" };

    const run = await startOrderSync(preview, user);
    if (!run) throw new ApiError(409, "A synchronization is already running");
    after(run);

    if (!preview) {
      await logAudit({
        userId: user.id,
        userEmail: user.email,
        action: "order.sync.started",
        target: "orders",
        ipAddress: ipFromRequest(req),
      });
    }
    return NextResponse.json({ data: await getOrderSyncJob() }, { status: 202 });
  } catch (error) {
    return handleApiError(error);
  }
}
