// Everything about one Transfer (money moved between our own accounts),
// for the timeline's detail view and the agent's get_transfer_detail:
//   - the transfer row
//   - what it paid: the awaiting row it settles (usually a card balance
//     from a statement) and the statement that balance came from
//   - other transfers settling the same awaiting (split payments)
//   - the statement line on each side: the debit on the paying
//     account's statement and the credit on the receiving account's

import { SHEETS } from "./schema.js";
import { withWorkbookRead, readRows } from "./workbook.js";

const iso = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ?? null);
const round = (n) => (n == null ? null : Math.round(Number(n) * 100) / 100);

function statementSummary(s) {
  if (!s) return null;
  return {
    id: s.id,
    source: s.source,
    period_start: iso(s.period_start),
    period_end: iso(s.period_end),
    statement_date: iso(s.statement_date),
    closing_balance: round(s.closing_balance),
    status: s.status,
    has_document: !!s.document_path,
  };
}

export async function getTransferDetail(id) {
  return withWorkbookRead(async (wb) => {
    const R = (name) => readRows(wb.getWorksheet(name));
    const t = R(SHEETS.TRANSFERS).find((r) => r.id === id);
    if (!t) return null;

    const statements = new Map(R(SHEETS.STATEMENTS).map((s) => [s.id, s]));
    const awaiting = t.awaiting_id ? R(SHEETS.AWAITING).find((a) => a.id === t.awaiting_id) : null;
    const siblings = t.awaiting_id
      ? R(SHEETS.TRANSFERS).filter((o) => o.awaiting_id === t.awaiting_id && o.id !== id)
      : [];

    const lines = R(SHEETS.STATEMENT_LINES)
      .filter((l) => l.matched_transfer_id === id)
      .map((l) => ({
        id: l.id,
        side: Number(l.amount) < 0 ? "from" : "to",
        line_date: iso(l.line_date),
        description: l.description ?? "",
        amount: round(l.amount),
        match_method: l.match_method ?? null,
        statement: statementSummary(statements.get(l.statement_id)),
      }));

    const paidTotal = round(
      [t, ...siblings].reduce((sum, x) => sum + (Number(x.amount) || 0), 0),
    );

    return {
      transfer: {
        id: t.id,
        date: iso(t.date),
        amount: round(t.amount),
        currency: t.currency ?? "USD",
        from_source: t.from_source ?? null,
        to_source: t.to_source ?? null,
        description: t.description ?? "",
        notes: t.notes ?? "",
        created_by: t.created_by ?? null,
        created_at: t.created_at ?? null,
      },
      settles: awaiting
        ? {
            id: awaiting.id,
            vendor: awaiting.vendor,
            kind: awaiting.payment_kind === "transfer" ? "card_balance" : "invoice",
            date: iso(awaiting.date),
            amount: round(awaiting.amount),
            status: awaiting.status,
            description: awaiting.description ?? "",
            reference_number: awaiting.reference_number ?? null,
            paid_total: paidTotal,
            difference: round(paidTotal - Number(awaiting.amount)),
            statement: statementSummary(statements.get(awaiting.statement_id)),
          }
        : null,
      other_transfers: siblings.map((o) => ({
        id: o.id,
        date: iso(o.date),
        amount: round(o.amount),
        from_source: o.from_source ?? null,
      })),
      statement_lines: lines,
      reconciled: {
        from_side: lines.some((l) => l.side === "from"),
        to_side: lines.some((l) => l.side === "to"),
      },
    };
  });
}
