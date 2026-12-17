import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSession, handleApiError, ApiError } from "@/lib/api-utils";
import { INVOICE_CLINIC_SELECT, toInvoiceDocument } from "@/lib/invoice-document";
import { generateInvoicePdf } from "@/lib/invoice-pdf";

export const runtime = "nodejs";

interface Params {
  params: Promise<{ id: string }>;
}

/** Streams the invoice as a downloadable PDF. */
export async function GET(_req: NextRequest, { params }: Params) {
  try {
    await requireSession();
    const { id } = await params;

    const invoice = await prisma.invoice.findUnique({
      where: { id },
      include: { clinic: { select: INVOICE_CLINIC_SELECT } },
    });
    if (!invoice) throw new ApiError(404, "Invoice not found");

    const pdf = await generateInvoicePdf(toInvoiceDocument(invoice));

    return new NextResponse(new Uint8Array(pdf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${invoice.number}.pdf"`,
        "Content-Length": String(pdf.length),
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
}
