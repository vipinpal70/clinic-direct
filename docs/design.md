# Design: commission rate history, VAT and Scheme Rules

Implements `master-prompt-scheme-rules.md`. Read `docs/architecture-audit.md`
for what was there before.

## Decisions

All confirmed by the user unless marked **assumed**.

| # | Decision |
|---|---|
| D1 | `CLINIC_UPDATE_URL` setting, filled in later. Emails work without it. |
| D2 | The welcome email replaces "Complete your profile". |
| D3 | 11-month VAT reminder for VAT-registered clinics only. |
| D4 | Effective time entered in UK time, now or later only (never backdated), stored in UTC. |
| D5 | Rate history is the only source of rates. The default rule only pre-fills the rate box. |
| D6 | Order time = Shopify `processed_at`, else `created_at`. |
| D7 | VAT number: strict `GB` + 9 digits. |
| D8/D9 | Commission on the total after refunds, including VAT and shipping. Cancelled orders earn 0. |
| D10 | Old `accepted terms of service: true` = version 1, accepted at the registration date. |
| D11 | Note lines: see `docs/shopify-spec.md`. |
| D12 | Approve button on the Commission page for admin, super admin and finance. |
| D13 | A VAT change is held until the current Scheme Rules are accepted. |
| D14 | Bank details from webhooks are used directly; no confirmation (2026-12-07). |
| — | A Scheme Rules version is a name plus a document link (https). |
| **Assumed** | A note that repeats acceptance of the current version (with no new timestamp) still counts as "current rules accepted" for D13, so a VAT change in that save is applied. |
| **Assumed** | A rate is for all products (`scope: "all"`); product rules are not used. |
| **Assumed** | Rates are 0–100% exclusive of 0. A clinic is stopped by suspending it, not by a 0% rate. |
| **Assumed** | Existing clinics get no welcome email (the data script marks them as welcomed). |

## Workflow

1. **Registration:** `customers/create` → clinic stored as **New** with VAT,
   Scheme Rules acceptance and bank details from the note, all in one
   transaction (`lib/clinic-profile.ts`). A welcome email is queued.
2. **Commission setup:** New clinics are listed on **Commission setup**
   (`/approvals`). Admin or finance opens the clinic, reviews, and finalises a
   rate effective now or at a later UK time. In one transaction: the rate is
   added, the clinic becomes **Active**, the audit log is written and the "rate
   finalised" email is queued (`lib/commission-rates.ts`).
3. **Rate changes:** a new rate from now or later. A future rate can be cancelled
   until it starts; one in force can't be changed, only replaced. Rates are never
   edited or deleted.
4. **Orders:** each order stores the rate in force at its order time
   (`orderCommission`). The monthly run adds each order up at its own rate.
5. **Updates:** `customers/update` → VAT, acceptance and bank details applied as
   in `docs/shopify-spec.md`.
6. **Reminders:** the worker queues the 11-month VAT reminder and weekly Scheme
   Rules reminders, and re-checks each one just before sending.

Statuses: `new` (no rate) → `active` (has a rate). `suspended` and `inactive` are
set by hand by admin or finance. Making a clinic active needs a final rate.
Legacy `in_progress` / `pending` are shown as New until the data script converts them.

## Models (MongoDB, `prisma/schema.prisma`)

| Model | Purpose | Indexes |
|---|---|---|
| `CommissionRate` | Rate history: rate, effectiveFrom (UTC), status final/cancelled, previousRate, reason, who set or cancelled it. | `(clinicId, effectiveFrom)` |
| `SchemeRules` | Published versions: version, title, documentUrl, publishedAt. | `version` unique |
| `SchemeRulesAcceptance` | Every acceptance: clinic, version, acceptedAt, source. | `dedupeKey` unique; `(clinicId, acceptedAt)` |
| `Notification` | Email job store. | `idempotencyKey` unique; status/nextAttemptAt |
| `Clinic` (new fields) | vatRegistered, vatNumber, vatRecordedAt, vatIssue, pendingVat, schemeRulesVersion, schemeRulesAcceptedAt, schemeRulesIssue, bankIssue, welcomeQueuedAt. | `status` |
| `Order` (new fields) | processedAt, commissionRateId. | |

Legacy clinic fields (`commissionPct`, `activatedAt`, `agreementApprovedAt`,
`agreementLocked`, `shopifyBankDetails`, `emailSentCount`) stay in the schema
only for the data script. Remove them once it has run with `--unset-legacy`.

## Email job store and worker

- Emails are queued as `Notification` rows inside the business transaction, each
  with a unique `idempotencyKey`:
  - `welcome:<clinicId>`
  - `commission-final:<rateId>`
  - `vat-reminder:<clinicId>:<baseISO>`
  - `scheme-weekly:<clinicId>:<baseISO>:<week>`

  A key can only be queued once, so no email is queued twice.
- `scripts/worker.ts` (PM2 process `clinic-direct-worker`) ticks every 60 s:
  1. Queues due reminders.
  2. Claims jobs one at a time in a transaction, with a 5-minute lease.
  3. Re-checks that the email is still due (a cancelled rate or a restarted clock means skip).
  4. Sends it and records sent, skipped or failed.
- Failed sends retry after 1 min, 5 min, 30 min, 2 h and 12 h, then stop as
  `failed`. Admins can retry a failed email from the clinic's Emails tab or
  `/reminders`. Stored errors have email addresses removed.
- No email is sent inside an API request, and nothing is scheduled in the web process.

### Reminder rules

- **VAT (D3):** VAT-registered clinics, not inactive. Clock = the later of VAT
  recorded and acceptance of the current rules, else registration. Due at +11
  months; dropped if not sent by +12 months.
- **Scheme Rules weekly:** clinics that aren't inactive, once a version is
  published. Clock = last acceptance of the then-current version, else
  registration. Weekly from +12 months; week n = whole weeks since then.
  Accepting the current version restarts the clock and stops the emails.
- After downtime, missed weeks are not sent in a batch: only the current week is.

## Permissions

| Action | Roles |
|---|---|
| Set or cancel rates, change clinic status, approve commission, retry emails, `/reminders` | super_admin, admin, finance |
| Publish Scheme Rules (`/scheme-rules`), `/audit` | super_admin, admin |

Checked on the server in every API route (`requireRole`) and in middleware for pages.

## Removed

The agreement workflow (send, consent page, approval, snapshot, lock), the clinic
portal (`/clinic/*`, `/api/portal/*`, logins, profile emails, the credentials
form), "Complete your profile" emails, and `commissionPct` on clinics. Bank
details are no longer submitted by clinics; Shopify is the only source.

## Data script

`prisma/migrate-scheme-rules.ts`: preview by default; `--apply` writes;
`--unset-legacy` removes old fields. Steps are listed in the script header and
`docs/deployment.md`.
