import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { handleApiError, ApiError } from "@/lib/api-utils";
import { EMPTY_BANK_DETAILS, mergeBankDetails } from "@/lib/bank-details";
import { isLinkSpent, verifyDetailsToken } from "@/lib/portal-token";
import { cleanNoteValue } from "@/lib/shopify-transform";

interface Params {
  params: Promise<{ code: string }>;
}

// Public — what the intake page needs to render. Requires the signed link token
// (see lib/portal-token.ts). Before the clinic's first submission it includes
// the unconfirmed details from its Shopify note, to pre-fill the form. Details
// the clinic has submitted are never returned, even with a new link. An unknown
// code and a bad token look the same.
export async function GET(req: NextRequest, { params }: Params) {
  try {
    const { code } = await params;
    const clinic = await prisma.clinic.findUnique({
      where: { code: code.toUpperCase() },
      select: {
        id: true,
        name: true,
        email: true,
        detailsSubmittedAt: true,
        shopifyBankDetails: true,
        vatNumber: true,
      },
    });
    const issuedAt = clinic && verifyDetailsToken(clinic, req.headers.get("x-portal-token"));
    if (!clinic || !issuedAt) {
      throw new ApiError(404, "This link is invalid or has expired.");
    }

    return NextResponse.json(
      {
        data: {
          name: clinic.name,
          detailsSubmitted: isLinkSpent(issuedAt, clinic.detailsSubmittedAt),
          ...(clinic.detailsSubmittedAt
            ? {}
            : {
                prefill: {
                  bankDetails: mergeBankDetails(clinic.shopifyBankDetails, EMPTY_BANK_DETAILS),
                  vatId: cleanNoteValue(clinic.vatNumber) ?? "",
                },
              }),
        },
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    return handleApiError(error);
  }
}
