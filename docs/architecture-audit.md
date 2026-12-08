# Architecture audit (before the Scheme Rules change)

The state of the code on `master` at 97ce2a0, before
`master-prompt-scheme-rules.md` was implemented.

## Stack

Next.js 15 App Router; Prisma 6 on MongoDB Atlas (no migrations: `db push` and
one-off scripts); custom JWT sessions with roles super_admin, admin, finance,
support and read_only; nodemailer SMTP; PM2 behind nginx, deployed by `deploy.sh`.

## Flows found

| Flow | Where | State |
|---|---|---|
| Shopify customer webhooks → clinic | `app/api/webhooks/shopify`, `lib/shopify-ingest.ts`, `lib/shopify-transform.ts` | Kept. Signature check fails closed. Only customers with a clinic code are stored. |
| Order webhooks, linking and sync | `lib/order-link.ts`, `lib/order-sync.ts` | Kept. Commission now comes from rate history. |
| Agreement workflow | `lib/agreement.ts`, `app/clinic/consent`, `app/api/portal/*`, approvals dialogs | **Removed.** Status went new → in_progress → active on signature plus admin approval; `activatedAt` gated commission. |
| Clinic portal (details form, login, profile emails) | `app/clinic/details`, `lib/portal-token.ts`, credentials and profile-email routes | **Removed.** Bank details used to be submitted here; Shopify is now the only source (D14). |
| Commission rate | `clinic.commissionPct` plus `clinic:{id}` rules, resolved at run time | **Replaced** by `CommissionRate` history. |
| Monthly commission run | `lib/commission-run.ts` | Kept: preview first, locked months, a transaction per clinic. Now adds up each order at its own rate. |
| Invoices | `app/api/invoices`, `lib/invoice-pdf.ts` | Unchanged. |
| Audit and webhook capture | `lib/audit.ts`, `lib/webhook-capture.ts`, `lib/pii.ts` | Kept. New note keys added to the `SAFE_NOTE_KEYS` allow list; "accepted by" stays hidden. |
| Emails | `lib/mailer.ts`, sent inside requests | **Changed:** clinic emails now go through the job store and worker. |

## Risks found

- No job runner: emails were sent inside API requests, with no retry.
- Commission depended on a rate resolved at run time, so changing a rate changed
  past months.
- The clinic portal was a public, unauthenticated surface with bank details.
- MongoDB specifics:
  - fields can be null or unset, so filters must cover both;
  - unique indexes only exist after `db push`;
  - transactions can hit write conflicts (P2034).
- `.env` holds production credentials and Prisma loads it automatically, so
  tests and builds must override every value.
