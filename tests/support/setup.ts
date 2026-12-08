/* Runs before every test file. Replaces every real setting with a dummy, so
 * nothing can reach the production database, Shopify or the mail server — the
 * Prisma client would otherwise load the real values from .env. */
import { beforeEach, vi } from "vitest";
import { createFakePrisma } from "./fake-prisma";

Object.assign(process.env, {
  NODE_ENV: "test",
  DATABASE_URL: "mongodb://127.0.0.1:1/test?serverSelectionTimeoutMS=200",
  JWT_SECRET: "test-only-secret",
  APP_URL: "https://clinic.test",
  SHOPIFY_STORE_URL: "",
  SHOPIFY_CLIENT_ID: "",
  SHOPIFY_CLIENT_SECRET: "",
  SHOPIFY_ADMIN_API_KEY: "",
  SHOPIFY_WEBHOOK_SECRET: "test-webhook-secret",
  CLINIC_WEBHOOK_SECRET: "",
  SMTP_HOST: "127.0.0.1",
  SMTP_PORT: "1",
  SMTP_USER: "",
  SMTP_PASSWORD: "",
  MAIL_FROM: "Clinic Direct <test@clinic.test>",
  SUPPORT_EMAIL: "support@clinic.test",
  CLINIC_UPDATE_URL: "",
});

export const db = createFakePrisma();
(globalThis as unknown as { prisma: unknown }).prisma = db;

// Mail is never really sent: the transporter records what would have gone out.
export const sentMail: Record<string, unknown>[] = [];
/** Set to make the next N sends fail (SMTP error). */
export const mailFailures = { next: 0 };
vi.mock("nodemailer", () => ({
  default: {
    createTransport: () => ({
      sendMail: async (message: Record<string, unknown>) => {
        if (mailFailures.next > 0) {
          mailFailures.next--;
          throw new Error("SMTP 451 temporary failure for clinic@example.com");
        }
        sentMail.push(message);
        return { messageId: `<test-${sentMail.length}@clinic.test>` };
      },
    }),
  },
}));

// Any real network call fails the test.
globalThis.fetch = (async (url: string) => {
  throw new Error(`Unexpected network call in a test: ${url}`);
}) as typeof fetch;

beforeEach(() => {
  db.$reset();
  sentMail.length = 0;
  mailFailures.next = 0;
});
