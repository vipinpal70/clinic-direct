import { describe, expect, it } from "vitest";
import { db } from "./support/setup";
import { publishVersion } from "./support/factories";
import { ingestCustomers } from "@/lib/shopify-ingest";
import type { ShopifyCustomer } from "@/lib/shopify-transform";

const BANK = ["Account holder name: Halcyon Ltd", "Bank name: Example Bank", "Account number: 12345678", "Sort code: 12-34-56"];

function customer(lines: string[], extra: Partial<ShopifyCustomer> = {}): ShopifyCustomer {
  return {
    id: 7001,
    first_name: "Halcyon",
    last_name: "Clinic",
    email: "ops@halcyon.example",
    created_at: "2026-01-10T09:00:00Z",
    note: ["Clinic code: HAL1", ...lines].join("\n"),
    ...extra,
  };
}

const ingest = (lines: string[], extra?: Partial<ShopifyCustomer>) => ingestCustomers([customer(lines, extra)], "webhook");
const clinic = async () => (await db.clinic.findFirst({ where: { shopifyCustomerId: "7001" } }))!;

describe("customer webhook: VAT", () => {
  it("stores valid VAT details on registration", async () => {
    await ingest(["VAT registered: Yes", "VAT number: GB123456789"]);
    const c = await clinic();
    expect(c).toMatchObject({ vatRegistered: true, vatNumber: "GB123456789", vatIssue: null });
    expect(c.vatRecordedAt).toBeInstanceOf(Date);
  });

  it("stores 'not registered' without a number", async () => {
    await ingest(["VAT registered: No"]);
    expect(await clinic()).toMatchObject({ vatRegistered: false, vatNumber: null });
  });

  it("flags an invalid number and keeps the last valid details", async () => {
    await ingest(["VAT registered: Yes", "VAT number: GB123456789"]);
    await ingest(["VAT registered: Yes", "VAT number: GB 123 456 789"]);
    expect(await clinic()).toMatchObject({ vatNumber: "GB123456789", vatIssue: "spaces" });
  });

  it("flags a clinic with no VAT lines at all", async () => {
    await ingest([]);
    expect((await clinic()).vatIssue).toBe("missing_status");
  });

  it("holds a VAT change until the current Scheme Rules are accepted (D13)", async () => {
    await publishVersion("1", new Date("2026-01-01T00:00:00Z"));
    await ingest(["VAT registered: No"]);
    await publishVersion("2", new Date("2026-06-01T00:00:00Z"));

    await ingest(["VAT registered: Yes", "VAT number: GB123456789"]);
    let c = await clinic();
    expect(c).toMatchObject({ vatRegistered: false, vatNumber: null });
    expect(c.pendingVat).toMatchObject({ registered: true, number: "GB123456789" });

    await ingest(["VAT registered: Yes", "VAT number: GB123456789", "Scheme Rules accepted: 2"]);
    c = await clinic();
    expect(c).toMatchObject({ vatRegistered: true, vatNumber: "GB123456789", pendingVat: null, schemeRulesVersion: "2" });
  });
});

describe("customer webhook: Scheme Rules acceptance", () => {
  it("records acceptance of the current version and starts the clock", async () => {
    await publishVersion("1", new Date("2026-01-01T00:00:00Z"));
    await ingest(["Scheme Rules accepted: 1", "Scheme Rules accepted at: 2026-01-10T09:05:00Z"]);
    const c = await clinic();
    expect(c).toMatchObject({ schemeRulesVersion: "1", schemeRulesAcceptedAt: new Date("2026-01-10T09:05:00Z") });
    expect(await db.schemeRulesAcceptance.count()).toBe(1);
    expect((await db.schemeRulesAcceptance.findFirst())?.source).toBe("shopify_registration");
  });

  it("adds nothing when the same note arrives again (retries, unrelated updates)", async () => {
    await publishVersion("1", new Date("2026-01-01T00:00:00Z"));
    const lines = ["Scheme Rules accepted: 1", "Scheme Rules accepted at: 2026-01-10T09:05:00Z"];
    await ingest(lines);
    await ingest(lines);
    await ingest(lines, { phone: "+44 20 7946 0000" });
    expect(await db.schemeRulesAcceptance.count()).toBe(1);

    // Without a timestamp, a repeated version is not a new acceptance either.
    await ingest(["Scheme Rules accepted: 1"]);
    expect(await db.schemeRulesAcceptance.count()).toBe(1);
  });

  it("records an old version without resetting the clock", async () => {
    await publishVersion("1", new Date("2026-01-01T00:00:00Z"));
    await publishVersion("2", new Date("2026-06-01T00:00:00Z"));
    await ingest(["Scheme Rules accepted: 1", "Scheme Rules accepted at: 2026-07-01T00:00:00Z"]);
    const c = await clinic();
    expect(c.schemeRulesAcceptedAt ?? null).toBeNull();
    expect(await db.schemeRulesAcceptance.count()).toBe(1);
  });

  it("flags an unknown version and records nothing", async () => {
    await publishVersion("1", new Date("2026-01-01T00:00:00Z"));
    await ingest(["Scheme Rules accepted: 9"]);
    expect((await clinic()).schemeRulesIssue).toMatch(/"9"/);
    expect(await db.schemeRulesAcceptance.count()).toBe(0);
  });

  it("ignores a stated acceptance time in the future", async () => {
    await publishVersion("1", new Date("2026-01-01T00:00:00Z"));
    await ingest(["Scheme Rules accepted: 1", "Scheme Rules accepted at: 2099-01-01T00:00:00Z"]);
    const a = await db.schemeRulesAcceptance.findFirst();
    expect(a!.acceptedAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("counts old 'accepted terms of service: true' as version 1 at registration (D10)", async () => {
    await publishVersion("1", new Date("2025-01-01T00:00:00Z"));
    await ingest(["Accepted terms of service: true"]);
    const c = await clinic();
    expect(c).toMatchObject({ schemeRulesVersion: "1", schemeRulesAcceptedAt: new Date("2026-01-10T09:00:00Z") });
    expect((await db.schemeRulesAcceptance.findFirst())?.source).toBe("legacy_terms");
    await ingest(["Accepted terms of service: true"]);
    expect(await db.schemeRulesAcceptance.count()).toBe(1);
  });
});

describe("customer webhook: bank details (used directly)", () => {
  it("stores complete bank details and audits them masked", async () => {
    await ingest(BANK);
    expect((await clinic()).bankDetails).toEqual({
      accountHolderName: "Halcyon Ltd",
      bankName: "Example Bank",
      accountNumber: "12345678",
      sortCode: "12-34-56",
    });
    const log = await db.auditLog.findFirst({ where: { action: "clinic.bank.updated" } });
    expect(log?.newValue).toContain("••••5678");
    expect(JSON.stringify(log)).not.toContain("12345678");
    expect(JSON.stringify(log)).not.toContain("12-34-56");
  });

  it("merges per field: a missing or invalid line never wipes a stored value", async () => {
    await ingest(BANK);
    await ingest(["Account number: 87654321", "Sort code: not-a-code"]);
    expect((await clinic()).bankDetails).toMatchObject({ accountNumber: "87654321", sortCode: "12-34-56", bankName: "Example Bank" });
  });

  it("writes no audit entry when nothing changed", async () => {
    await ingest(BANK);
    await ingest(BANK);
    expect(await db.auditLog.count({ where: { action: "clinic.bank.updated" } })).toBe(1);
  });
});

describe("customer webhook: welcome email", () => {
  it("queues one welcome email for a new clinic, however often Shopify retries", async () => {
    await ingest([]);
    await ingest([]);
    await ingestCustomers([customer([])], "api");
    const emails = await db.notification.findMany({ where: { type: "welcome" } });
    expect(emails).toHaveLength(1);
    expect((await clinic()).welcomeQueuedAt).toBeInstanceOf(Date);
  });

  it("stores nothing, and emails nobody, for a customer without a clinic code", async () => {
    await ingestCustomers([{ ...customer([]), note: "Just a patient" }], "webhook");
    expect(await db.clinic.count()).toBe(0);
    expect(await db.notification.count()).toBe(0);
  });
});
