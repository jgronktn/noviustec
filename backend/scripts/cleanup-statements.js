// One-off cleanup after the 2026-12 statement fixes (see docs/decisions.md):
//
//   1. Remove duplicate statement uploads (same account last-4 + same
//      period). Keeps the copy with the most matched lines; moves anything
//      pointing at the duplicate (card-balance awaiting rows, GL rows booked
//      from its lines, line matches) onto the keeper; keeps ONE card-balance
//      row per statement (a paid one if any) and deletes the extra unpaid
//      ones; deletes the duplicate's lines and row. One ChangeLog batch, so
//      it can be undone. Statement PDFs are never deleted.
//   2. Re-check every statement's balance with the corrected credit-card
//      sign and clear the stale "Balance check off by …" note where the
//      statement now adds up.
//   3. Re-run reconciliation on every statement, oldest first (matches
//      transfers on both sides, deposits and refunds; books card refunds;
//      refreshes status).
//
// Usage:  LEDGER_PATH=/path/to/ledger.xlsx node scripts/cleanup-statements.js
// Stop the API service first in production: two processes must not write
// the workbook at the same time.

import { SHEETS } from "../src/ledger/schema.js";
import { runChangeBatch } from "../src/ledger/changelog.js";
import { autoMatchStatement } from "../src/reconciliation/index.js";
import { extractLast4, isCardStatement } from "../src/reconciliation/sources.js";

const TOLERANCE = 0.02;
const iso = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ?? null);
const matched = (l) => !!(l.matched_txn_id || l.matched_transfer_id);
const accountKey = (s) => extractLast4(s.source) ?? String(s.source).toLowerCase().trim();

// ── 1. duplicates ──────────────────────────────────────────────────────
const dup = await runChangeBatch(
  { actor: "user", reason: "Remove duplicate statement uploads" },
  async (ctx) => {
    const report = [];
    const statements = ctx.rows(SHEETS.STATEMENTS);
    const groups = new Map();
    for (const s of statements) {
      const key = `${accountKey(s)}|${iso(s.period_start)}|${iso(s.period_end)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(s);
    }

    for (const [key, group] of groups) {
      if (group.length < 2) continue;
      const linesOf = (id) => ctx.rows(SHEETS.STATEMENT_LINES).filter((l) => l.statement_id === id);
      const ranked = [...group].sort(
        (a, b) =>
          linesOf(b.id).filter(matched).length - linesOf(a.id).filter(matched).length ||
          String(a.created_at).localeCompare(String(b.created_at)),
      );
      const keeper = ranked[0];
      for (const d of ranked.slice(1)) {
        const notes = [];
        // Line matches that only the duplicate has → copy onto the keeper's twin.
        for (const l of linesOf(d.id).filter(matched)) {
          const twin = linesOf(keeper.id).find(
            (k) => !matched(k) && k.line_date === l.line_date && Math.abs(k.amount - l.amount) < 0.005,
          );
          if (!twin) throw new Error(`${d.id} line ${l.id} is matched and has no free twin on ${keeper.id}`);
          ctx.update(SHEETS.STATEMENT_LINES, twin.id, {
            matched_txn_id: l.matched_txn_id,
            matched_transfer_id: l.matched_transfer_id,
            match_method: l.match_method,
          });
          notes.push(`moved match of line ${l.line_date} ${l.amount} to keeper`);
        }
        // Rows that reference the duplicate statement id.
        for (const a of ctx.rows(SHEETS.AWAITING).filter((a) => a.statement_id === d.id || a.reference_number === d.id)) {
          ctx.update(SHEETS.AWAITING, a.id, {
            statement_id: a.statement_id === d.id ? keeper.id : a.statement_id,
            reference_number: a.reference_number === d.id ? keeper.id : a.reference_number,
          });
          notes.push(`card-balance row ${a.id} (${a.status}) now points at keeper`);
        }
        for (const g of ctx.rows(SHEETS.GL).filter((g) => g.reference_number === d.id)) {
          ctx.update(SHEETS.GL, g.id, { reference_number: keeper.id });
          notes.push(`GL ${g.id} reference now points at keeper`);
        }
        const dupLines = linesOf(d.id);
        for (const l of dupLines) ctx.remove(SHEETS.STATEMENT_LINES, l.id);
        ctx.remove(SHEETS.STATEMENTS, d.id);
        notes.push(`deleted duplicate ${d.id} and its ${dupLines.length} lines`);
        report.push({ key, kept: keeper.id, removed: d.id, notes });
      }

      // Exactly one card-balance row per statement: keep a paid one if any.
      const balances = ctx
        .rows(SHEETS.AWAITING)
        .filter((a) => a.payment_kind === "transfer" && a.statement_id === keeper.id);
      if (balances.length > 1) {
        const isPaid = (a) => !!(a.paid_transfer_id || a.paid_txn_id);
        const keep = balances.find(isPaid) ?? balances.find((a) => a.status === "awaiting") ?? balances[0];
        for (const a of balances) {
          if (a.id === keep.id) continue;
          if (isPaid(a)) throw new Error(`Two paid card-balance rows for ${keeper.id}: ${keep.id}, ${a.id}`);
          for (const doc of ctx.rows(SHEETS.DOCUMENTS).filter((x) => x.awaiting_id === a.id)) {
            ctx.update(SHEETS.DOCUMENTS, doc.id, { awaiting_id: null });
          }
          ctx.remove(SHEETS.AWAITING, a.id);
          report.at(-1).notes.push(`deleted extra card-balance row ${a.id} (${a.status} $${a.amount}); kept ${keep.id} (${keep.status})`);
        }
        if (/^Carries forward: /.test(keep.notes ?? "")) {
          const remaining = new Set(ctx.rows(SHEETS.AWAITING).map((a) => a.id));
          const ids = keep.notes.replace(/^Carries forward: /, "").split(/,\s*/).filter((id) => remaining.has(id));
          ctx.update(SHEETS.AWAITING, keep.id, { notes: ids.length ? `Carries forward: ${ids.join(", ")}` : "" });
        }
      }
    }
    return { report };
  },
);
console.log(`\n1. Duplicates (batch ${dup.batch_id ?? "none"})`);
for (const r of dup.report) {
  console.log(`   ${r.key}: kept ${r.kept}, removed ${r.removed}`);
  for (const n of r.notes) console.log(`     - ${n}`);
}

// ── 2. stale balance-check notes ──────────────────────────────────────
const notes = await runChangeBatch(
  { actor: "user", reason: "Re-check statement balances with the corrected card sign" },
  async (ctx) => {
    const fixed = [];
    const stillOff = [];
    const sources = ctx.rows(SHEETS.SOURCES);
    for (const s of ctx.rows(SHEETS.STATEMENTS)) {
      if (s.opening_balance == null || s.closing_balance == null) continue;
      const isCard = isCardStatement(s, sources);
      const sum = ctx
        .rows(SHEETS.STATEMENT_LINES)
        .filter((l) => l.statement_id === s.id)
        .reduce((a, l) => a + Number(l.amount), 0);
      const change = s.closing_balance - s.opening_balance;
      const expected = isCard ? -change : change;
      const diff = Math.abs(sum - expected);
      const stale = /^Balance check off by/.test(s.notes ?? "");
      if (diff <= TOLERANCE && stale) {
        ctx.update(SHEETS.STATEMENTS, s.id, {
          notes: "",
          source_kind: s.source_kind ?? (isCard ? "credit_card" : "bank_account"),
        });
        fixed.push(s.id);
      } else if (diff > TOLERANCE) {
        stillOff.push(`${s.id} (${iso(s.period_start)}→${iso(s.period_end)}) off by ${diff.toFixed(2)}`);
        if (!stale) ctx.update(SHEETS.STATEMENTS, s.id, { notes: `Balance check off by ${diff.toFixed(2)}` });
      }
    }
    return { fixed, stillOff };
  },
);
console.log(`\n2. Balance notes (batch ${notes.batch_id ?? "none"}): cleared ${notes.fixed.length}`);
for (const s of notes.stillOff) console.log(`   still off: ${s}`);

// ── 3. reconcile everything, oldest first ─────────────────────────────
const { listStatements } = await import("../src/ledger/index.js");
const all = (await listStatements({ status: "all" })).sort((a, b) =>
  String(iso(a.period_start)).localeCompare(String(iso(b.period_start))),
);
console.log(`\n3. Reconcile ${all.length} statements`);
for (const s of all) {
  const before = s.status;
  const r = await autoMatchStatement(s.id);
  const after = (await listStatements({ status: "all" })).find((x) => x.id === s.id)?.status;
  const refunds = r.credits?.booked?.length ?? 0;
  console.log(
    `   ${s.id} ${String(s.source).slice(-6)} ${iso(s.period_start)}→${iso(s.period_end)}  ` +
      `${before} → ${after}  (+${r.matched ?? 0} matched${refunds ? `, ${refunds} refunds booked` : ""})`,
  );
}
