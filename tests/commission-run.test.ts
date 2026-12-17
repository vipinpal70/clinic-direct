import { describe, expect, it } from "vitest";
import { db } from "./support/setup";
import { makeClinic, makeRate } from "./support/factories";
import { runCommission } from "@/lib/commission-run";

const T = (iso: string) => new Date(iso);
const USER = { email: "finance@clinic.test" };
let seq = 0;

function makeOrder(clinicId: string, at: string, data: Record<string, unknown> = {}) {
  seq++;
  return db.order.create({
    data: { shopifyId: `o${seq}`, number: `#${seq}`, clinicId, status: "fulfilled", total: 100, shopifyCreatedAt: T(at), ...data },
  });
}

async function juneClinic(data: Record<string, unknown> = { vatRegistered: true, vatNumber: "GB123456789" }) {
  const c = await makeClinic({ status: "active", ...data });
  await makeRate(c.id, 10, T("2026-06-01T00:00:00Z"));
  await makeRate(c.id, 15, T("2026-06-15T12:00:00Z"));
  await makeOrder(c.id, "2026-05-20T10:00:00Z", { total: 999 }); // May: other month
  await makeOrder(c.id, "2026-06-10T10:00:00Z", { total: 100 }); // 10% → 10
  await makeOrder(c.id, "2026-06-20T10:00:00Z", { total: 200 }); // 15% → 30
  await makeOrder(c.id, "2026-06-21T10:00:00Z", { total: 100, currentTotal: 40, status: "refunded" }); // 15% of 40 → 6
  await makeOrder(c.id, "2026-06-22T10:00:00Z", { total: 500, status: "cancelled" }); // 0
  await makeOrder(c.id, "2026-06-30T22:00:00Z", { total: 300, processedAt: T("2026-07-01T00:30:00Z") }); // processed in July (UK)
  return c;
}

describe("monthly commission run", () => {
  it("adds up each order at its own rate across a mid-month rate change", async () => {
    const c = await juneClinic();
    const result = await runCommission({ period: "2026-06", apply: true, user: USER });
    expect(result).toMatchObject({ created: 1, failed: 0 });

    const record = await db.commission.findFirst({ where: { clinicId: c.id, period: "2026-06" } });
    expect(record).toMatchObject({ gross: 340, commission: 46, vat: 9.2 });
    expect(record?.rate).toBeCloseTo(13.53, 2); // blended: 46 / 340
  });

  it("charges no VAT for a clinic that isn't VAT registered", async () => {
    const c = await juneClinic({ vatRegistered: false });
    await runCommission({ period: "2026-06", apply: true, user: USER });
    const record = await db.commission.findFirst({ where: { clinicId: c.id, period: "2026-06" } });
    expect(record).toMatchObject({ commission: 46, vat: 0 });
  });

  it("counts an order processed just after midnight UK time in the new month", async () => {
    const c = await juneClinic();
    await runCommission({ period: "2026-07", apply: true, user: USER });
    const july = await db.commission.findFirst({ where: { clinicId: c.id, period: "2026-07" } });
    expect(july).toMatchObject({ gross: 300, commission: 45, rate: 15 });
  });

  it("previews without writing, and changes nothing on a second run", async () => {
    await juneClinic();
    const preview = await runCommission({ period: "2026-06", apply: false, user: USER });
    expect(preview.created).toBe(1);
    expect(await db.commission.count()).toBe(0);

    await runCommission({ period: "2026-06", apply: true, user: USER });
    const again = await runCommission({ period: "2026-06", apply: true, user: USER });
    expect(again).toMatchObject({ created: 0, updated: 0 });
    expect(await db.commission.count()).toBe(1);
  });

  it("never changes an approved month", async () => {
    const c = await juneClinic();
    await runCommission({ period: "2026-06", apply: true, user: USER });
    await db.commission.updateMany({ where: { clinicId: c.id }, data: { status: "approved" } });
    await makeOrder(c.id, "2026-06-25T10:00:00Z", { total: 1000 });

    const result = await runCommission({ period: "2026-06", apply: true, user: USER });
    expect(result.locked).toBe(1);
    expect(result.review[0]).toMatchObject({ saved: 46, calculated: 196 });
    expect((await db.commission.findFirst())?.commission).toBe(46);
  });

  it("refuses an invalid period", async () => {
    await expect(runCommission({ period: "2026-13", apply: false, user: USER })).rejects.toThrow(/Invalid period/);
  });
});
