// UK time helpers. Effective times are entered and shown in UK time (GMT in
// winter, BST in summer) and stored in UTC (decision D4). Pure, no libraries.

export const UK_TIME_ZONE = "Europe/London";

function partsIn(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute"), second: get("second") };
}

/** Minutes UK time is ahead of UTC at that instant (0 or 60). */
function ukOffsetMinutes(date: Date): number {
  const p = partsIn(date, UK_TIME_ZONE);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

/**
 * "2026-12-10" + "14:30" in UK time → the UTC instant. Returns null for an
 * invalid input or a time that doesn't exist (the hour skipped when clocks go
 * forward). In the repeated hour when clocks go back, the earlier (BST) one wins.
 */
export function ukLocalToUtc(date: string, time = "00:00"): Date | null {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = /^(\d{2}):(\d{2})$/.exec(time);
  if (!d || !t) return null;
  const [y, mo, da, h, mi] = [+d[1], +d[2], +d[3], +t[1], +t[2]];
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || h > 23 || mi > 59) return null;
  const naive = Date.UTC(y, mo - 1, da, h, mi);
  // Try the BST reading first so the repeated hour resolves to the earlier instant.
  for (const offset of [60, 0]) {
    const candidate = new Date(naive - offset * 60000);
    if (ukOffsetMinutes(candidate) !== offset) continue;
    const p = partsIn(candidate, UK_TIME_ZONE);
    if (p.year === y && p.month === mo && p.day === da && p.hour === h && p.minute === mi) return candidate;
  }
  return null;
}

/** "10 December 2026, 14:30 GMT" — the zone is GMT or BST at that instant. */
export function formatUk(date: Date): string {
  const p = partsIn(date, UK_TIME_ZONE);
  const month = new Intl.DateTimeFormat("en-GB", { timeZone: UK_TIME_ZONE, month: "long" }).format(date);
  const zone = ukOffsetMinutes(date) === 60 ? "BST" : "GMT";
  return `${p.day} ${month} ${p.year}, ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")} ${zone}`;
}

/** The UK calendar date and time, for pre-filling date/time inputs. */
export function ukDateTimeParts(date: Date): { date: string; time: string } {
  const p = partsIn(date, UK_TIME_ZONE);
  const pad = (n: number) => String(n).padStart(2, "0");
  return { date: `${p.year}-${pad(p.month)}-${pad(p.day)}`, time: `${pad(p.hour)}:${pad(p.minute)}` };
}

/** UTC start and end of a billing month ("2026-11") in UK time. */
export function ukMonthRange(period: string): { start: Date; end: Date } {
  const [year, month] = period.split("-").map(Number);
  const next = month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, "0")}`;
  return {
    start: ukLocalToUtc(`${period}-01`)!,
    end: ukLocalToUtc(`${next}-01`)!,
  };
}

/**
 * Adds calendar months in UTC, clamping to the month's last day: 31 Jan + 1 month
 * = 28 or 29 Feb, 31 Mar + 11 months = 29 Feb.
 */
export function addMonths(date: Date, months: number): Date {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const target = new Date(Date.UTC(y, m, 1, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return target;
}
