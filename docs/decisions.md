# Decisions log

Append-only log of major decisions and the reasoning behind them.
Format: date, decision, rationale, what would cause us to reconsider.

---

## 2026-05 — Postmark for inbound mail, not SendGrid

Spent half a day debugging SendGrid Inbound Parse rejecting mail with
`550 Mailbox not found` despite correct DNS, verified domain authentication,
and complete Inbound Parse host configuration. Switched to Postmark, worked
first try.

Postmark is $15/month vs SendGrid's free tier, but the time savings
massively outweigh the cost difference. Postmark's inbound activity dashboard
is far superior, payload is cleaner JSON, and webhook delivery diagnostics
actually work.

Would reconsider only if: Postmark pricing changes dramatically, or we hit
their scale limits (10k+ inbound/mo — unlikely soon).

## 2026-05 — Excel as v1 ledger format

Considered Postgres from day one. Decided against because:
- Bookkeeping schemas are easy to get wrong without real usage feedback
- Customers can hand us their QuickBooks Excel exports as design partners
- Migration to Postgres is well-understood when needed (after PMF, not before)
- Excel files are inspectable by hand, which makes debugging dramatically easier

Would reconsider when: multi-user write contention becomes a real problem,
or when transaction volume exceeds ~10-20k per customer (a few years of books
for typical SMB).

## 2026-05 — Cash basis only in v1

Most SMB customers actually operate on cash basis day-to-day, even when their
accountant converts to accrual for taxes. Cash basis is dramatically simpler
to model. Doesn't preclude accrual later.

Would reconsider when: first paying customer specifically needs accrual books
for investor reporting.

## 2026-05 — Single Anthropic account, not BYOK

Researched Anthropic policy: third-party "Login with Claude" is explicitly
prohibited. BYOK (each customer brings their own API key) is allowed but
has terrible UX — customers would have to set up billing at console.anthropic.com.

Decided we eat the Claude costs and bill customers a flat subscription.
Margin will be ~80% with proper cost controls (caching, model routing, quotas).

Would reconsider when: a large customer specifically wants their own account
relationship with Anthropic for compliance reasons.

## 2026-05 — Native tools vs MCP for backend tool calls

The MCP filesystem server is great for desktop client scenarios. For our
single-Node-process backend, MCP adds subprocess overhead, complicates
per-user sandboxing, and doesn't unlock anything we need.

Native Anthropic tool definitions in the Fastify handler are simpler,
faster, and easier to audit.

Would reconsider when: we need to share tool implementations across
multiple clients or agents (likely never, given our architecture).

## 2026-05 — Build bookkeeping from scratch, then graduate customers to QuickBooks

Considered building on top of QuickBooks/Xero from day one. Decided against
for v1 because:
- Their data models constrain product UX
- Customers comparing to "AI for QuickBooks" want something more native
- Migration to QB/Xero on graduation becomes a feature ("no lock-in")

This is a reversible decision. If we discover customers strongly want
QuickBooks integration from day one, we add it as a second mode rather
than rebuilding.

## 2026-05 — Vue 3 + Vite for the frontend (replacing the prior React+Vite plan)

CLAUDE.md previously said the frontend would become React+Vite once complexity
warranted. Switching to Vue 3 + Vite instead. Driven by founder familiarity
and the SFC ergonomics fitting the canvas-driven UI plan (one component per
panel, clear template/script/style separation makes it easy for Claude to
generate and edit panels via canvas tools).

Frontend is still plain HTML/JS today and will stay that way until the
receipt parser and ledger backend exist — adding Vue earlier just creates
build complexity with nothing to render.

Would reconsider when: the team grows past the founder and the new hires
have strong React experience, OR if a canvas-tool implementation turns out
to be materially harder in Vue's reactivity model than React's.
## 2026-11 — Invoices are always parsed; payment status is a separate field

The parser used to drop unpaid-looking invoices as `not_a_receipt`, which
silently lost real expenses, e.g. JLCPCB invoices for orders charged at
checkout, which carry no "Paid" stamp. Now every vendor invoice is extracted,
and the parser reports `payment_status` (`paid` / `unpaid` / `unknown`),
judged only from evidence printed on the document, never from what kind of
vendor it is.

Review suggestion: `unpaid` → AwaitingPayment; `paid` → GL; `unknown` → GL
with a "verify it was charged" warning. `unknown` is overwhelmingly
pay-at-checkout orders, and statement reconciliation catches a booked charge
that never appears. We rejected letting the model assume payment from the
vendor type: it would eventually book a Net-30 bill as cash spent and break
cash basis.

Would reconsider when: a per-vendor "pays at checkout" flag (learned from
approvals) can turn `unknown` into `paid` for repeat vendors.

## 2026-11 — Attachment-less email receipts are archived as sanitized HTML

Vendors that send the receipt only in the email body used to end up with no
document on the GL row. On approval we now archive the email (headers +
body) as `.html` in the vendor's documents folder. It is sanitized
(sanitize-html) and carries a no-script CSP `<meta>`, because the app opens
documents as `blob:` URLs, which run with the app's origin. Raw vendor HTML
would otherwise be able to run script in the user's session. We kept HTML
rather than rendering to PDF to avoid a headless-browser dependency.

## 2026-12 — The agent may correct the books directly, with a change log and undo

Reverses part of "propose-then-approve for writes", at the founder's
request. Fixing errors (a duplicate, a wrong category, a misfiled receipt)
through an approval card for each fix was too slow to be useful. The agent
can now edit, delete and merge GL entries, fix awaiting invoices and inbox
items, re-file or re-link archived documents, and attach an inbox item's
document to an existing entry. These changes take effect immediately.

Booking *new* money (approving a receipt, `propose_transaction`) still
needs the user's click. Only corrections to existing records are direct.

Safeguards that make this acceptable:
- Every correction is one atomic workbook write that also appends to an
  append-only `ChangeLog` sheet (before/after per row, batch id, actor,
  reason). There are no partial corrections.
- Any batch can be undone (Undo button on the change panel, or the
  agent's `undo_change`). Undo refuses, changing nothing, if an affected
  row was edited after the batch, so it never clobbers newer edits.
- Links are kept consistent rather than broken: an edit that no longer
  agrees with its matched statement line unmatches it, deleting a payment
  reopens the invoice it settled, and merging carries documents, statement
  match and settlement to the surviving entry. All of this is reported back.
- Archived files are moved/renamed, never deleted or overwritten.
- The prompt requires the agent to act only when the user asks for (or
  agrees to) a fix, to look up ids rather than guess, and to confirm before
  changing more than 5 rows. That's prompt-level, not enforced in code.

Would reconsider when: there are multiple users (corrections then need
per-user permissions), or if the change log shows the agent making fixes
nobody asked for.

## 2026-12 — Refunds are negative expenses; card-statement credits are booked automatically

**Representation.** A merchant refund or credit is a GL row with
`entry_type: expense` and a **negative** amount, in the same category as the
charge it reverses, linked by `refund_of_txn_id`. It is a contra-expense, not
income. Booking it as income would inflate both revenue and spend. With the
negative amount, P&L, monthly spend, vendor totals and the timeline net out
with no special cases, and it's how QuickBooks/Xero import card credits.
The existing "Refund / Reimbursement" income category stays for money from
customers/partners, not vendor refunds.

**Automatic booking.** When a card statement is uploaded (only if its lines
add up to the balances) or reconciled, each credit line nothing matched is
handled:
- Card payments ("PAYMENT FROM CHK …") are skipped. They are transfers.
- Lines already matched on another upload of the same statement are skipped.
- A refund of a booked charge (same merchant, card and amount, within 90 days
  before) is booked as a negative expense linked to that charge.
- A refund of a charge that was never booked (the charge line is on the
  statement but not in the GL) gets both rows booked, so the pair nets to
  $0 and both statement lines match.
- Otherwise it's a partial refund, booked with the merchant's latest
  vendor/category and no link.

All of it runs as one `ChangeLog` batch (actor `auto`), so it can be undone.
This is an exception to "new money needs an Approve click": the bank
statement is the authoritative record of the credit, and the goal is a
ledger that nets to the statement without hand-entering every refund.

**Bugs fixed along the way:**
- The statement balance check had the sign backwards for credit cards, so
  every card statement was flagged "needs attention". A card balance goes
  *up* with charges.
- `source_kind` was never saved on Statements.
- A transfer could match only one statement line in total, so card-payment
  credits never matched once the checking side had. Each side now matches
  once.
- Reconciliation status now requires credits to be resolved too.
- Monthly spend and the P&L counted deposits as spending.

Would reconsider when: refunds arrive for charges older than 90 days often
enough to need a manual-link UI, or partial refunds need a split link to
the specific charge.

## 2026-12-27 — Chart of accounts editable in the app

The Categories sheet used to be "edit the Excel file directly". It is now
managed from a Chart of accounts panel (top-bar button, or ask the agent).

- Categories gained an `ID` column (appended last; backfilled on load) so
  edits can go through `runChangeBatch` like other corrections: each add /
  edit / archive / delete is one ChangeLog batch, undoable.
- GL rows reference categories by name, so a rename updates every GL row
  and PendingInbox suggestion using the old name in the same batch.
- Deleting a category that ledger entries use requires picking another
  category to move them to. Archiving hides it from pickers but leaves
  existing entries alone.
- "Other / Uncategorized" is protected (the refund auto-booking falls back
  to it by name).
- Types are `expense` and `income`. The agent can open the panel but does
  not edit categories itself.
