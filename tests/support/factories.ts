import { db } from "./setup";

let n = 0;

export const ADMIN = { id: "a".repeat(24), email: "admin@clinic.test" };

export function makeClinic(data: Record<string, unknown> = {}) {
  n++;
  return db.clinic.create({
    data: {
      name: `Clinic ${n}`,
      code: `CUST-${1000 + n}`,
      clinicCode: `CLN${n}`,
      email: `clinic${n}@example.com`,
      ...data,
    },
  }) as Promise<{ id: string } & Record<string, unknown>>;
}

export function makeRate(clinicId: string, rate: number, effectiveFrom: Date, data: Record<string, unknown> = {}) {
  return db.commissionRate.create({
    data: { clinicId, rate, effectiveFrom, setByEmail: ADMIN.email, ...data },
  }) as Promise<{ id: string } & Record<string, unknown>>;
}

export function publishVersion(version: string, publishedAt: Date) {
  return db.schemeRules.create({
    data: { version, title: `Scheme Rules ${version}`, documentUrl: `https://docs.test/${version}.pdf`, publishedAt, publishedByEmail: ADMIN.email },
  });
}
