import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireSession, handleApiError, ApiError } from "@/lib/api-utils";
import { logAudit, ipFromRequest } from "@/lib/audit";
import { PERIOD, periodRange, productBreakdown } from "@/lib/commission-run";
import {
  INVOICE_CLINIC_SELECT,
  invoiceLines,
  invoiceTotals,
  invoiceVat,
  payToOf,
  supplierOf,
} from "@/lib/invoice-document";
import { displayClinicCode } from "@/lib/utils";
import { VAT_RATE } from "@/lib/vat";

const generateSchema = z.object({
  period: z.string().regex(PERIOD),
});

const json = (value: unknown) => value as Prisma.InputJsonValue;

async function nextInvoiceNumber() {
  const year = new Date().getFullYear();
  const prefix = `SBI-${year}-`;
  // Parse the max sequence numerically — a lexical `orderBy` breaks across digit
  // widths (e.g. "…-9999" sorts after "…-10000").
  const rows = await prisma.invoice.findMany({
    where: { number: { startsWith: prefix } },
    select: { number: true },
  });
  const maxSeq = rows.reduce((max, r) => {
    const n = parseInt(r.number.slice(prefix.length), 10);
    return Number.isFinite(n) && n > max ? n : max;
  }, 999);
  return `${prefix}${maxSeq + 1}`;
}

/** Create an invoice, retrying on a number collision from a concurrent run. */
async function createInvoice(
  data: Omit<Prisma.InvoiceUncheckedCreateInput, "number">,
) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await prisma.invoice.create({
        data: { ...data, number: await nextInvoiceNumber() },
      });
    } catch (error) {
      const raced =
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002";
      if (!raced || attempt === 4) throw error;
    }
  }
  throw new ApiError(500, "Could not allocate an invoice number");
}

export async function GET(req: NextRequest) {
  try {
    await requireSession();
    const { searchParams } = new URL(req.url);
    const status = searchParams.get("status");
    const clinicId = searchParams.get("clinicId");

    const where: Prisma.InvoiceWhereInput = {};
    if (status) where.status = status as Prisma.InvoiceWhereInput["status"];
    if (clinicId) where.clinicId = clinicId;

    const invoices = await prisma.invoice.findMany({
      where,
      include: { clinic: { select: { name: true, code: true, clinicCode: true } } },
      orderBy: { createdAt: "desc" },
    });

    return NextResponse.json({ data: invoices });
  } catch (error) {
    return handleApiError(error);
  }
}

/**
 * Generates one self-billed invoice per clinic from that clinic's approved,
 * not-yet-invoiced commission records for the given period. VAT-registered
 * clinics get the VAT template, others the non-VAT one; a clinic marked VAT
 * registered without a valid VAT number is left out and reported. The
 * clinic's details are frozen on the invoice (lib/invoice-document.ts).
 */
export async function POST(req: NextRequest) {
  try {
    const session = await requireSession();
    const { period } = generateSchema.parse(await req.json());
    // The UK month, exactly as the commission run looks invoices up.
    const { start: periodStart, end: periodEnd } = periodRange(period);

    const commissions = await prisma.commission.findMany({
      // "Not yet invoiced" must match both an explicit null and an unset field —
      // Prisma's `invoiceId: null` alone excludes documents where the field is
      // absent (as seeded), so we OR in `isSet: false`.
      where: {
        period,
        status: "approved",
        // Recalculating can lower a record to £0: don't invoice nothing.
        commission: { gt: 0 },
        OR: [{ invoiceId: null }, { invoiceId: { isSet: false } }],
      },
    });
    if (commissions.length === 0) {
      throw new ApiError(400, "No approved commissions ready to invoice for this period");
    }

    const byClinic = new Map<string, typeof commissions>();
    for (const c of commissions) {
      if (!c.clinicId) continue;
      byClinic.set(c.clinicId, [...(byClinic.get(c.clinicId) ?? []), c]);
    }

    // Clinics already invoiced for this period — skip so a re-run can't produce
    // a second invoice for the same clinic + period.
    const alreadyInvoiced = new Set(
      (
        await prisma.invoice.findMany({
          where: { periodStart, clinicId: { in: [...byClinic.keys()] } },
          select: { clinicId: true },
        })
      ).map((i) => i.clinicId),
    );

    const clinics = new Map(
      (
        await prisma.clinic.findMany({
          where: { id: { in: [...byClinic.keys()] } },
          select: INVOICE_CLINIC_SELECT,
        })
      ).map((c) => [c.id, c]),
    );

    const created = [];
    const skipped: string[] = [];
    const blocked: { clinic: string; reason: string }[] = [];
    for (const [clinicId, records] of byClinic) {
      if (alreadyInvoiced.has(clinicId)) {
        skipped.push(clinicId);
        continue;
      }
      const clinic = clinics.get(clinicId);
      if (!clinic) {
        blocked.push({ clinic: clinicId, reason: "Clinic not found" });
        continue;
      }
      const vat = invoiceVat(clinic);
      if (vat.kind === "blocked") {
        blocked.push({ clinic: `${displayClinicCode(clinic)} · ${clinic.name}`, reason: vat.reason });
        continue;
      }
      const vatNumber = vat.kind === "vat" ? vat.number : null;

      const commissionTotal = records.reduce((s, r) => s + r.commission, 0);
      const lines = invoiceLines(
        commissionTotal,
        await productBreakdown(prisma, clinic, period),
        vatNumber ? VAT_RATE : null,
      );
      const totals = invoiceTotals(lines);
      const payTo = payToOf(clinic.bankDetails);

      const invoice = await createInvoice({
        clinicId,
        commission: totals.net,
        vat: totals.vat,
        total: totals.total,
        status: "issued",
        periodStart,
        periodEnd,
        vatInvoice: vatNumber !== null,
        lines: json(lines),
        supplier: json(supplierOf(clinic, vatNumber)),
        ...(payTo ? { payTo: json(payTo) } : {}),
      });

      await prisma.commission.updateMany({
        where: { id: { in: records.map((r) => r.id) } },
        data: { invoiceId: invoice.id },
      });

      created.push(invoice);
    }

    await logAudit({
      userId: session.user.id,
      userEmail: session.user.email ?? "unknown",
      action: "invoice.generated",
      target: period,
      newValue: [
        `${created.length} invoices`,
        ...(skipped.length ? [`${skipped.length} skipped`] : []),
        ...(blocked.length ? [`${blocked.length} not invoiced`] : []),
      ].join(", "),
      metadata: blocked.length ? { blocked } : undefined,
      ipAddress: ipFromRequest(req),
    });

    return NextResponse.json(
      {
        data: created,
        ...(skipped.length ? { skipped: skipped.length } : {}),
        ...(blocked.length ? { blocked } : {}),
      },
      { status: 201 },
    );
  } catch (error) {
    return handleApiError(error);
  }
}
