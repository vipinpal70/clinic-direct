import { describe, expect, it } from "vitest";
import { db } from "./support/setup";
import { ingestCustomers } from "@/lib/shopify-ingest";
import type { ShopifyCustomer } from "@/lib/shopify-transform";

const BANK = ["Account holder name: Halcyon Ltd", "Account number: 12345678", "Sort code: 12-34-56"];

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

  it("holds a VAT change until the clinic accepts the Scheme Rules again (D13)", async () => {
    const first = "Scheme Rules accepted: yes (checkbox ticked), version 1.1, 2026-01-10T09:00:00 UTC, IP 1.2.3.4";
    await ingest(["VAT registered: No", first]);

    // Same acceptance repeated: the change is held.
    await ingest(["VAT registered: Yes", "VAT number: GB123456789", first]);
    let c = await clinic();
    expect(c).toMatchObject({ vatRegistered: false, vatNumber: null });
    expect(c.pendingVat).toMatchObject({ registered: true, number: "GB123456789" });

    // A new acceptance in the same update: the change is used.
    const again = "Scheme Rules accepted: yes (checkbox ticked), version 1.1, 2026-06-01T09:00:00 UTC, IP 1.2.3.4";
    await ingest(["VAT registered: Yes", "VAT number: GB123456789", again]);
    c = await clinic();
    expect(c).toMatchObject({ vatRegistered: true, vatNumber: "GB123456789", pendingVat: null, schemeRulesAcceptedAt: new Date("2026-06-01T09:00:00Z") });
  });
});

describe("customer webhook: Scheme Rules acceptance", () => {
  it("records the version and time Shopify sends, and starts the clock", async () => {
    await ingest(["Scheme Rules accepted: 1", "Scheme Rules accepted at: 2026-01-10T09:05:00Z"]);
    const c = await clinic();
    expect(c).toMatchObject({ schemeRulesVersion: "1", schemeRulesAcceptedAt: new Date("2026-01-10T09:05:00Z") });
    expect(await db.schemeRulesAcceptance.count()).toBe(1);
    expect((await db.schemeRulesAcceptance.findFirst())?.source).toBe("shopify_registration");
  });

  it("adds nothing when the same note arrives again (retries, unrelated updates)", async () => {
    const lines = ["Scheme Rules accepted: 1", "Scheme Rules accepted at: 2026-01-10T09:05:00Z"];
    await ingest(lines);
    await ingest(lines);
    await ingest(lines, { phone: "+44 20 7946 0000" });
    expect(await db.schemeRulesAcceptance.count()).toBe(1);

    // Without a timestamp, a repeated version is not a new acceptance either.
    await ingest(["Scheme Rules accepted: 1"]);
    expect(await db.schemeRulesAcceptance.count()).toBe(1);
  });

  it("keeps every acceptance; the latest one sets the clinic's version and clock", async () => {
    await ingest(["Scheme Rules accepted: 2", "Scheme Rules accepted at: 2026-07-01T00:00:00Z"]);
    await ingest(["Scheme Rules accepted: 1", "Scheme Rules accepted at: 2026-06-01T00:00:00Z"]); // older, arrives late
    expect(await clinic()).toMatchObject({ schemeRulesVersion: "2", schemeRulesAcceptedAt: new Date("2026-07-01T00:00:00Z") });
    expect(await db.schemeRulesAcceptance.count()).toBe(2);
  });

  it("records any version name; nothing has to be published in the app", async () => {
    await ingest(["Scheme Rules accepted: 9"]);
    expect((await clinic()).schemeRulesVersion).toBe("9");
    expect(await db.schemeRulesAcceptance.count()).toBe(1);
  });

  it("ignores a stated acceptance time in the future", async () => {
    await ingest(["Scheme Rules accepted: 1", "Scheme Rules accepted at: 2099-01-01T00:00:00Z"]);
    const a = await db.schemeRulesAcceptance.findFirst();
    expect(a!.acceptedAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("counts old 'accepted terms of service: true' as version 1 at registration (D10)", async () => {
    await ingest(["Accepted terms of service: true"]);
    const c = await clinic();
    expect(c).toMatchObject({ schemeRulesVersion: "1", schemeRulesAcceptedAt: new Date("2026-01-10T09:00:00Z") });
    expect((await db.schemeRulesAcceptance.findFirst())?.source).toBe("legacy_terms");
    await ingest(["Accepted terms of service: true"]);
    expect(await db.schemeRulesAcceptance.count()).toBe(1);
  });

  const COMBINED = "Scheme Rules accepted: yes (checkbox ticked), version 1.1, 2026-01-10T09:04:15 UTC, IP 14.96.50.158";

  it("reads version and time from the one-line form, and doesn't keep the IP", async () => {
    await ingest([COMBINED]);
    const c = await clinic();
    expect(c).toMatchObject({
      schemeRulesVersion: "1.1",
      schemeRulesAcceptedAt: new Date("2026-01-10T09:04:15Z"),
    });
    const a = await db.schemeRulesAcceptance.findFirst();
    expect(a).toMatchObject({ version: "1.1", source: "shopify_registration" });
    expect(JSON.stringify(a)).not.toContain("14.96.50.158");

    await ingest([COMBINED]); // a repeat of the same note adds nothing
    expect(await db.schemeRulesAcceptance.count()).toBe(1);
  });

  it("hides the IP address in the stored webhook payload", async () => {
    const { redactWebhookPayload } = await import("@/lib/pii");
    const stored = JSON.stringify(redactWebhookPayload("shopify", "customers/create", customer([COMBINED])));
    expect(stored).toContain("version 1.1, 2026-01-10T09:04:15 UTC");
    expect(stored).not.toContain("14.96.50.158");
  });
});

describe("parseSchemeRulesAccepted", () => {
  it.each([
    ["yes (checkbox ticked), version 1.1, 2026-12-08T09:04:15 UTC, IP 14.96.50.158", "1.1", "2026-12-08T09:04:15.000Z"],
    ["Yes, version: 2026-01, 2026-02-01 10:30", "2026-01", "2026-02-01T10:30:00.000Z"],
    ["yes, version 2, 2026-03-01T10:00:00+01:00", "2", "2026-03-01T09:00:00.000Z"],
    ["1", "1", null],
    ["2026-01", "2026-01", null],
    ["yes", null, null],
    ["no (checkbox not ticked), version 1.1", null, null],
  ])("%s", async (value, version, at) => {
    const { parseSchemeRulesAccepted } = await import("@/lib/shopify-transform");
    const r = parseSchemeRulesAccepted(value);
    expect(r.version).toBe(version);
    expect(r.at?.toISOString() ?? null).toBe(at);
  });
});

describe("customer webhook: bank details (used directly)", () => {
  it("stores complete bank details and audits them masked", async () => {
    await ingest(BANK);
    expect((await clinic()).bankDetails).toEqual({
      accountHolderName: "Halcyon Ltd",
      accountNumber: "12345678",
      sortCode: "12-34-56",
    });
    const log = await db.auditLog.findFirst({ where: { action: "clinic.bank.updated" } });
    expect(log?.newValue).toContain("••••5678");
    expect(JSON.stringify(log)).not.toContain("12345678");
    expect(JSON.stringify(log)).not.toContain("12-34-56");
  });

  it("counts holder, account number and sort code as complete; bank name is optional", async () => {
    await ingest(["Bank account name: Halcyon Ltd", "Bank name: Example Bank", "Bank account number: 12345678", "Sort code: 123456"]);
    const c = await clinic();
    expect(c.bankDetails).toEqual({
      accountHolderName: "Halcyon Ltd",
      accountNumber: "12345678",
      sortCode: "12-34-56",
      bankName: "Example Bank",
    });
    expect(c.bankIssue ?? null).toBeNull();
  });

  it("reads IBAN and BIC/SWIFT, ignoring malformed ones, and masks them in the audit log", async () => {
    await ingest([...BANK, "IBAN: gb29 nwbk 6016 1331 9268 19", "BIC/SWIFT: nwbkgb2l"]);
    expect((await clinic()).bankDetails).toMatchObject({ iban: "GB29NWBK60161331926819", bic: "NWBKGB2L" });
    const log = await db.auditLog.findFirst({ where: { action: "clinic.bank.updated" } });
    expect(JSON.stringify(log)).not.toContain("GB29NWBK60161331926819");

    await ingest([...BANK, "IBAN: not an iban", "SWIFT: 123"]);
    expect((await clinic()).bankDetails).toMatchObject({ iban: "GB29NWBK60161331926819", bic: "NWBKGB2L" });
  });

  it("stores the company registration number", async () => {
    await ingest(["Company registration number: 01234567"]);
    expect((await clinic()).companyNumber).toBe("01234567");
  });

  it("merges per field: a missing or invalid line never wipes a stored value", async () => {
    await ingest(BANK);
    await ingest(["Account number: 87654321", "Sort code: not-a-code"]);
    expect((await clinic()).bankDetails).toMatchObject({ accountNumber: "87654321", sortCode: "12-34-56" });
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
