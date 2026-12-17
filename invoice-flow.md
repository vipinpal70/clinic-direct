# Invoice Flow — How Self-Billed Invoices Are Created, Generated & Managed

This document explains the full lifecycle of **self-billed invoices** in the Clinic
Direct Admin app: where the data comes from, how invoices are generated, and how
they move through their status lifecycle until paid.

> **What is a "self-billed" invoice here?**
> Clinic Direct raises the invoice *on behalf of the clinic* for the commission it
> owes that clinic. The clinic never sends an invoice — the admin generates one
> per clinic per billing period from that clinic's approved commissions, then
> "pushes" it to the downstream finance system (Orderwise).

---

## 1. The data chain

Invoices sit at the **end** of a chain. Nothing about an invoice is entered by
hand — it is derived entirely from upstream records:

```
Shopify Orders  ──►  Commission run  ──►  Commissions approved  ──►  Invoices generated  ──►  Pushed to Orderwise  ──►  Paid
   (orders)          (per clinic/month)      (finance review)        (1 per clinic/period)      (status: pushed)      (status: paid)
```

| Model        | Role in the chain                                                                 |
|--------------|-----------------------------------------------------------------------------------|
| `Order`      | Raw sales ingested from Shopify. Each has a `total`, `clinicId`, and date.        |
| `Commission` | Monthly per-clinic summary: sum of orders × rate, plus VAT. Has a `status`.       |
| `Invoice`    | One per clinic per period, generated from that clinic's **approved** commissions. |

---

## 2. Upstream: how commissions get ready to invoice

Invoices can only be generated from commissions whose `status` is `approved` and
which have **not already been attached to an invoice**.

### 2a. Commission run — `POST /api/commissions`
*(`app/api/commissions/route.ts`, rules in `lib/commission-run.ts`)*

Body: `{ period: "YYYY-MM", preview?: boolean }`. With `preview: true` nothing is
saved. The Commission page always previews first, and any month can be chosen.

It checks every **active** clinic, plus any clinic that already has a record for
that month:

1. Fetch the clinic's orders for the month (UK calendar month, `lib/uk-time.ts`),
   by order time: Shopify `processed_at`, else `created_at` (D6).
2. Each order earns the clinic's rate **in force at that order time**, from its
   rate history (`rateAt` in `lib/commission.ts`). Orders before the clinic's
   first rate earn nothing; cancelled orders earn nothing.
3. Each order's base is its total after refunds (`currentTotal`, else `total`),
   including VAT and shipping (D8/D9). `gross` = sum of the bases.
4. `commission` = sum of each order's `round(base × rate) / 100`, and `vat` = 20%
   of it **for a VAT-registered clinic, otherwise £0**. The record's `rate` is
   the month's single rate, or the blended rate (`commission ÷ gross`) when the
   month spans a rate change.

   Example: 10% from 1 June, 15% from 15 June 12:00 UTC. Orders: £100 on 10 June
   (→ £10), £200 on 20 June (→ £30), £100 on 21 June refunded down to £40
   (→ £6), £500 cancelled (→ £0). June: gross £340, commission £46, rate 13.53%,
   VAT £9.20 (£0 if not VAT registered). (`tests/commission-run.test.ts`)
5. Save the result:
   - **Unpaid (`payable`) with no invoice:** corrected up or down, including to £0.
   - **Approved, paid or invoiced:** locked. If it no longer matches the orders, it
     is listed for review and not changed.
   - **All records cancelled:** left cancelled; no new record is created.
   - **Extra unpaid records for the same clinic and month:** set to £0. If another
     record is locked, they are listed for review instead.
   - **No record yet:** created as `payable`, for active clinics with orders only.

Each clinic is saved in its own transaction, so an approval made during the run
can't be overwritten. Every change is in the audit log as `commission.recalculated`.

### 2b. Approval — `PATCH /api/commissions/[id]`
*(`app/api/commissions/[id]/route.ts`)*

Admin, super admin or finance approve commissions from the Commission page (D12):
`payable` → `approved` / `cancelled`; `approved` → `payable` / `paid` / `cancelled`;
`cancelled` → `payable`. Invoiced records can only be marked paid, and a £0
record can't be approved. Only **`approved`** commissions
are eligible to be invoiced. Every status change is written to the audit log.

---

## 3. Generating invoices — `POST /api/invoices`
*(`app/api/invoices/route.ts`)*

This is the core "create invoices" step. Triggered from the Invoices page UI
(the **Generate invoices** button + period dropdown).

**Input:** `{ period: "YYYY-MM" }` (validated with Zod).

**Logic:**

1. Compute the period window: the **UK** calendar month (`periodRange` in
   `lib/commission-run.ts`), the same window the commission run uses to find
   an existing invoice. In BST, `periodStart` is 23:00 UTC the day before.
2. Find all commissions that are:
   - in the given `period`,
   - `status: "approved"`,
   - **not yet invoiced** — matched as `invoiceId == null` **OR** `invoiceId` unset.
     (Both conditions are needed: seeded records have the field absent, which
     Prisma's `invoiceId: null` alone would not catch.)
   - If none are found → `400 "No approved commissions ready to invoice for this period"`.
3. **Group the commissions by `clinicId`** → one invoice per clinic.
4. **Idempotency guard:** load clinics that already have an invoice for this
   `periodStart`, and **skip** them, so re-running the generator can't produce a
   duplicate invoice for the same clinic + period.
5. For each remaining clinic (`lib/invoice-document.ts`):
   - **Template:** VAT registered with a valid VAT number → **VAT invoice**;
     not registered, or no VAT details → **non-VAT invoice** (VAT £0). VAT
     registered **without** a valid number → not invoiced, and reported back
     as `blocked` with the reason, until Shopify sends a valid number.
   - **Lines:** one per product, `<Product> Commission`, Qty 1. The approved
     commission total is shared across products by what each earned (each
     order's commission split by its line items' value after refunds and
     discounts), and the pennies are shared so the lines add up exactly to the
     approved total. Orders without line items go on one `Commission` line.
   - **VAT** is 20% per line, rounded per line (£5.00 → £6.00, £7.00 → £8.40).
     `commission` = sum of line nets, `vat` = sum of line VAT, `total` = both.
   - **Frozen details:** `vatInvoice`, `lines`, `supplier` (registered business
     name, address, email, phone, VAT number, company number) and `payTo` (bank
     details) are saved on the invoice, so it prints the same every time.
   - Create the `Invoice` with `status: "issued"` and a freshly allocated
     invoice **number** (see below).
   - Update all those commission records to point at the new invoice
     (`invoiceId = invoice.id`) — this marks them as consumed so they won't be
     re-invoiced.
6. Write an audit log entry (`invoice.generated`) recording how many were
   created, skipped and not invoiced.

**Response:** `201` with the created invoices (and a `skipped` count and a
`blocked` list if any).

### The PDF and the email

`lib/invoice-pdf.ts` lays out the client's two templates (`VAT INVOICE
Template.docx`, `NON VAT INVOICE Template.docx`): the clinic as supplier, invoice
number, date and period, **Bill to** Clarity pharma (with its VAT number
GB792451706), the line table, totals (Net total, VAT total and Total on a VAT
invoice), the bank details and the template's note about VAT. Rows with no
value (no phone, company number, bank name, IBAN or BIC) are left out. The
download (`GET /api/invoices/[id]/pdf`) and the email (`POST
/api/invoices/[id]/send`) use the same PDF; the email is a short covering note
(`invoiceEmail` in `lib/email-templates.ts`).

### Invoice numbering — `nextInvoiceNumber()`

- Format: **`SBI-{year}-{sequence}`** (e.g. `SBI-2026-1000`).
- Sequence starts at **1000** (the reducer seeds `max` at `999`, so the first is `1000`).
- The max existing sequence is parsed **numerically** (not lexically) so numbers
  don't sort wrong across digit widths (e.g. `…-9999` vs `…-10000`).

### Concurrency safety — `createInvoice()`

The `number` field is `@unique`. If two runs race and collide on a number,
Prisma throws a `P2002` unique-constraint error. `createInvoice()` catches this
and **retries up to 5 times**, re-allocating a fresh number each attempt.

---

## 4. Invoice status lifecycle

Statuses come from the `InvoiceStatus` enum (`prisma/schema.prisma`):

```
draft ──► issued ──► pushed ──► paid
                │
                └──► voided
```

| Status   | Meaning                                                                 |
|----------|-------------------------------------------------------------------------|
| `draft`  | Model default; not used by the generator (which creates `issued`).      |
| `issued` | Generated and awaiting push to Orderwise. ("Awaiting push" on the UI.)  |
| `pushed` | Sent to Orderwise. Sets `pushedAt`.                                      |
| `paid`   | Payment recorded. Sets `paidAt`.                                        |
| `voided` | Cancelled invoice.                                                      |

### Push to Orderwise — `POST /api/invoices/push`
*(`app/api/invoices/push/route.ts`)*

Bulk operation: moves **every** `issued` invoice → `pushed`, stamping `pushedAt`.
(Currently a simulated send.) Triggered by the **Push queued** button, which is
disabled when nothing is awaiting push. Audited as `invoice.pushed`.

### Update a single invoice — `PATCH /api/invoices/[id]`
*(`app/api/invoices/[id]/route.ts`)*

Updates `status` and/or `notes` for one invoice. Automatically sets `pushedAt`
when moving to `pushed`, and `paidAt` when moving to `paid`. Status changes are
audited as `invoice.status.updated`.

---

## 5. Reading & exporting invoices

| Endpoint / UI                        | What it does                                                                 |
|--------------------------------------|------------------------------------------------------------------------------|
| `GET /api/invoices`                  | List invoices; optional `?status=` and `?clinicId=` filters. Newest first.   |
| `GET /api/invoices/[id]`             | Fetch one invoice (with clinic name/code). Used as the per-row JSON download. |
| `GET /api/invoices/export`           | Streams all invoices as a **CSV** download (`number,date,clinic,type,commission,vat,total,status`; `type` is VAT or Non-VAT). |
| `/(admin)/invoices` page             | The admin UI — stat cards, invoices table, Generate / Push / Export actions.  |

**All endpoints require an authenticated session** (`requireSession()`).

### The Invoices page — `app/(admin)/invoices/page.tsx`

- **Stat cards:** total invoice count, total billed (£), awaiting push count, paid count.
- **Generate control:** the period dropdown is populated by a `groupBy` over
  commissions that are `approved` and not-yet-invoiced — so you can only pick
  periods that actually have something to invoice. If none, the button reads
  "No commissions to invoice."
- **Table:** every invoice with number, date, clinic, commission, VAT, total,
  status pill, and a per-row JSON download link.

---

## 6. Data model — `Invoice` (Prisma / MongoDB)

```prisma
model Invoice {
  id          String        @id @default(auto()) @map("_id") @db.ObjectId
  number      String        @unique          // "SBI-2026-1000"
  clinicId    String?       @db.ObjectId
  clinic      Clinic?       @relation(...)    // onDelete: SetNull
  commission  Float                           // sum of line nets (= approved commission)
  vat         Float                           // sum of line VAT; 0 on a non-VAT invoice
  total       Float                           // commission + vat
  status      InvoiceStatus @default(draft)
  periodStart DateTime?                        // start of the UK billing month
  periodEnd   DateTime?                        // start of the next UK month
  vatInvoice  Boolean?                         // VAT or non-VAT template (frozen)
  lines       Json?                            // InvoiceLine[] (frozen)
  supplier    Json?                            // the clinic's details (frozen)
  payTo       Json?                            // the clinic's bank details (frozen)
  pushedAt    DateTime?                        // set when pushed to Orderwise
  paidAt      DateTime?                        // set when marked paid
  notes       String?
  createdAt   DateTime      @default(now())
  updatedAt   DateTime      @updatedAt
}
```

The linked `Commission` records carry `invoiceId` back-pointing to the invoice
they were rolled into.

---

## 7. End-to-end summary

1. **Orders** are ingested from Shopify.
2. Admin runs a **commission run** for a period → per-clinic `Commission` records (`payable`).
3. Finance **approves** commissions (`payable` → `approved`).
4. Admin clicks **Generate invoices** for a period → `POST /api/invoices`:
   - groups approved, un-invoiced commissions by clinic,
   - creates **one `issued` invoice per clinic** (`SBI-YYYY-####`),
   - links the commissions to the invoice so they can't be double-billed.
5. Admin clicks **Push queued** → all `issued` invoices become `pushed` (to Orderwise).
6. Invoice is later marked **`paid`** (or **`voided`**) via `PATCH`.
7. Invoices can be **listed, downloaded (JSON), or exported (CSV)** at any point.

Every state-changing step is recorded in the **audit log**
(`invoice.generated`, `invoice.pushed`, `invoice.status.updated`,
`commission.run.completed`, `commission.status.updated`).

---

### Key files

| Concern                     | File                                          |
|-----------------------------|-----------------------------------------------|
| Generate + list invoices    | `app/api/invoices/route.ts`                   |
| Push all issued invoices    | `app/api/invoices/push/route.ts`              |
| Get / update one invoice    | `app/api/invoices/[id]/route.ts`              |
| CSV export                  | `app/api/invoices/export/route.ts`            |
| Invoices admin UI           | `app/(admin)/invoices/page.tsx`               |
| Generate / Push buttons     | `app/(admin)/invoices/invoice-actions.tsx`    |
| Commission run + approval   | `app/api/commissions/route.ts`, `[id]/route.ts` |
| Rate resolution / calc      | `lib/commission.ts`                           |
| Template, lines, VAT, frozen details | `lib/invoice-document.ts`            |
| Invoice PDF                 | `lib/invoice-pdf.ts`                          |
| Invoice email               | `lib/mailer.ts`, `lib/email-templates.ts`     |
| Schema (Invoice/Commission) | `prisma/schema.prisma`                        |
