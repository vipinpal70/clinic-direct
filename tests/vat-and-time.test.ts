import { describe, expect, it } from "vitest";
import { checkVatNumber, parseVatRegistered } from "@/lib/vat";
import { addMonths, formatUk, ukDateTimeParts, ukLocalToUtc, ukMonthRange } from "@/lib/uk-time";

describe("VAT number (strict GB + 9 digits)", () => {
  it("accepts the standard format", () => {
    expect(checkVatNumber("GB123456789")).toEqual({ ok: true, number: "GB123456789" });
  });

  it.each([
    ["", "missing"],
    [null, "missing"],
    ["   ", "missing"],
    ["123456789", "prefix"],
    ["gb123456789", "prefix"],
    ["XI123456789", "prefix"],
    ["GB12345678", "length"],
    ["GB1234567890", "length"],
    ["GB123456789012", "length"],
    ["GB 123456789", "spaces"],
    ["GB123 456 789", "spaces"],
    ["GB12345A789", "characters"],
    ["GB-123456789", "characters"],
    ["GBHA500", "characters"],
  ])("rejects %j as %s, with a message", (value, problem) => {
    const result = checkVatNumber(value);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.problem).toBe(problem);
      expect(result.message).toMatch(/VAT number/);
    }
  });

  it("reads the VAT registered answer", () => {
    for (const yes of ["Yes", "yes", "TRUE", "VAT Registered"]) expect(parseVatRegistered(yes)).toBe(true);
    for (const no of ["No", "false", "I am not VAT registered in the UK"]) expect(parseVatRegistered(no)).toBe(false);
    for (const unknown of ["", null, "maybe"]) expect(parseVatRegistered(unknown)).toBeNull();
  });
});

describe("UK time", () => {
  it("converts winter (GMT) and summer (BST) times to UTC", () => {
    expect(ukLocalToUtc("2026-12-10", "14:30")?.toISOString()).toBe("2026-12-10T14:30:00.000Z");
    expect(ukLocalToUtc("2026-07-01", "09:00")?.toISOString()).toBe("2026-07-01T08:00:00.000Z");
  });

  it("rejects invalid and skipped times; the repeated hour resolves to BST", () => {
    expect(ukLocalToUtc("2026-02-30", "10:00")).toBeNull();
    expect(ukLocalToUtc("2026-12-10", "25:00")).toBeNull();
    expect(ukLocalToUtc("10/12/2026", "10:00")).toBeNull();
    expect(ukLocalToUtc("2026-03-29", "01:30")).toBeNull(); // clocks go forward
    expect(ukLocalToUtc("2026-10-25", "01:30")?.toISOString()).toBe("2026-10-25T00:30:00.000Z");
  });

  it("formats with the right zone and round-trips", () => {
    expect(formatUk(new Date("2026-12-10T14:30:00Z"))).toBe("10 December 2026, 14:30 GMT");
    expect(formatUk(new Date("2026-07-01T08:00:00Z"))).toBe("1 July 2026, 09:00 BST");
    expect(ukDateTimeParts(new Date("2026-07-01T08:00:00Z"))).toEqual({ date: "2026-07-01", time: "09:00" });
  });

  it("gives UK billing month boundaries", () => {
    expect(ukMonthRange("2026-11")).toEqual({
      start: new Date("2026-11-01T00:00:00Z"),
      end: new Date("2026-12-01T00:00:00Z"),
    });
    expect(ukMonthRange("2026-07").start.toISOString()).toBe("2026-06-30T23:00:00.000Z");
    expect(ukMonthRange("2026-12").end.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("adds calendar months, clamping to the month's end", () => {
    expect(addMonths(new Date("2026-01-31T10:00:00Z"), 1).toISOString()).toBe("2026-02-28T10:00:00.000Z");
    expect(addMonths(new Date("2027-03-31T10:00:00Z"), 11).toISOString()).toBe("2028-02-29T10:00:00.000Z");
    expect(addMonths(new Date("2026-05-15T10:00:00Z"), 12).toISOString()).toBe("2027-05-15T10:00:00.000Z");
  });
});
