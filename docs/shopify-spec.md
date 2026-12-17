# Shopify spec: what Clinic Direct reads from the store

For whoever maintains the Shopify store and its registration and update forms.
Clinic Direct has no clinic portal: **Shopify is the only place clinics register
or change their details.** The app reads the customer note through the
`customers/create` and `customers/update` webhooks.

## Which customers are stored

Only customers whose note has a `Clinic code:` line (or who are already stored as
a clinic). Everyone else, including patients, is ignored: nothing is stored and
no email is sent.

## Note lines

One `Key: value` per line. Keys are not case-sensitive. Shopify must write the
**whole current set** of lines on every save, because a missing line means "no
change" (for bank details) or "missing" (for VAT).

| Line | Example | Notes |
|---|---|---|
| `Clinic code:` | `Clinic code: HAL1` | Required. Orders are linked to the clinic by this code. |
| `Legal business name:` | `Legal business name: Halcyon Clinics Ltd` | Also `Business name:`, `Registered business name:`. |
| `Clinic address:` | `Clinic address: 12 Harley St, London W1G 9PQ` | Printed on invoices one line per comma-separated part. |
| `Company registration number:` | `Company registration number: 01234567` | Optional. Printed on VAT invoices when present. Also `Company number:`. |
| `VAT registered:` | `VAT registered: Yes` | `Yes` or `No`. Required on every save. |
| `VAT number:` | `VAT number: GB123456789` | Required when VAT registered is `Yes`. Leave out when `No`. |
| `Scheme Rules accepted:` | `Scheme Rules accepted: 1.1` | The version name the clinic accepted. The app records whatever version Shopify sends; nothing is published in the app. The one-line form `yes (checkbox ticked), version 1.1, 2026-12-08T09:04:15 UTC, IP 1.2.3.4` also works: the app reads the version after `version` and the time (no zone or `UTC` means UTC). A value starting with `no` counts as not accepted. The IP address isn't stored, and it's hidden in the webhook log. |
| `Scheme Rules accepted at:` | `Scheme Rules accepted at: 2026-12-08T14:30:00Z` | ISO 8601 with a time zone. Write it only when the clinic ticks the box, and keep it unchanged afterwards. |
| `Scheme Rules accepted by:` | `Scheme Rules accepted by: Jane Smith` | Optional. Hidden in the app's webhook log. |
| `Account holder name:` | `Account holder name: Halcyon Clinics Ltd` | Bank details, used for self-billed invoices. |
| `Account number:` | `Account number: 12345678` | 6–10 digits. |
| `Sort code:` | `Sort code: 12-34-56` | 6 digits, with or without dashes. |
| `Bank name:` | `Bank name: Example Bank` | Optional. Printed on invoices when present. |
| `IBAN:` | `IBAN: GB29 NWBK 6016 1331 9268 19` | Optional. Spaces are removed; a value that isn't IBAN-shaped is ignored. |
| `BIC/SWIFT:` | `BIC/SWIFT: NWBKGB2L` | Optional. Also `BIC:`, `SWIFT:`. 8 or 11 characters. |

Older notes with `Accepted terms of service: true` and no Scheme Rules lines
count as acceptance of version `1`, at the registration date
(decision D10).

## VAT validation (decision D7: strict)

`GB` followed by exactly 9 digits, no spaces: `GB123456789`. The store's form
should check this before saving and show these messages:

| Problem | Message |
|---|---|
| Missing | A VAT number is required when the clinic is VAT registered. |
| Spaces | The VAT number must not contain spaces, e.g. GB123456789. |
| Wrong prefix | The VAT number must start with "GB", e.g. GB123456789. |
| Other characters | After "GB" the VAT number may only contain digits, e.g. GB123456789. |
| Wrong length | The VAT number must be "GB" followed by exactly 9 digits, e.g. GB123456789. |

If invalid data reaches the app anyway, it keeps the last valid VAT details and
flags the clinic (for example "VAT number in Shopify contains spaces") for the
team to follow up.

## Changing VAT details (decision D13)

A VAT change is applied only when the same save also records a **new** Scheme
Rules acceptance (a new acceptance time, or a different version). Otherwise the
app holds the change as pending and keeps using the old details. So the update
form should ask the clinic to accept the Scheme Rules again whenever they change
VAT details, writing a new acceptance time.

## Scheme Rules acceptance

- Every acceptance is kept in the clinic's history, with the version and time
  Shopify sent.
- The latest acceptance (by time) is the clinic's current one, and restarts its
  reminder clocks: the 11-month VAT reminder and the weekly reminder from 12 months.
- An acceptance time in the future is ignored (the time the webhook arrives is used).
- The same acceptance sent twice is recorded once.

## Bank details

Used directly, with no confirmation step (decided 2026-12-07). Each field is
updated separately: a missing or invalid line never wipes a stored value. The
clinic is flagged when its details are incomplete (holder, account number and
sort code; bank name, IBAN and BIC are optional). Bank details never appear in
the app's logs except masked (for example `account ••••5678`). Each invoice keeps
a copy of the bank details it was raised with.

## Emails the clinic receives

Sent by the app's email worker, never by Shopify:

| When | Subject |
|---|---|
| A new clinic registers (once per clinic; the Scheme Rules PDF is attached) | Welcome to Clinic Direct – Clinic Registration Confirmed |
| Its commission rate is set or changed | Your Clinic Commission Rate Has Been Finalized |
| 11 months after VAT details were recorded or the current rules were accepted (VAT-registered clinics only) | Action Required – Please Confirm Your VAT Details |
| Weekly, from 12 months after the last acceptance of the current rules | Reminder – VAT Details and Scheme Rules Confirmation Required |

Reminder emails link to the store's account page, set in the app's
`CLINIC_UPDATE_URL` setting. Until that is set, the emails ask the clinic to
update its details in its account on the store.
