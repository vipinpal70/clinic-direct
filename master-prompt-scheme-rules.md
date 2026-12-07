# Master prompt: commission settings, VAT and Scheme Rules in Clinic Direct

You are working in an existing, deployed Next.js admin app, **Clinic Direct**. This
is a change to that app, not a new build. Read this whole prompt and the code it
points to before changing anything. Where this prompt and the code disagree,
trust the code, and report the difference.

---

## 1. What we are changing

1. **Remove the agreement workflow.** Today an admin sends a partnership agreement,
   the clinic signs it, then an admin approves it. All of that goes.
2. **Clinics register in Shopify as they do now.** There is no new registration
   step and no agreement link.
3. **Welcome email:** sent automatically once a clinic is registered.
4. **Commission rate:** Admin or Finance users set and finalise it, with the date
   and time it takes effect. The clinic is emailed when it is finalised.
5. **Which orders count:** only orders placed at or after the effective time of
   the rate in force, at that rate.
6. **VAT and Scheme Rules:** clinics record their VAT status and number and accept
   the current Scheme Rules. They are reminded at 11 months, then weekly from
   12 months if still outstanding.
7. **History:** every rate change, acceptance and email is kept.
8. **Shopify is the only source of clinic data, bank details included** (decided by
   the user on 2026-12-07). Clinics edit their details in Shopify. Bank details from
   the webhook are used directly, with no confirmation step and no admin check, so
   the private bank-details link is removed.

---

## 2. Facts about this codebase

Verify each fact before relying on it.

### Stack and operations
- **App:** Next.js 15 (App Router), TypeScript, Tailwind, Radix UI.
- **Database:** Prisma 6 on MongoDB Atlas, schema in `prisma/schema.prisma`.
  - **No migrations.** Schema changes use `npm run db:push` (indexes) and
    `db:generate`. Data changes are one-off scripts in `prisma/`, which preview by
    default and change data only with `--apply`. Follow the pattern in
    `prisma/migrate-clinic-status.ts`.
  - **Relations aren't enforced.** MongoDB has no foreign keys, so keep references
    consistent in code.
  - **Unique indexes treat a missing field as one shared value**, so only make a
    field unique when every document has it.
  - **Transactions work on Atlas.** Use `prisma.$transaction(async (tx) => …)`. A
    write conflict raises P2034: retry it. See `lib/commission-run.ts`.
- **Auth:** custom JWT session (`lib/session.ts`, `lib/jwt.ts`).
  - **Roles:** `super_admin`, `admin`, `finance`, `support`, `read_only`. Role
    rules are in `lib/roles.ts`, used by `middleware.ts`.
  - **Finance can only open `/invoices` and `/profile`**, so finance can't open
    commission settings today.
  - **Most API routes only check that someone is logged in** (`requireSession`).
    Use `requireRole(...)` for anything new.
- **Email:** nodemailer over SMTP (`lib/mailer.ts`).
  - Emails are sent inside the request. There's no queue, retry or delivery log.
  - Links in emails use `APP_URL`.
- **Hosting:** one PM2 process (`next start` on port 3009) behind nginx, deployed by
  `deploy.sh` (pull → `npm ci` → `db:generate` → build → PM2 reload).
- **No background jobs, scheduler or cron exist.**
- **No test framework exists.** `package.json` has no test script and the repo has no tests.
- **`.env` holds real production credentials**, and the Prisma client loads it
  automatically.

### Clinics and registration (Shopify webhooks are the only source)
- **Confirmed by the user: clinic registrations, clinic edits, bank details and
  orders all come from Shopify through webhooks.** Clinics edit their data in
  Shopify itself. This app has no registration or edit form, doesn't collect clinic
  details itself, and doesn't ask clinics to confirm anything.
- **Registration and updates happen in Shopify**, using the store's customer forms
  (theme or app). **Those forms are not in this repo.** The details arrive as lines
  like these in the Shopify customer `note`:
  ```
  Clinic code: 145E5678
  Clinic address: …
  Registered Business Name: …
  VAT number: -
  Bank account name: … / Bank account number: … / Sort code: …
  ```
  Older notes also include `accepted terms of service: true`.
- **Webhook:** Shopify `customers/create` and `customers/update` hit
  `/api/webhooks/clinic-data`. `/api/webhooks/shopify` handles `customers/*` the
  same way.
  - Every webhook must pass a Shopify HMAC check (`lib/webhook-auth.ts`, fail closed).
  - Every request is saved to Audit with personal data hidden (`lib/webhook-capture.ts`, `lib/pii.ts`).
- **Ingest:** `lib/shopify-ingest.ts` → `ingestCustomers`.
  - **Clinics only:** a customer is stored only if its note has a usable clinic code;
    patients are skipped.
  - **Codes:** `Clinic.code` is a permanent ID (`CUST-<shopifyId>`). `Clinic.clinicCode`
    is the business code that orders carry.
  - **Overwritten on every update:** name, email, phone, address, `businessName` and
    `vatNumber`. Commission, status and portal login are never touched by webhooks.
- **Note parsing:** `lib/shopify-transform.ts` → `parseCustomerNote` / `cleanNoteValue`.
  `-` and `N/A` count as empty. **`vatNumber` is stored but never validated.**
- **Bank details come from the webhook payload too.** The note carries lines like
  `Bank account name`, `Bank account number` and `Sort code` (sometimes `Bank name`),
  parsed by `lib/bank-details.ts`.
  - **Today (to change):** they're saved as an unconfirmed draft
    (`Clinic.shopifyBankDetails`). Only the clinic's submission on a signed portal
    link writes `Clinic.bankDetails`, the details used for self-billed invoices.
    After that, webhooks no longer change them.
  - **New rule (decided by the user):** see §4.7, "Bank details".
  - **Never exposed, and this stays:** bank details are never returned in webhook
    responses, error messages or logs, and are masked in Audit (`lib/pii.ts`).
- **Clinic portal (to be removed):** `/clinic/details/[code]?t=…`.
  - **Served by:** `app/api/portal/[code]` and `.../details`, using signed links
    from `lib/portal-token.ts`.
  - **Today:** clinics submit or confirm bank details and an optional VAT number
    (`taxExempt.vatId`) through it.
  - **No longer needed,** because all clinic data now comes from Shopify. Remove it
    (§4.7).
  - **Clinics don't log in.** `loginEmail` / `loginHash` exist but nothing uses them.
- **Audit masks clinic notes.** Only lines in `SAFE_NOTE_KEYS` (`lib/pii.ts`) are
  shown. **Every new note line must be parsed in `parseCustomerNote` and, if not
  sensitive, added to `SAFE_NOTE_KEYS`.**
- **Current welcome email:** `sendFirstProfileEmail` sends **"Complete your Clinic Direct
  profile"** (with the bank details link) once, when a clinic is first created. It
  counts sends in `emailSentCount` / `emailSentAt`, with a manual "Resend" in the admin.
  **With the portal gone, the new welcome email (§4.2) replaces it.**

### The agreement workflow and clinic portal (to be removed)
- **Libraries:** `lib/agreement.ts`, `sendAgreementEmail` in `lib/mailer.ts`, `lib/clinic-status.ts`
  (approval rules), and `approvalStage` / `approvalBlocker`.
- **API routes:** `app/api/clinics/[id]/agreement`, `app/api/portal/[code]/agreement`.
  Approval happens in `PATCH app/api/clinics/[id]`, which locks the agreement,
  applies `agreementCommissionPct` to `commissionPct` and stamps `activatedAt`.
- **Pages:** `app/clinic/consent/[code]`, `app/(admin)/approvals/*` (stages: New →
  Agreement sent → Ready → Approved), `app/(admin)/clinics/[id]/agreement-panel.tsx`
  (including its bank-details link and the Resend profile email button), and
  `components/clinics/send-agreement-dialog.tsx`.
- **Clinic portal:**
  - **Pages and API:** `app/clinic/details/[code]`, `app/api/portal/[code]` (including
    `.../details`), `lib/portal-token.ts`.
  - **Admin pieces:** `app/api/getProfileUrl`, `app/api/clinics/[id]/profile-email`
    and `sendProfileCompletionEmail`.
  - **Approval rule:** requiring `detailsSubmittedAt` for approval.
  - **Admin page labels:** "submitted / not confirmed" wording for bank details.
- **Database:**
  - All `agreement*` fields on `Clinic` and the `AgreementStatus` enum.
  - The `ClinicStatus` lifecycle `new → in_progress → active`, plus legacy `pending`.
  - Once their data is migrated (§4.7): `shopifyBankDetails`, `detailsSubmittedAt`,
    `taxExempt.vatId`, `emailSentCount` and `emailSentAt`.
  - **Removing fields:** Prisma on MongoDB leaves removed fields in existing
    documents, so clear them with a preview-first script.
- **Scripts and docs:** `prisma/migrate-clinic-status.ts`, `prisma/clinic-status-plan.ts`,
  `agreement.md`, `agreement-page-preview.html`.
- **Also mentioned in** dashboards, exports and filters. Search for `agreement`,
  `in_progress`, `activatedAt` and `approval`.

### Orders and commission (keep and extend, don't rebuild)
- **Order webhooks:** `/api/webhooks/clinic-order-data` and `/api/webhooks/shopify` (`orders/*`).
  - Orders are saved idempotently by `shopifyId`.
  - Older payloads never overwrite newer ones (compared by `updated_at`).
- **Clinic link:** `lib/shopify-transform.ts` → `readClinicCode` reads any spelling of
  the `Clinic code` note attribute, then `clinic_id_<code or Shopify customer id>` tags.
  - `lib/order-link.ts` → `resolveOrderLink` links an order **only by its own code**.
  - `Order.clinicLink` records how: `payload`, `manual` (set by an admin) or `none`.
  - Orders without a code stay unlinked and can be linked by hand.
  - `lib/order-sync.ts` re-checks every order.
- **Order time:** `Order.shopifyCreatedAt` is Shopify's `created_at`, not when the
  webhook arrived.
- **Rate:** `lib/commission.ts` → `resolveCommissionPct(clinicId)` picks, in order:
  clinic rule `clinic:{id}` → agreed rate (if `agreementLocked`) → `default` rule →
  `Clinic.commissionPct`.
  - This uses the **current** rate only; there's no rate history.
- **Eligibility:** `earnsCommission` counts orders placed at or after `activatedAt`.
- **Per order:** `commissionPct` and `commission` are saved on each `Order`
  (`lib/order-link.ts` → `commissionForLink`).
- **Per month:** one `Commission` record per clinic and month.
  - **Recalculation:** `POST /api/commissions` and `lib/commission-run.ts` (preview first).
  - **Locked:** approved, paid, cancelled or invoiced months are never changed;
    mismatches are listed for review.
  - **Unpaid:** corrected, even down to £0.
  - **Rate:** **one current rate for the whole month**.
  - **⚠️ Not merged yet:** this code is on the uncommitted branch
    `fix/commission-recalculation`. Ask the user to commit and merge it before you start.
- **Invoices:** built from **approved** `Commission` records (`app/api/invoices`); £0
  records are skipped. **There's no button to approve commission**; only the API
  (`PATCH /api/commissions/[id]`) can.
- **Confirmed rule:** a clinic's own orders (draft, discounted, tagged `clinic`)
  **earn commission** like any other linked order. Don't exclude them.
- **Commission base today:** the order's `total_price`, which includes VAT and
  shipping. Cancelled orders are excluded, but **refunded orders still earn the full
  amount**. The refunded total is saved as `Order.currentTotal`.

---

## 3. Where the original brief doesn't fit this codebase

Use these corrections instead of the original wording:

| Original brief | Do this instead |
|---|---|
| Build the registration form with VAT fields | The form lives in Shopify. Write a spec of the extra fields and note format for whoever maintains the Shopify theme or app. In this repo, parse and validate them server-side. Bad data can't be blocked at registration, so flag it and ask the clinic to fix it. |
| "Clinics update details on Shopify" (§1.8) but "in the platform" (§9) | **Confirmed: in Shopify.** Updates reach this app through the `customers/update` webhook. This app can't show the clinic a form, an error or a rejection. It records what arrives and flags anything missing or invalid (§4.7). |
| "Reject the update and don't save partially" (§9) | Shopify has already saved the change before the webhook arrives. Block bad updates in the Shopify form instead (part of the form spec). In this app, record what arrives and flag what's outstanding (§4.7). |
| Foreign keys, SQL migrations, rollback migrations | Prisma models, indexes via `db:push`, and preview-first data scripts. Rollback means a database backup plus a reverse script where practical. |
| "Use the existing queue or scheduler" | There isn't one. Build a durable job store in MongoDB (§4.6). |
| Existing tests | None exist. Add Vitest and write the tests (§6). |
| Admin **or Finance** set commission | Finance is blocked from these pages today. Change `lib/roles.ts` and enforce roles in every API route. |
| "Verify Shopify webhook signatures" | Already done (`lib/webhook-auth.ts`). Keep it. It now matters even more: valid webhooks write the bank details used for payments. |
| "Prevent duplicate commission entries on webhook retries" | Orders are already idempotent. Make the new rate history and emails idempotent too. |

---

## 4. Requirements

### 4.1 Registration (Shopify → webhook)
- **Shopify form spec** (deliverable): compulsory "VAT registration status" with
  two options, *VAT registered* and *I am not VAT registered in the UK*. A VAT
  number is required only when VAT registered. Scheme Rules acceptance must
  include its version.
  - Agree the exact note lines with the user, for example:
    `VAT registered: Yes|No`, `VAT number: GB123456789`,
    `Scheme Rules accepted: <version>`.
  - Or use customer metafields if the store's setup suits them better.
- **Parsing:** read the new lines in `parseCustomerNote`, and add the
  non-sensitive ones to `SAFE_NOTE_KEYS`.
- **VAT validation**, shared by registration and update webhooks: exactly
  `^GB\d{9}$`, no spaces or other characters.
  - Write one validator with specific messages: missing number, wrong prefix,
    wrong length, invalid characters, spaces.
  - Valid: `GB123456789`. Invalid: `123456789`, `GB12345678`, `GB1234567890`,
    `GB 123456789`, `GB12345A789`.
  - The user asked for this exact rule. It also rejects some real UK VAT numbers,
    so confirm D7 before relying on it.
- **Stored data:**
  - **Not registered:** VAT status false, VAT number null.
  - **Registered:** VAT status true and the validated number.
  - **Missing or invalid:** record that the clinic must fix it (e.g. `vatStatus: invalid`),
    and show it in the admin.
  - **Registered at:** Shopify `created_at` (`Clinic.joined`).
  - **Scheme Rules acceptance:** save it only if it was actually recorded, with its
    version and time.
- **No agreement page, link or approval step.**

### 4.2 Welcome email
- **Trigger:** once, the first time a clinic is stored. Make it idempotent with a
  key such as `welcome:<clinicId>`, so webhook retries and pulls can't send it twice.
- **Subject:** "Welcome to the Scheme – Clinic Registration Confirmed".
- **Content:**
  - Registration confirmed.
  - Scheme Rules acceptance, **only if recorded**.
  - The commission rate will be finalised separately.
  - Commission starts only from the finalised rate's effective date and time.
  - Support contact details.
  - No agreement or commission link.
  - Must not suggest commission has started.
- **Replaces "Complete your Clinic Direct profile":** the portal is gone, so there's
  no bank-details link to send. If bank details are missing or invalid in Shopify,
  the email may ask the clinic to add them **in Shopify**.
  - **Existing clinics:** they won't get a second welcome email.
  - **Idempotency:** count clinics that already received the profile email
    (`emailSentCount > 0`) as welcomed.
- **Sending:** through the job store (§4.6), never inside the webhook request.

### 4.3 Setting commission rates (Admin and Finance)
- **New model, `CommissionRate`** (name it to suit the code): clinic, rate %,
  scope (`all` for now), `effectiveFrom`, `effectiveTo` (null = open-ended),
  status (`draft` / `final` / `superseded`), set by, reason, created and
  finalised times.
  - **Never edit a finalised rate.** A change creates a new one and closes the
    previous one at the new `effectiveFrom`, in one transaction.
  - **Periods never overlap.** Reject a change that would.
  - **Every change goes to the audit log** (`lib/audit.ts`).
- **Clinic page section:**
  - **Shows:** clinic name and code, current rate, status, effective date and
    time with the time zone, who set it, when it was set, the previous rate and
    the full history.
  - **Actions:** enter a rate, review it, finalise it.
  - **Dates:** shown in UK time and stored in UTC (confirm, D4).
- **Permissions:** only `super_admin`, `admin` and `finance` can view, set or
  finalise rates.
  - Enforce it in the API with `requireRole`, and update `lib/roles.ts` so finance
    can open these pages.
  - **Remove `commissionPct` from `PATCH /api/clinics/[id]`**, which any logged-in
    user can call today.
  - Clinics can never change their rate.
- **Existing rate sources:** decide what happens to `Clinic.commissionPct`,
  `CommissionRule` (`default` and `clinic:{id}`) and `agreementCommissionPct`
  (D5). Rate history must become the single source of truth for a clinic's rate.
- **Clinic status:** replace the agreement lifecycle. A suggestion is New → Active
  once a finalised rate exists, plus `suspended` and `inactive` set by admins.
  The Approvals page and dashboards must follow.

### 4.4 Rate finalised email
- **Trigger:** only after the finalising transaction has committed, never for a
  rolled-back one. Idempotency key `commission-final:<rateId>`.
- **Subject:** "Your Clinic Commission Rate Has Been Finalized".
- **Content:**
  - The rate, e.g. "12% on all eligible products".
  - The effective date, time and time zone, all taken from the saved rate.
  - Orders placed with the clinic's code from that time count.
  - Earlier orders don't count under this rate.
- **Later changes:** each one sends a new email with the new rate and time.
- **Delivery record:** keep the send time and status.

### 4.5 Which orders earn commission
- **Rule:** an order earns commission when all of these are true:
  - It's linked to the clinic. Linking already exists, so reuse it, including
    manual links and the `clinic_id_` Shopify ID match.
  - A finalised rate covers the order time: `effectiveFrom ≤ shopifyCreatedAt <
    effectiveTo`.
  - The order isn't excluded by the accounting rules (D8, D9).

  That covering rate is applied.
- **Order time:** compare in UTC, using `Order.shopifyCreatedAt` (Shopify
  `created_at`). For draft orders `processed_at` can differ, so confirm (D6).
- **Replace `activatedAt` / `earnsCommission`** with the covering-rate lookup, in
  both `lib/order-link.ts` and `lib/commission-run.ts`.
- **Rate on each order:** save the rate's ID and percentage on the order.
- **Monthly totals:** a month can span two rates, so the monthly run must add up
  the commission of each order rather than applying one rate to the month's total.
- **Keep the safety rules** in `lib/commission-run.ts`: preview first, locked
  months untouched, mismatches listed for review, unpaid months corrected
  (including to £0), duplicate records set to £0, and one transaction per clinic.
- **Existing clinics:** create rate history from current data with a preview-first
  script, e.g. a rate from `commissionPct` effective from `activatedAt` (or
  `agreementApprovedAt`) for approved clinics, and nothing for unapproved ones.
  Show every assumption in the preview. **Never change locked months** while
  doing this.

### 4.6 Background jobs and reminders
- **Job store (`Notification` / outbox):**
  - **Fields:** clinic, type, idempotency key (unique), related version or
    snapshot, scheduled time, attempts, next attempt, status
    (`pending` / `sending` / `sent` / `failed`), provider message ID, last error
    (no personal data), and timestamps.
- **Worker:** a separate process (e.g. `npm run worker`, added to PM2 and
  `deploy.sh`) that runs every minute.
  - **Claiming jobs:** atomically, with a lease that expires, so it's safe across
    restarts and with more than one process.
  - **Atomic writes:** don't assume Prisma's `updateMany` on MongoDB is atomic.
    Use a unique index or `findAndModify` via `$runCommandRaw`.
  - **Retries:** with backoff and a maximum number of attempts.
  - **Not in the app process:** no `setInterval`, `node-cron` or `instrumentation.ts`
    in the Next.js process.
- **11-month VAT reminder** (separate rule):
  - **When:** 11 calendar months after the clinic's VAT details and Scheme Rules
    acceptance were last recorded. Pin down end-of-month dates.
  - **Subject:** "Action Required – Please Confirm Your VAT Details".
  - **Repeats:** once per recorded snapshot. Don't send it if the clinic has
    already updated since. Save which snapshot it was for.
  - **Who:** confirm whether it covers clinics that aren't VAT registered (D3).
- **Weekly reminder from 12 months** (separate rule):
  - **When:** the clinic hasn't accepted the **current** Scheme Rules version 12
    months after its last acceptance.
  - **Repeats:** weekly, until the update and acceptance are recorded.
  - **Subject:** "Reminder – VAT Details and Scheme Rules Confirmation Required".
  - **Stops:** immediately once acceptance is recorded.
- **Action link:** reminder emails need a link for the clinic to act on, which the
  original brief didn't include. Updates happen in Shopify, so link to the Shopify
  page where the clinic updates its details and accepts the Scheme Rules
  (confirm the URL with the user). Don't link to a new form in this app.

### 4.7 Scheme Rules and clinic self-service
- **Scheme Rules versions:** none exist yet.
  - **Model:** version, title, content or document link, effective from, published
    by, published at. "Current" means the latest published version.
  - **Admin page:** for publishing versions.
- **Acceptance records:** clinic, version, accepted at, accepted by (name / email
  given), and source (`shopify_registration` / `shopify_update`). Append-only.
- **Self-service updates happen in Shopify** (confirmed). Clinics change their
  details in the store, and the change reaches this app through the
  `customers/update` webhook into `ingestCustomers`. **Don't build an
  update form in this app.**
  - **Shopify form spec:** the update form must:
    - offer contact person, email, phone, address, VAT status and VAT number;
    - show the current Scheme Rules and require them to be accepted before saving;
    - write the accepted version into the note or a metafield (format: D11);
    - validate the VAT number on the form, with the same rule and messages as
      this app's validator.
  - **This app can't refuse a change.** Shopify has already saved it before the
    webhook arrives, so in one transaction per webhook:
    - **Contact fields:** save them. Shopify stays the source of truth, as it is now.
    - **VAT:** validate with the same validator as registration. If valid, record
      it as the new VAT snapshot with a timestamp. If missing or invalid, keep the
      last valid VAT details, mark the clinic as needing a fix and show it in the
      admin. Never save an invalid number as valid.
    - **Scheme Rules:** add an acceptance record only when the payload carries an
      acceptance of a version this app knows. If a VAT change arrives without a
      current acceptance, decide how to treat it (D13). Either way the clinic stays
      "acceptance outstanding", so the reminders continue.
  - **Unrelated updates:** Shopify also sends `customers/update` for things like
    marketing settings or order activity. These must not create a new acceptance,
    a new VAT snapshot or restart a reminder timer. Only record a change when the
    accepted version or the VAT details actually differ from what is stored.
  - **Commission:** clinics can never change their rate or any internal field. A
    webhook must never write commission data.

### 4.7a Bank details (decided by the user on 2026-12-07)
- **Source:** bank details from Shopify webhooks (`customers/create` and
  `customers/update`) are written straight into `Clinic.bankDetails` and used for
  self-billed invoices.
- **No confirmation and no checks:** clinics don't confirm them, and admins don't
  verify changes. **Don't add a confirmation step, an approval or a "hold until
  checked" flag.**
- **Risk accepted by the user:** anyone who can edit a Shopify customer note, or
  send a validly signed webhook, can change where commission is paid. Keep the
  webhook signature check (fail closed). Say this risk once in `docs/design.md`;
  don't keep raising it.
- **Updating:** on every webhook, update each field the note provides with a
  valid value.
  - **Valid values:** use the formats `lib/bank-details.ts` already enforces:
    account number 6–10 digits, sort code `12-34-56`, holder and bank names trimmed.
  - **Missing or invalid lines:** don't wipe or overwrite a stored valid value.
    Keep it and flag the clinic in the admin as "bank details incomplete or
    invalid in Shopify".
  - **Unrelated updates:** they leave bank details untouched.
- **History:** record each actual change in the audit log (`clinic.bank.updated`),
  showing **masked** values only (e.g. account `••••5678`, sort code `••-••-56`).
  This is a record, not an approval.
- **Never exposed:**
  - not in webhook responses, error messages or logs;
  - masked in Audit, keeping the `SAFE_NOTE_KEYS` allow list;
  - shown in full only on admin pages, as now.
- **Remove the portal:** delete everything listed under "Clinic portal" in §2.
- **One-off data script** (preview first, then `--apply`). For each clinic:
  - **Draft only:** if it has `shopifyBankDetails` and no `bankDetails`, move the
    draft into `bankDetails`.
  - **Differing details:** if it has portal-submitted `bankDetails` that differ
    from its Shopify note, list it with masked values. **Shopify will overwrite
    them on the next webhook**, so the user can fix those clinics in Shopify first.
    Don't overwrite them in the script.
  - **Clean-up:** clear `shopifyBankDetails`, `detailsSubmittedAt`, `taxExempt` and
    the profile-email counters once they're no longer used.

### 4.8 Admin screens
Keep to the current design (`components/shared/*`, `components/ui/*`, status
pills). Add or update:
- **Clinics:** list and detail showing VAT status and number, Scheme Rules status
  and version, registration date, rate history and the eligible orders.
- **Commission:** rate, effective time, eligible orders and calculations.
- **Reminders:** upcoming VAT reminders, overdue Scheme Rules confirmations,
  reminder history and the last email's status.
- **Agreements:** remove the agreement screens and the Approvals stages that
  depend on them.

---

## 5. Decisions to get from the user before building

Don't guess these. Ask, and record each answer and assumption in the design
document.

| # | Decision | Notes from the code |
|---|---|---|
| D1 | ~~Where do clinics edit their details?~~ **Answered: in Shopify itself, received by webhook.** Still to confirm: which Shopify page or form clinics use, and its URL for reminder emails. | Shopify customers can't normally edit their own note, so the store may need an app, metafields or a custom account page. |
| D2 | ~~Does the welcome email replace the "Complete your profile" email?~~ **Answered:** yes, because the portal is removed (§4.2). | — |
| D3 | Does the 11-month reminder go to clinics that aren't VAT registered? | — |
| D4 | Which time zone are effective times entered and shown in, and can they be backdated or set in the future? | Backdating changes past commission. |
| D5 | What happens to `Clinic.commissionPct`, `CommissionRule` (default / per clinic) and `agreementCommissionPct`? | Today they're combined by `resolveCommissionPct`. |
| D6 | Which Shopify time counts as order time: `created_at` or `processed_at`? | `created_at` is stored today. |
| D7 | Is the strict `GB` + 9 digits rule final? | It rejects real UK formats: 12-digit branch numbers, `GBGD…`/`GBHA…` for government and health bodies, and Northern Ireland `XI…`. |
| D8 | How are refunds treated? | Today a full refund still earns full commission. `Order.currentTotal` holds the refunded total. |
| D9 | What is commission calculated on? | Today: total including VAT and shipping. Alternatives: excluding VAT, or excluding shipping. |
| D10 | Which version did existing clinics accept? | Older notes only say `accepted terms of service: true`. The 12-month reminder depends on this. |
| D11 | What's the note format (or metafields) for VAT status and Scheme Rules acceptance? | — |
| D12 | Is an Approve button needed for monthly commission? | None exists. Only the API approves, and only approved months can be invoiced. |
| D14 | ~~How are bank details from Shopify used?~~ **Answered (2026-12-07):** directly, from every webhook. No confirmation on a private link, no admin check, and the user accepted the risk (§4.7a). | — |
| D13 | If a Shopify update changes VAT details without accepting the current Scheme Rules, are the new VAT details used? | This app can't block it, because Shopify saved it first. Options: use the new VAT details and keep acceptance outstanding, or hold them as unconfirmed until acceptance arrives. |

---

## 6. Testing

- **Add Vitest** and an `npm test` script.
- **Tests must never reach real systems:**
  - Override every value from `.env` with dummy ones in the test setup. The
    Prisma client loads `.env` automatically. Point `DATABASE_URL` at an
    unreachable or in-memory database, and SMTP at nothing.
  - Stub `fetch` (Shopify) and the mail transporter.
- **What to cover:**
  - Every case in the original brief §14, written against this code: VAT
    validation cases, role checks (including `support`, `read_only` and
    `finance`), rate history and overlaps, orders before / at / after the
    effective time, orders across a rate change in one month, duplicate webhooks,
    cancelled and refunded orders (per D8), email idempotency and retries,
    worker leases, both reminder rules starting and stopping.
  - **Bank details from webhooks:**
    - `customers/create` and `customers/update` write `bankDetails` directly.
    - Invalid or missing lines keep the stored valid values and flag the clinic.
    - Unrelated updates change nothing.
    - Each real change is audited with masked values only.
    - Values never appear in responses, logs or Audit.
    - The data script previews and moves drafts correctly.
  - **Portal removal:** the old `/clinic/details` link and `/api/portal/*` routes
    are gone (404) and can't change anything.
  - **Webhook-driven updates:** `customers/update` payloads with valid VAT,
    invalid VAT, no acceptance, an old version or the current version. Also
    unrelated updates that must change nothing, retried deliveries, and the
    one-transaction rollback when a write fails.
  - Rerun the existing behaviours as regression tests: clinic code parsing,
    patient skipping, bank details not leaking, Audit redaction, order
    linking and manual links, commission locks.
- **Also run:** `npx tsc --noEmit`, `npm run lint` and `npm run build`, all with
  dummy environment values.
- **Report:** pass or fail for each, without leaving anything out.

---

## 7. Order of work

1. **Audit:** read the files named in §2 and write `docs/architecture-audit.md`:
   current flows, files to change, files to keep, risks.
2. **Decisions:** ask the user the questions in §5, and wait for answers on
   anything that changes money, emails or data.
3. **Design:** write `docs/design.md` covering the new workflow, models and
   indexes, data scripts, the job store and worker, email templates, the
   permission changes, and which answers are confirmed versus assumed.
4. **Build in testable steps:**
   1. Rate history and permissions.
   2. Order eligibility and the monthly run.
   3. Job store, worker and emails.
   4. VAT and Scheme Rules parsing and models.
   5. Handling updates from the `customers/update` webhook, including bank details (§4.7a).
   6. Remove the agreement workflow and the clinic portal, and run the bank-details data script.
   7. Admin screens.
5. **Data scripts:** preview by default and change data only with `--apply`.
   Never run them against the real database yourself.
6. **Wrap-up:** run the tests and checks, then write `docs/deployment.md`: new
   environment variables, `db:push`, the order to run scripts in, the worker in
   PM2 and `deploy.sh`, backup and rollback, and known risks.

---

## 8. Don'ts

1. **Don't rebuild** working parts, especially Shopify ingest, order linking, the
   order sync and webhook signature checks.
2. **Don't weaken existing safeguards:**
   - webhooks that fail closed;
   - Audit redaction and the `SAFE_NOTE_KEYS` allow list;
   - bank details that never appear in responses, logs or errors, and are
     masked in Audit and the audit log;
   - stored valid bank details that are never wiped by missing or invalid note
     lines;
   - preview-first commission runs, and locked months that never change;
   - the confirmed rule that clinics' own orders earn commission.
3. **Don't send agreement links,** and don't keep the agreement workflow or the
   clinic portal. Don't add a confirmation or approval step for bank details.
   The user decided against it.
4. **Clinics can't change their rate.** Admin, finance and API access is
   checked on the server.
5. **Don't count orders** from before the effective time of the rate that
   covers them.
6. **Don't overwrite or delete** finalised rate history.
7. **Don't send duplicate automatic emails,** don't send emails inside API
   requests, and don't schedule jobs in the app process.
8. **Don't hard-code** dates, rates or Scheme Rules versions.
9. **Don't touch real data:** no connecting to the production database, no
   real emails, and no running scripts with `--apply`.
10. **Don't commit, push or deploy** without the user asking.
11. **Don't log personal or bank data,** or put it in error messages.
12. **Don't claim something is done or tested** without the evidence.

---

## 9. What to hand back

1. What was removed, and what replaced it.
2. New and changed files.
3. Model and index changes, and the data scripts with their preview output on
   test data.
4. The Shopify spec for whoever maintains the store: the registration and update
   form fields (including bank details), the VAT validation messages, Scheme Rules
   acceptance, and the note lines or metafields this app expects.
5. Email templates and the worker setup.
6. How commission is now worked out, with a worked example spanning a rate change.
7. Test results.
8. Decisions still open.
9. Deployment and rollback steps.
