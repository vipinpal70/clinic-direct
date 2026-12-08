import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "./support/setup";
import { makeClinic, publishVersion } from "./support/factories";

// The script makes its own PrismaClient: hand it the in-memory database.
const done = vi.hoisted(() => ({ resolve: () => {} }));
vi.mock("@prisma/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@prisma/client")>();
  // The shared instance: resetModules would make a fresh one via ./support/setup.
  const fake = (globalThis as unknown as { prisma: object }).prisma;
  return {
    ...actual,
    PrismaClient: class {
      constructor() {
        return new Proxy(fake, {
          get: (t, p) => (p === "$disconnect" ? async () => done.resolve() : (t as never)[p]),
        });
      }
    },
  };
});

const T = (iso: string) => new Date(iso);
const argv = process.argv;
afterEach(() => {
  process.argv = argv;
});

/** Runs prisma/migrate-scheme-rules.ts with the given flags; returns its output. */
async function run(...flags: string[]): Promise<string> {
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  const finished = new Promise<void>((r) => (done.resolve = r));
  process.argv = [argv[0], "migrate-scheme-rules.ts", ...flags];
  vi.resetModules();
  await import("../prisma/migrate-scheme-rules");
  await finished;
  log.mockRestore();
  return lines.join("\n");
}

const DRAFT = { accountHolderName: "A Ltd", bankName: "Example Bank", accountNumber: "12345678", sortCode: "12-34-56" };

async function legacyData() {
  await db.commissionRule.create({ data: { scope: "default", scopeLabel: "Default", basis: "percentage", value: 12, appliesToLabel: "All" } });
  const a = await makeClinic({ clinicCode: "AAA", status: "active", commissionPct: 15, activatedAt: T("2025-03-01T10:00:00Z"), shopifyCustomerId: "101", shopifyBankDetails: DRAFT });
  const b = await makeClinic({ clinicCode: "BBB", status: "active", commissionPct: 12, agreementApprovedAt: T("2025-04-01T00:00:00Z") });
  await db.commissionRule.create({ data: { scope: `clinic:${b.id}`, scopeLabel: "Clinic B", basis: "percentage", value: 18, appliesToLabel: "B" } });
  const c = await makeClinic({ clinicCode: "CCC", status: "in_progress" });
  const d = await makeClinic({ clinicCode: "DDD", status: "pending" });
  const e = await makeClinic({ clinicCode: "EEE", status: "suspended", joined: T("2025-01-05T00:00:00Z") });
  const f = await makeClinic({
    clinicCode: "FFF", status: "new",
    bankDetails: { ...DRAFT, accountNumber: "11112222" }, shopifyBankDetails: DRAFT,
  });
  await db.webhookEvent.create({
    data: { endpoint: "shopify", topic: "customers/create", resourceId: "101", status: "processed", payload: { note: "Clinic code: AAA\nAccepted terms of service: true" } },
  });
  return { a, b, c, d, e, f };
}

describe("data script: migrate-scheme-rules", () => {
  it("previews without writing anything", async () => {
    await legacyData();
    await publishVersion("1", T("2025-01-01T00:00:00Z"));
    const before = JSON.stringify(await db.clinic.findMany());
    const out = await run();

    if (process.env.MIGRATION_PREVIEW_OUT) fs.writeFileSync(process.env.MIGRATION_PREVIEW_OUT, out);
    expect(out).toContain("PREVIEW");
    expect(out).toContain("CHECK AAA: 15% (clinic's legacy rate) from 2025-03-01 10:00 UTC");
    expect(out).toContain("CHECK BBB: 18% (clinic rule)");
    expect(out).toContain("CHECK EEE: 12% (default rule) from 2025-01-05");
    expect(out).toContain("CCC: in_progress → new");
    expect(out).toContain("⚠ FFF: differs, kept as is");
    expect(out).not.toMatch(/12345678|11112222|12-34-56/); // bank details masked
    expect(await db.commissionRate.count()).toBe(0);
    expect(await db.schemeRulesAcceptance.count()).toBe(0);
    expect(JSON.stringify(await db.clinic.findMany())).toBe(before);
  });

  it("applies every step, and a second run changes nothing", async () => {
    const { a, b, c, d, e, f } = await legacyData();
    await publishVersion("1", T("2025-01-01T00:00:00Z"));
    await run("--apply");

    const rateOf = async (id: string) => db.commissionRate.findFirst({ where: { clinicId: id } });
    expect(await rateOf(a.id)).toMatchObject({ rate: 15, effectiveFrom: T("2025-03-01T10:00:00Z"), status: "final" });
    expect(await rateOf(b.id)).toMatchObject({ rate: 18, effectiveFrom: T("2025-04-01T00:00:00Z") });
    expect(await rateOf(e.id)).toMatchObject({ rate: 12, effectiveFrom: T("2025-01-05T00:00:00Z") });
    expect(await rateOf(c.id)).toBeNull();
    expect(await db.commissionRule.count({ where: { scope: { startsWith: "clinic:" }, active: true } })).toBe(0);

    const get = async (id: string) => (await db.clinic.findUnique({ where: { id } }))!;
    expect((await get(c.id)).status).toBe("new");
    expect((await get(d.id)).status).toBe("new");
    expect((await get(e.id)).status).toBe("suspended");
    expect((await db.clinic.findMany()).every((x: { welcomeQueuedAt?: Date | null }) => x.welcomeQueuedAt)).toBe(true);
    expect((await get(a.id)).bankDetails).toEqual(DRAFT);
    expect((await get(f.id)).bankDetails?.accountNumber).toBe("11112222"); // not overwritten
    expect(await get(a.id)).toMatchObject({ schemeRulesVersion: "1", schemeRulesAcceptedAt: (await get(a.id)).joined });
    expect(await db.schemeRulesAcceptance.count()).toBe(1);

    const counts = async () => [await db.commissionRate.count(), await db.schemeRulesAcceptance.count(), await db.auditLog.count()];
    const first = await counts();
    const again = await run("--apply");
    expect(await counts()).toEqual(first);
    expect(again).toContain("→ 0 rates");
  });

  it("skips legacy acceptances until a version is published", async () => {
    await legacyData();
    const out = await run("--apply");
    expect(out).toContain("skipped: publish the first version");
    expect(await db.schemeRulesAcceptance.count()).toBe(0);
  });
});
