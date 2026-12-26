// Is a GL/transfer account name the same account as a statement's source?
// 1. Exact (case-insensitive, trimmed), or 2. both carry a last-4 marker
// (••1234, *1234, -1234) with the same digits.

export function extractLast4(s) {
  if (!s) return null;
  const m = String(s).match(/(?:••?|\*\*|-)\s*(\d{4})\b/);
  return m ? m[1] : null;
}

export function sourceMatches(stmtSource, otherSource) {
  if (!stmtSource || !otherSource) return false;
  const a = stmtSource.toLowerCase().trim();
  const b = otherSource.toLowerCase().trim();
  if (a === b) return true;
  const la = extractLast4(stmtSource);
  const lb = extractLast4(otherSource);
  return !!(la && lb && la === lb);
}

/**
 * Is this a credit-card statement? Uses the statement's own source_kind,
 * falling back to the account's type on the Sources sheet (older
 * statements were saved without source_kind).
 */
export function isCardStatement(stmt, paymentSources = []) {
  if (!stmt) return false;
  if (stmt.source_kind) return stmt.source_kind === "credit_card";
  const src = paymentSources.find((p) => sourceMatches(stmt.source, p.name));
  return src?.type === "credit_card";
}
