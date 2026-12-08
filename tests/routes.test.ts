import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { db } from "./support/setup";
import { makeClinic, makeRate, publishVersion } from "./support/factories";
import { canAccessPath } from "@/lib/roles";

// The signed-in user for each request.
const session = vi.hoisted(() => ({ role: "admin" as string | null }));
vi.mock("@/lib/session", () => ({
  getSessionFromCookies: async () =>
    session.role
      ? { user: { id: "b".repeat(24), email: `${session.role}@clinic.test`, role: session.role, name: "Test" }, sessionExpiresAt: Date.now() + 60_000 }
      : null,
}));

import * as clinicRates from "@/app/api/clinics/[id]/commission-rates/route";
import * as rateById from "@/app/api/commission-rates/[id]/route";
import * as schemeRules from "@/app/api/scheme-rules/route";
import * as clinicById from "@/app/api/clinics/[id]/route";
import * as commissionById from "@/app/api/commissions/[id]/route";

const req = (url: string, method: string, body?: unknown) =>
  new NextRequest(`https://clinic.test${url}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  session.role = "admin";
});

describe("setting a commission rate", () => {
  it.each(["support", "read_only"])("is refused for %s", async (role) => {
    const c = await makeClinic();
    session.role = role;
    const res = await clinicRates.POST(req(`/api/clinics/${c.id}/commission-rates`, "POST", { rate: 10, effective: "now" }), params(c.id));
    expect(res.status).toBe(403);
    expect(await db.commissionRate.count()).toBe(0);
  });

  it("needs a signed-in user", async () => {
    const c = await makeClinic();
    session.role = null;
    const res = await clinicRates.POST(req(`/api/clinics/${c.id}/commission-rates`, "POST", { rate: 10, effective: "now" }), params(c.id));
    expect(res.status).toBe(401);
  });

  it.each(["finance", "admin", "super_admin"])("is allowed for %s", async (role) => {
    const c = await makeClinic();
    session.role = role;
    const res = await clinicRates.POST(req(`/api/clinics/${c.id}/commission-rates`, "POST", { rate: 10, effective: "now" }), params(c.id));
    expect(res.status).toBeLessThan(300);
    expect(await db.commissionRate.count()).toBe(1);
  });

  it("takes a UK time and refuses one in the past", async () => {
    const c = await makeClinic();
    const ok = await clinicRates.POST(
      req(`/api/clinics/${c.id}/commission-rates`, "POST", { rate: 10, effective: { date: "2099-07-01", time: "09:00" } }),
      params(c.id),
    );
    expect(ok.status).toBeLessThan(300);
    expect((await db.commissionRate.findFirst())?.effectiveFrom).toEqual(new Date("2099-07-01T08:00:00Z")); // BST

    const past = await clinicRates.POST(
      req(`/api/clinics/${c.id}/commission-rates`, "POST", { rate: 10, effective: { date: "2020-01-01", time: "09:00" } }),
      params(c.id),
    );
    expect(past.status).toBe(400);
  });

  it("cancelling is refused for support", async () => {
    const c = await makeClinic();
    const r = await makeRate(c.id, 10, new Date(Date.now() + 86_400_000));
    session.role = "support";
    const res = await rateById.PATCH(req(`/api/commission-rates/${r.id}`, "PATCH", { action: "cancel" }), params(r.id));
    expect(res.status).toBe(403);
  });
});

describe("Scheme Rules", () => {
  const body = { version: "1", title: "Scheme Rules", documentUrl: "https://docs.test/v1.pdf" };

  it("only admins publish a version", async () => {
    session.role = "finance";
    expect((await schemeRules.POST(req("/api/scheme-rules", "POST", body))).status).toBe(403);
    session.role = "admin";
    expect((await schemeRules.POST(req("/api/scheme-rules", "POST", body))).status).toBeLessThan(300);
    expect(await db.schemeRules.count()).toBe(1);
  });

  it("refuses a duplicate version and a non-https link", async () => {
    await publishVersion("1", new Date());
    expect((await schemeRules.POST(req("/api/scheme-rules", "POST", body))).status).toBeGreaterThanOrEqual(400);
    const http = await schemeRules.POST(req("/api/scheme-rules", "POST", { ...body, version: "2", documentUrl: "http://docs.test/v2.pdf" }));
    expect(http.status).toBe(400);
    expect(await db.schemeRules.count()).toBe(1);
  });
});

describe("clinic status", () => {
  it("can't be made active without a rate", async () => {
    const c = await makeClinic();
    const res = await clinicById.PATCH(req(`/api/clinics/${c.id}`, "PATCH", { status: "active" }), params(c.id));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await db.clinic.findUnique({ where: { id: c.id } }))?.status).toBe("new");
  });

  it("can be suspended by finance but not by support", async () => {
    const c = await makeClinic({ status: "active" });
    session.role = "support";
    expect((await clinicById.PATCH(req(`/api/clinics/${c.id}`, "PATCH", { status: "suspended" }), params(c.id))).status).toBe(403);
    session.role = "finance";
    expect((await clinicById.PATCH(req(`/api/clinics/${c.id}`, "PATCH", { status: "suspended" }), params(c.id))).status).toBeLessThan(300);
    expect((await db.clinic.findUnique({ where: { id: c.id } }))?.status).toBe("suspended");
  });
});

describe("approving monthly commission (D12)", () => {
  async function record(data: Record<string, unknown> = {}) {
    const c = await makeClinic({ status: "active" });
    return db.commission.create({ data: { clinicId: c.id, period: "2026-11", gross: 100, commission: 10, rate: 10, vat: 2, ...data } });
  }

  it("finance can approve; support can't", async () => {
    const r = await record();
    session.role = "support";
    expect((await commissionById.PATCH(req(`/api/commissions/${r.id}`, "PATCH", { status: "approved" }), params(r.id))).status).toBe(403);
    session.role = "finance";
    expect((await commissionById.PATCH(req(`/api/commissions/${r.id}`, "PATCH", { status: "approved" }), params(r.id))).status).toBeLessThan(300);
    expect((await db.commission.findUnique({ where: { id: r.id } }))?.status).toBe("approved");
  });

  it("refuses to approve £0 and to reopen a paid record", async () => {
    const zero = await record({ commission: 0, gross: 0 });
    expect((await commissionById.PATCH(req(`/api/commissions/${zero.id}`, "PATCH", { status: "approved" }), params(zero.id))).status).toBeGreaterThanOrEqual(400);
    const paid = await record({ status: "paid" });
    expect((await commissionById.PATCH(req(`/api/commissions/${paid.id}`, "PATCH", { status: "payable" }), params(paid.id))).status).toBe(409);
  });
});

describe("removed features stay removed", () => {
  it.each([
    "app/api/portal",
    "app/clinic",
    "app/api/getProfileUrl",
    "app/api/clinics/[id]/agreement",
    "app/api/clinics/[id]/credentials",
    "app/api/clinics/[id]/profile-email",
    "lib/agreement.ts",
    "lib/portal-token.ts",
  ])("%s does not exist", (p) => {
    expect(fs.existsSync(path.join(process.cwd(), p))).toBe(false);
  });

  it("no longer lets anyone into /clinic/* without signing in", () => {
    const middleware = fs.readFileSync(path.join(process.cwd(), "middleware.ts"), "utf8");
    expect(middleware).not.toContain('startsWith("/clinic/")');
  });
});

describe("page access", () => {
  it.each([
    ["finance", "/commission", true],
    ["finance", "/clinics/abc", true],
    ["finance", "/reminders", true],
    ["finance", "/scheme-rules", false],
    ["finance", "/audit", false],
    ["support", "/reminders", false],
    ["admin", "/scheme-rules", true],
    ["super_admin", "/audit", true],
  ])("%s → %s: %s", (role, p, allowed) => {
    expect(canAccessPath(role, p)).toBe(allowed);
  });
});
