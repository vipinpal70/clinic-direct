# Deploying the Scheme Rules change

For whoever deploys to the server. This release removes the agreement workflow
and clinic portal, adds commission rate history, and adds an **email worker**
process.

## 1. Before you start

1. **Back up the database** (Atlas snapshot, or `mongodump --uri "$DATABASE_URL" --out backup-$(date +%F)`).
   The data script and `--unset-legacy` change existing clinics.
2. **Agree the first rates with finance.** The data script's preview lists one
   rate per active or suspended clinic, marked CHECK.
3. **Have version 1 of the Scheme Rules ready:** a name (for example `2026-01`)
   and an https link to the document. The Shopify store must use the same name.

## 2. Environment variables (`.env`)

| Variable | Required | Purpose |
|---|---|---|
| `CLINIC_UPDATE_URL` | No (D1) | Store page where clinics update details. Reminder emails link to it; without it they tell the clinic to update their account in the store. |
| `SUPPORT_EMAIL` | No | Contact address in clinic emails. Defaults to the `MAIL_FROM` address. |
| `SCHEME_RULES_PDF` | No | Path of the Scheme Rules PDF attached to the welcome email. Defaults to `assets/clinic-scheme-rules.pdf` in the app folder. If the file is missing, welcome emails wait and retry (shown as failed on `/reminders`) rather than going out without it. |

No variables were removed. The worker uses the same `.env` as the app
(`DATABASE_URL`, `SMTP_*`, `MAIL_FROM`).

## 3. Order of steps

```bash
cd /home/ubuntu/clinic-direct
git pull
npm ci
npm run db:generate
npm run db:push            # new collections and unique indexes (see below)

# Preview the data changes; nothing is written. Read the output.
npx tsx prisma/migrate-scheme-rules.ts

# Apply steps 1–6.
npx tsx prisma/migrate-scheme-rules.ts --apply

./deploy.sh                # builds, reloads the app, starts the worker
```

Then, in the app:

1. Sign in as an admin and **publish Scheme Rules version 1** on `/scheme-rules`.
2. Run the data script once more with `--apply` to record legacy acceptances
   (step 6, D10). The other steps are already done and change nothing.
3. Check the clinic list, rates and **Commission setup** page.
4. Once happy (for example after a week), remove the old fields:
   `npx tsx prisma/migrate-scheme-rules.ts --apply --unset-legacy`.
   Then delete the legacy field block from `prisma/schema.prisma` (marked
   "Legacy fields") and run `npm run db:generate`.

### `db push`

Creates `commission_rates`, `scheme_rules`, `scheme_rules_acceptances` and
`notifications`, plus these indexes:

- unique `notifications.idempotencyKey`
- unique `scheme_rules.version`
- unique `scheme_rules_acceptances.dedupeKey`
- `clinics.status`

The unique indexes are what stop duplicate emails and acceptances, so the worker
must not run before `db push`. `db push` doesn't delete documents. If it
reports a conflict, stop and investigate. Don't use `--accept-data-loss`.

### Why this order

- The data script marks existing clinics as welcomed **before** the worker
  starts. The worker would only welcome clinics created in the last 7 days in
  any case, so old clinics are never emailed.
- Weekly Scheme Rules reminders start only once a version is published. When you
  publish version 1, clinics registered more than 12 months ago without an
  acceptance get their first reminder within a minute. That is the rule (weekly
  from 12 months). If you want to delay it, stop the worker first
  (`pm2 stop clinic-direct-worker`) and start it when ready.
- VAT reminders need a recorded VAT status. Existing clinics have none until
  their next Shopify update, so none are sent at first.

## 4. The worker

- PM2 process `clinic-direct-worker` (`npm run worker` → `scripts/worker.ts`).
  `deploy.sh` starts it, or restarts it on each deploy.
- It ticks every 60 seconds. Run one tick by hand with
  `npx tsx scripts/worker.ts --once`.
- Logs: `pm2 logs clinic-direct-worker`.
- Failed emails are listed on `/reminders`, with a Retry button.
- One worker is enough. Running two is safe: jobs are claimed with a lease.

After deploying, check:

```bash
pm2 status
pm2 logs clinic-direct-worker --lines 50
```

## 5. Rollback

1. `pm2 stop clinic-direct-worker` (stops all clinic emails).
2. `git checkout <previous commit>`, then `npm ci && npm run db:generate && npm run build && pm2 reload clinic-direct`.
3. Data:
   - **Before `--unset-legacy`:** the old code still finds `commissionPct`,
     `activatedAt` and the other legacy fields. Statuses changed from
     `in_progress` / `pending` to `new`, and `clinic:{id}` rules were
     deactivated: re-activate them from the audit log entry
     `commission.rule.deactivated`, which lists the ids. The new collections
     can stay; the old code ignores them.
   - **After `--unset-legacy`:** restore the backup from step 1.1. The agreement
     and portal fields are gone.
4. Portal links already sent to clinics stopped working with this release. Old
   agreements can't be resumed.

## 6. Known risks

- **Duplicate email (rare):** if the worker crashes after the mail server
  accepts an email but before it is marked sent, it is sent again after the
  5-minute lease runs out.
- **Cancelled rate after its email was sent:** the clinic isn't told
  automatically. Contact them.
- **Missed weekly reminders:** after downtime, only the current week's reminder
  is sent, not the missed ones.
- **Write conflicts:** MongoDB transaction write conflicts are retried in the
  commission run. They have only been tested against an in-memory fake, not
  real Atlas.
- **Shopify note format:** the store must write the lines in
  `docs/shopify-spec.md`. An unpublished Scheme Rules version name is flagged
  and ignored.
- **Invoice wording:** self-billed invoices still say "under your partnership
  agreement" (`lib/invoice-pdf.ts`, `lib/mailer.ts`). Check whether this should
  now refer to the Scheme Rules.
