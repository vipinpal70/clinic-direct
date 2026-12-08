import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { handleApiError, requireRole, requireSession } from "@/lib/api-utils";
import { publishSchemeRules, SchemeRulesError } from "@/lib/scheme-rules";
import { ADMIN_ROLES } from "@/lib/roles";

const publishSchema = z.object({
  version: z.string().max(40),
  title: z.string().max(200),
  documentUrl: z.string().max(2000),
});

// GET /api/scheme-rules — published versions, newest first.
export async function GET() {
  try {
    await requireSession();
    const data = await prisma.schemeRules.findMany({ orderBy: { publishedAt: "desc" } });
    return NextResponse.json({ data });
  } catch (error) {
    return handleApiError(error);
  }
}

// POST /api/scheme-rules — publish a new version. Admins only. It becomes the
// current version at once, and clinics are asked to accept it.
export async function POST(req: NextRequest) {
  try {
    const session = await requireRole(ADMIN_ROLES);
    const input = publishSchema.parse(await req.json());
    const data = await publishSchemeRules(input, {
      id: session.user.id,
      email: session.user.email ?? "unknown",
    });
    return NextResponse.json({ data }, { status: 201 });
  } catch (error) {
    if (error instanceof SchemeRulesError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return handleApiError(error);
  }
}
