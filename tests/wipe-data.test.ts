import { afterEach, describe, expect, it, vi } from "vitest";
import { db } from "./support/setup";
import { makeClinic, publishVersion } from "./support/factories";

// The script makes its own PrismaClient: hand it the in-memory database.
const done = vi.hoisted(() => ({ resolve: () => {} }));
vi.mock("@prisma/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@prisma/client")>();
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

const argv = process.argv;
afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
});

async function run(...flags: string[]): Promise<string> {
  const lines: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  const err = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  const finished = new Promise<void>((r) => (done.resolve = r));
  process.argv = [argv[0], "wipe-data.ts", ...flags];
  vi.resetModules();
  await import("../prisma/wipe-data");
  await finished;
  log.mockRestore();
  err.mockRestore();
  return lines.join("\n");
}

async function seed() {
  const user = await db.adminUser.create({ data: { name: "Admin", email: "admin@clinic.test", password: "x", role: "admin" } });
  await db.session.create({ data: { userId: user.id, refreshTokenHash: "h", expiresAt: new Date() } });
  await db.integrationConfig.create({ data: { provider: "shopify", config: { key: "k" } } });
  const c = await makeClinic();
  await db.order.create({ data: { shopifyId: "o1", number: "#1", clinicId: c.id, total: 10, shopifyCreatedAt: new Date() } });
  await db.auditLog.create({ data: { userEmail: "a", action: "x", target: "y" } });
  await db.commissionRule.create({ data: { scope: "default", scopeLabel: "Default", basis: "percentage", value: 12, appliesToLabel: "All" } });
  await publishVersion("1", new Date());
}

const counts = async () => ({
  users: await db.adminUser.count(),
  sessions: await db.session.count(),
  integrations: await db.integrationConfig.count(),
  clinics: await db.clinic.count(),
  orders: await db.order.count(),
  audit: await db.auditLog.count(),
  rules: await db.commissionRule.count(),
  scheme: await db.schemeRules.count(),
});

describe("wipe-data script", () => {
  it("previews without deleting anything", async () => {
    await seed();
    const before = await counts();
    const out = await run();
    expect(out).toContain("Database: test");
    expect(out).toContain("PREVIEW");
    expect(await counts()).toEqual(before);
  });

  it("refuses to delete without the right database name", async () => {
    await seed();
    const before = await counts();
    expect(await run("--apply")).toContain("add --confirm=test");
    expect(await run("--apply", "--confirm=production")).toContain("Nothing was deleted");
    expect(await counts()).toEqual(before);
  });

  it("deletes business data but keeps users, sessions and credentials", async () => {
    await seed();
    await run("--apply", "--confirm=test");
    expect(await counts()).toEqual({ users: 1, sessions: 1, integrations: 1, clinics: 0, orders: 0, audit: 0, rules: 0, scheme: 0 });
  });

  it("keeps commission rules and Scheme Rules versions with --keep-config", async () => {
    await seed();
    await run("--apply", "--confirm=test", "--keep-config");
    expect(await counts()).toMatchObject({ users: 1, clinics: 0, orders: 0, rules: 1, scheme: 1 });
  });
});
