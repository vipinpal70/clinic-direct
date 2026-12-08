import { describe, expect, it } from "vitest";
import { db } from "./support/setup";
import { ADMIN, makeClinic, makeRate } from "./support/factories";
import { commissionBase, computeCommission, orderCommission, rateAt } from "@/lib/commission";
import { cancelRate, finaliseRate, RateError } from "@/lib/commission-rates";

const T = (iso: string) => new Date(iso);
const order = (at: string, extra: Record<string, unknown> = {}) => ({
  status: "fulfilled",
  total: 200,
  shopifyCreatedAt: T(at),
  ...extra,
});

describe("commission on an order", () => {
  it("earns nothing before the clinic's first rate starts", async () => {
    const c = await makeClinic();
    await makeRate(c.id, 10, T("2026-06-01T09:00:00Z"));
    expect(await orderCommission(c.id, order("2026-06-01T08:59:59Z"))).toEqual({
      commissionPct: 0,
      commission: 0,
      commissionRateId: null,
    });
  });

  it("uses a rate from the exact moment it starts", async () => {
    const c = await makeClinic();
    const r = await makeRate(c.id, 10, T("2026-06-01T09:00:00Z"));
    expect(await orderCommission(c.id, order("2026-06-01T09:00:00Z"))).toEqual({
      commissionPct: 10,
      commission: 20,
      commissionRateId: r.id,
    });
  });

  it("uses the rate in force at the order time when the rate changes", async () => {
    const c = await makeClinic();
    await makeRate(c.id, 10, T("2026-06-01T00:00:00Z"));
    await makeRate(c.id, 15, T("2026-06-15T12:00:00Z"));
    expect((await orderCommission(c.id, order("2026-06-15T11:59:00Z"))).commissionPct).toBe(10);
    expect((await orderCommission(c.id, order("2026-06-15T12:00:00Z"))).commissionPct).toBe(15);
  });

  it("goes by processed_at over created_at (D6)", async () => {
    const c = await makeClinic();
    await makeRate(c.id, 10, T("2026-06-10T00:00:00Z"));
    const o = order("2026-06-09T23:00:00Z", { processedAt: T("2026-06-10T01:00:00Z") });
    expect((await orderCommission(c.id, o)).commissionPct).toBe(10);
  });

  it("ignores cancelled rates", async () => {
    const c = await makeClinic();
    await makeRate(c.id, 10, T("2026-06-01T00:00:00Z"));
    await makeRate(c.id, 30, T("2026-06-05T00:00:00Z"), { status: "cancelled" });
    expect((await rateAt(c.id, T("2026-06-20T00:00:00Z")))?.rate).toBe(10);
  });

  it("is worked out on the total after refunds, and 0 when cancelled (D8/D9)", async () => {
    expect(commissionBase({ status: "fulfilled", total: 200, currentTotal: 150 })).toBe(150);
    expect(commissionBase({ status: "refunded", total: 200, currentTotal: 0 })).toBe(0);
    expect(commissionBase({ status: "cancelled", total: 200, currentTotal: 200 })).toBe(0);
    expect(commissionBase({ status: "fulfilled", total: 200, currentTotal: -5 })).toBe(0);
    expect(commissionBase({ status: "fulfilled", total: 200 })).toBe(200);
    expect(computeCommission(99.99, 12.5)).toBe(12.5);
  });

  it("earns nothing for an unlinked order", async () => {
    expect((await orderCommission(null, order("2026-06-01T00:00:00Z"))).commission).toBe(0);
  });
});

describe("finalising a rate", () => {
  const now = T("2026-12-08T10:00:00Z");

  it("saves the rate, activates a new clinic, audits and queues the email in one go", async () => {
    const c = await makeClinic();
    const rate = await finaliseRate({ clinicId: c.id, rate: 12.5, effectiveFrom: null, reason: "Launch" }, ADMIN, now);

    expect(rate).toMatchObject({ rate: 12.5, effectiveFrom: now, previousRate: null, setByEmail: ADMIN.email });
    expect((await db.clinic.findUnique({ where: { id: c.id } }))?.status).toBe("active");
    expect(await db.auditLog.count({ where: { action: "commission.rate.finalised" } })).toBe(1);
    const email = await db.notification.findFirst({ where: { idempotencyKey: `commission-final:${rate.id}` } });
    expect(email).toMatchObject({ type: "commission_rate_final", status: "pending", clinicId: c.id });
    expect(email?.payload).toMatchObject({ rate: 12.5, revised: false, effectiveFromUk: "8 December 2026, 10:00 GMT" });
  });

  it("records the previous rate and marks the email as a revision", async () => {
    const c = await makeClinic({ status: "active" });
    await makeRate(c.id, 10, T("2026-01-01T00:00:00Z"));
    const rate = await finaliseRate({ clinicId: c.id, rate: 14, effectiveFrom: T("2027-01-01T00:00:00Z") }, ADMIN, now);
    expect(rate.previousRate).toBe(10);
    const email = await db.notification.findFirst({ where: { relatedVersion: rate.id } });
    expect((email?.payload as { revised: boolean }).revised).toBe(true);
  });

  it("accepts a time a few seconds in the past as now, but refuses a backdated one (D4)", async () => {
    const c = await makeClinic();
    await expect(
      finaliseRate({ clinicId: c.id, rate: 10, effectiveFrom: new Date(now.getTime() - 60_000) }, ADMIN, now),
    ).resolves.toBeTruthy();
    await expect(
      finaliseRate({ clinicId: c.id, rate: 10, effectiveFrom: T("2026-12-07T10:00:00Z") }, ADMIN, now),
    ).rejects.toThrow(/can't be in the past/);
  });

  it.each([0, -1, 100.01, Number.NaN])("refuses a rate of %s", async (value) => {
    const c = await makeClinic();
    await expect(finaliseRate({ clinicId: c.id, rate: value, effectiveFrom: null }, ADMIN, now)).rejects.toBeInstanceOf(RateError);
    expect(await db.commissionRate.count()).toBe(0);
    expect(await db.notification.count()).toBe(0);
  });

  it("refuses two rates starting at exactly the same time", async () => {
    const c = await makeClinic();
    const at = T("2027-02-01T00:00:00Z");
    await finaliseRate({ clinicId: c.id, rate: 10, effectiveFrom: at }, ADMIN, now);
    await expect(finaliseRate({ clinicId: c.id, rate: 11, effectiveFrom: at }, ADMIN, now)).rejects.toMatchObject({ status: 409 });
    expect(await db.commissionRate.count()).toBe(1);
  });

  it("refuses patients (client tag) and clinics without an email, writing nothing", async () => {
    const client = await makeClinic({ tag: "client" });
    await expect(finaliseRate({ clinicId: client.id, rate: 10, effectiveFrom: null }, ADMIN, now)).rejects.toMatchObject({ status: 404 });
    const noEmail = await makeClinic({ email: "" });
    await expect(finaliseRate({ clinicId: noEmail.id, rate: 10, effectiveFrom: null }, ADMIN, now)).rejects.toThrow(/no email/);
    expect(await db.commissionRate.count()).toBe(0);
    expect(await db.auditLog.count()).toBe(0);
  });

  it("leaves a suspended clinic suspended", async () => {
    const c = await makeClinic({ status: "suspended" });
    await finaliseRate({ clinicId: c.id, rate: 10, effectiveFrom: null }, ADMIN, now);
    expect((await db.clinic.findUnique({ where: { id: c.id } }))?.status).toBe("suspended");
  });
});

describe("cancelling a rate", () => {
  const now = T("2026-12-08T10:00:00Z");

  it("cancels a scheduled rate, skips its unsent email and puts a rate-less clinic back to New", async () => {
    const c = await makeClinic();
    const rate = await finaliseRate({ clinicId: c.id, rate: 10, effectiveFrom: T("2027-01-01T00:00:00Z") }, ADMIN, now);
    await cancelRate(rate.id, ADMIN, now);

    expect((await db.commissionRate.findUnique({ where: { id: rate.id } }))?.status).toBe("cancelled");
    expect((await db.notification.findFirst({ where: { relatedVersion: rate.id } }))?.status).toBe("skipped");
    expect((await db.clinic.findUnique({ where: { id: c.id } }))?.status).toBe("new");
  });

  it("keeps the clinic active when an earlier rate remains", async () => {
    const c = await makeClinic({ status: "active" });
    await makeRate(c.id, 10, T("2026-01-01T00:00:00Z"));
    const future = await finaliseRate({ clinicId: c.id, rate: 12, effectiveFrom: T("2027-01-01T00:00:00Z") }, ADMIN, now);
    await cancelRate(future.id, ADMIN, now);
    expect((await db.clinic.findUnique({ where: { id: c.id } }))?.status).toBe("active");
  });

  it("refuses to cancel a rate already in force", async () => {
    const c = await makeClinic({ status: "active" });
    const r = await makeRate(c.id, 10, T("2026-12-01T00:00:00Z"));
    await expect(cancelRate(r.id, ADMIN, now)).rejects.toMatchObject({ status: 409 });
    expect((await db.commissionRate.findUnique({ where: { id: r.id } }))?.status).toBe("final");
  });
});
