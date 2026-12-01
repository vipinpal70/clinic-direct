import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { ApiError, handleApiError, requireRole } from "@/lib/api-utils";
import { ipFromRequest, logAudit } from "@/lib/audit";
import { syncSingleOrder } from "@/lib/order-sync";
import { ADMIN_ROLES } from "@/lib/roles";
import { ShopifyApiError, ShopifyConfigError } from "@/lib/shopify";

const OBJECT_ID = /^[a-f0-9]{24}$/i;

interface Params {
  params: Promise<{ id: string }>;
}

// POST /api/orders/:id/sync — refresh one order's details and clinic link.
// Admins only, because it can change which clinic earns commission.
export async function POST(req: NextRequest, { params }: Params) {
  try {
    const session = await requireRole(ADMIN_ROLES);
    const { id } = await params;
    if (!OBJECT_ID.test(id)) throw new ApiError(404, "Order not found");
    const order = await prisma.order.findUnique({
      where: { id },
      select: { id: true, shopifyId: true, number: true },
    });
    if (!order) throw new ApiError(404, "Order not found");

    const user = { id: session.user.id, email: session.user.email ?? "unknown" };
    const result = await syncSingleOrder(order, user);
    if (!result) {
      throw new ApiError(
        404,
        "Shopify didn't return this order, and there's no saved signed webhook to use instead",
      );
    }

    if (result.detailsChanged) {
      await logAudit({
        userId: user.id,
        userEmail: user.email,
        action: "order.details.synced",
        target: order.number,
        newValue: `from ${result.source}`,
        ipAddress: ipFromRequest(req),
      });
    }
    return NextResponse.json({ data: result });
  } catch (error) {
    if (error instanceof ShopifyApiError || error instanceof ShopifyConfigError) {
      return NextResponse.json({ error: error.message }, { status: 502 });
    }
    return handleApiError(error);
  }
}
