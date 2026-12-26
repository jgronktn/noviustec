// Book merchant credits from a card statement so the ledger nets to it.
//
// Runs after auto-match. For each credit line on the statement that
// nothing matched (no ledger entry, no transfer):
//
//   - Card payments ("PAYMENT FROM CHK ...") are skipped: they are money
//     moved between our own accounts and are settled as Transfers.
//   - Duplicate uploads are skipped: the same line already matched on
//     another statement of this card.
//   - Otherwise it is a refund/credit from a merchant. We book it as an
//     EXPENSE row with a NEGATIVE amount (a contra-expense: it reduces
//     spend in the category it reverses — it is not income), linked via
//     refund_of_txn_id to the charge it reverses when we can find it:
//       1. a booked charge from the same merchant, same card, same
//          amount, within 90 days before → full refund of that charge
//       2. else an UNBOOKED charge line on this card's statements with
//          the same merchant and amount → the charge was reversed and
//          never booked; book both (net zero), matching both lines
//       3. else a partial refund: vendor/category from the merchant's
//          latest charge, no link
//
// Everything happens in one ChangeLog batch (actor "auto"), so the user
// or agent can review and undo it like any other correction.

import { randomUUID } from "node:crypto";

import { SHEETS } from "../ledger/schema.js";
import { runChangeBatch } from "../ledger/changelog.js";
import { refreshStatementStatus } from "../ledger/corrections.js";
import { sourceMatches } from "./sources.js";

const MATCH_WINDOW_DAYS = 90;
const LOOKBACK_DAYS = 365;
const FALLBACK_CATEGORY = "Other / Uncategorized";

const PAYMENT_RE = /\b(payment|pmt|autopay|thank you)\b/i;
const STOP_WORDS = new Set([
  "THE", "INC", "LLC", "LTD", "COM", "WWW", "NET", "INTERNET", "USA",
  "ONLINE", "STORE", "PURCHASE", "CREDIT", "REFUND", "RETURN",
]);

/** First meaningful word of a card statement description, e.g. "JLCPCB INTERNET" → "JLCPCB". */
export function merchantKey(description) {
  const words = String(description ?? "")
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));
  return words[0] ?? null;
}

function vendorHasKey(vendor, key) {
  if (!vendor || !key) return false;
  return String(vendor).toUpperCase().replace(/[^A-Z]/g, "").includes(key);
}

const dayMs = 24 * 60 * 60 * 1000;
const daysBetween = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / dayMs;
const within = (d, ref, days) => !!d && d <= ref && daysBetween(d, ref) <= days;
const sameAmount = (a, b) => Math.abs(Number(a) - Number(b)) < 0.005;
const normDesc = (s) => String(s ?? "").toUpperCase().replace(/\s+/g, " ").trim();
const newTxnId = () => "txn_" + randomUUID().slice(0, 8);

/**
 * @returns {Promise<{batch_id, booked: object[], skipped: object[]}>}
 */
export async function bookStatementCredits(statementId) {
  return runChangeBatch(
    { actor: "auto", reason: `Book unmatched credits from statement ${statementId}` },
    async (ctx) => {
      const stmt = ctx.get(SHEETS.STATEMENTS, statementId);
      if (!stmt) throw new Error(`Statement not found: ${statementId}`);
      const statements = ctx.rows(SHEETS.STATEMENTS);
      const cardStatementIds = new Set(
        statements.filter((s) => sourceMatches(stmt.source, s.source)).map((s) => s.id),
      );
      const allLines = ctx.rows(SHEETS.STATEMENT_LINES);
      const categories = new Set(ctx.rows(SHEETS.CATEGORIES).map((c) => c.name));
      const fallbackCategory = categories.has(FALLBACK_CATEGORY) ? FALLBACK_CATEGORY : null;

      const credits = allLines.filter(
        (l) =>
          l.statement_id === statementId &&
          Number(l.amount) > 0 &&
          !l.matched_txn_id &&
          !l.matched_transfer_id,
      );
      const booked = [];
      const skipped = [];
      const touchedStatements = new Set([statementId]);
      const now = new Date().toISOString();

      for (const line of credits) {
        const amt = Math.round(Number(line.amount) * 100) / 100;
        const date = line.line_date;
        const brief = { line_id: line.id, date, amount: amt, description: line.description };

        if (PAYMENT_RE.test(line.description ?? "")) {
          skipped.push({ ...brief, why: "card payment — settle it as a transfer from the paying account" });
          continue;
        }
        const dupe = allLines.find(
          (o) =>
            o.statement_id !== statementId &&
            cardStatementIds.has(o.statement_id) &&
            o.line_date === date &&
            sameAmount(o.amount, amt) &&
            normDesc(o.description) === normDesc(line.description) &&
            (o.matched_txn_id || o.matched_transfer_id),
        );
        if (dupe) {
          skipped.push({ ...brief, why: `already booked from statement ${dupe.statement_id} (duplicate upload?)` });
          continue;
        }

        const key = merchantKey(line.description);
        const gl = ctx.rows(SHEETS.GL); // re-read: earlier iterations add rows
        const refunded = new Set(gl.map((g) => g.refund_of_txn_id).filter(Boolean));
        const merchantCharges = gl
          .filter(
            (g) =>
              g.entry_type !== "income" &&
              Number(g.amount) > 0 &&
              vendorHasKey(g.vendor, key) &&
              within(g.date, date, LOOKBACK_DAYS),
          )
          .sort((a, b) => String(b.date).localeCompare(String(a.date)));

        // 1. Full refund of a booked charge on this card.
        let charge =
          merchantCharges.find(
            (g) =>
              sourceMatches(stmt.source, g.payment_source) &&
              sameAmount(g.amount, amt) &&
              within(g.date, date, MATCH_WINDOW_DAYS) &&
              !refunded.has(g.id),
          ) ?? null;
        let how = charge ? "full refund of a booked charge" : null;

        // 2. Reversal of a charge that was never booked: book the charge too.
        if (!charge && key) {
          const chargeLine = ctx
            .rows(SHEETS.STATEMENT_LINES)
            .filter(
              (o) =>
                cardStatementIds.has(o.statement_id) &&
                sameAmount(o.amount, -amt) &&
                !o.matched_txn_id &&
                !o.matched_transfer_id &&
                merchantKey(o.description) === key &&
                within(o.line_date, date, MATCH_WINDOW_DAYS),
            )
            .sort((a, b) => String(b.line_date).localeCompare(String(a.line_date)))[0];
          if (chargeLine) {
            const like = merchantCharges[0];
            charge = ctx.insert(SHEETS.GL, {
              id: newTxnId(),
              date: chargeLine.line_date,
              vendor: like?.vendor ?? titleCase(key),
              description: chargeLine.description,
              category: like?.category ?? fallbackCategory,
              payment_source: stmt.source,
              amount: amt,
              currency: stmt.currency ?? "USD",
              reference_kind: "statement",
              notes: `Booked automatically from the statement: this charge was refunded on ${date}.`,
              created_at: now,
              created_by: "auto-statement",
              entry_type: "expense",
            });
            ctx.update(SHEETS.STATEMENT_LINES, chargeLine.id, {
              matched_txn_id: charge.id,
              match_method: "auto",
            });
            touchedStatements.add(chargeLine.statement_id);
            how = "reversed charge, never booked — booked the charge and its refund (net $0)";
          }
        }

        const like = charge ?? merchantCharges[0] ?? null;
        if (!how) how = like ? "partial refund — original charge not identified" : "credit from an unknown merchant";
        const refund = ctx.insert(SHEETS.GL, {
          id: newTxnId(),
          date,
          vendor: like?.vendor ?? titleCase(key ?? line.description),
          description: `Refund: ${line.description}`,
          category: like?.category ?? fallbackCategory,
          payment_source: stmt.source,
          amount: -amt,
          currency: stmt.currency ?? "USD",
          reference_kind: "refund",
          notes: `Booked automatically from statement ${statementId} (${how}).`,
          created_at: now,
          created_by: "auto-statement",
          entry_type: "expense",
          refund_of_txn_id: charge?.id ?? null,
        });
        ctx.update(SHEETS.STATEMENT_LINES, line.id, { matched_txn_id: refund.id, match_method: "auto" });
        booked.push({
          ...brief,
          refund_txn_id: refund.id,
          vendor: refund.vendor,
          category: refund.category,
          refund_of_txn_id: refund.refund_of_txn_id,
          how,
        });
      }

      if (booked.length) for (const id of touchedStatements) refreshStatementStatus(ctx, id);
      return { booked, skipped };
    },
  );
}

function titleCase(s) {
  return String(s ?? "Unknown")
    .toLowerCase()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase());
}
