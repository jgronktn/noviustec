// Corrections: the agent's (and later the user's) way of fixing the books.
//
// Each exported function is ONE atomic, logged, undoable batch (see
// changelog.js). They keep cross-sheet links consistent instead of
// refusing or leaving dangling references:
//   - a GL edit that no longer agrees with its matched statement line
//     unmatches that line (and refreshes the statement's status)
//   - deleting a GL row reopens the invoice it settled and detaches its
//     documents (files stay in the archive)
//   - re-filing a document moves the file and rewrites every pointer to it
// Everything they did beyond the requested edit comes back in `effects`,
// so the agent can tell the user.
//
// meta = { actor: "agent" | "user", reason: "why this correction" }

import { randomUUID } from "node:crypto";
import * as path from "node:path";

import { SHEETS } from "./schema.js";
import { runChangeBatch } from "./changelog.js";
import { TXN_PATCHABLE_FIELDS } from "./transactions.js";
import { AWAITING_PATCHABLE_FIELDS } from "./awaiting.js";
import { archiveAttachments, buildFilename, slugify } from "../storage/documents.js";

const COMPANY_ID = process.env.NOVIUSTEC_COMPANY_ID || "default";
const LOG_DIR = path.resolve(process.env.LOG_DIR ?? "./inbound-log");

const PENDING_PATCHABLE_FIELDS = new Set([
  "vendor",
  "date",
  "total",
  "currency",
  "reference_number",
  "reference_kind",
  "suggested_category",
  "suggested_source",
]);

const DOCUMENT_PATCHABLE_FIELDS = new Set([
  "vendor",
  "date",
  "reference_kind",
  "reference_number",
  "txn_id",
  "awaiting_id",
]);

// ── validation ────────────────────────────────────────────────────────

function pickAllowed(patch, allowed, label) {
  const unknown = Object.keys(patch ?? {}).filter((k) => !allowed.has(k));
  if (unknown.length) {
    throw new Error(
      `Can't change ${unknown.join(", ")} on ${label}. Changeable: ${[...allowed].join(", ")}`,
    );
  }
  const out = {};
  for (const [k, v] of Object.entries(patch ?? {})) if (v !== undefined) out[k] = v;
  if (Object.keys(out).length === 0) throw new Error("No fields to change");
  return out;
}

function checkDate(v) {
  if (v == null) return;
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(Date.parse(v))) {
    throw new Error(`Date must be YYYY-MM-DD, got ${JSON.stringify(v)}`);
  }
}

function checkAmount(v, label = "amount", { allowNegative = false } = {}) {
  const n = Number(v);
  const ok = Number.isFinite(n) && (allowNegative ? n !== 0 : n > 0);
  if (!ok) {
    throw new Error(
      `${label} must be a ${allowNegative ? "non-zero" : "positive"} number, got ${JSON.stringify(v)}`,
    );
  }
  return Math.round(n * 100) / 100;
}

// Resolve a category / payment source against the user's lists
// (case-insensitive), returning the canonical spelling.
function canonical(ctx, sheet, value, label) {
  if (value == null || value === "") return null;
  const names = ctx.rows(sheet).map((r) => r.name).filter(Boolean);
  const hit = names.find((n) => n.toLowerCase() === String(value).trim().toLowerCase());
  if (!hit) {
    throw new Error(`Unknown ${label} "${value}". Existing: ${names.join("; ")}`);
  }
  return hit;
}

function normalizeTxnPatch(ctx, patch) {
  const p = pickAllowed(patch, TXN_PATCHABLE_FIELDS, "a ledger entry");
  checkDate(p.date);
  // Negative = a refund/credit (nets against its category).
  if ("amount" in p) p.amount = checkAmount(p.amount, "amount", { allowNegative: true });
  if ("category" in p) p.category = canonical(ctx, SHEETS.CATEGORIES, p.category, "category");
  if ("payment_source" in p) {
    p.payment_source = canonical(ctx, SHEETS.SOURCES, p.payment_source, "payment source");
  }
  if ("entry_type" in p && !["expense", "income"].includes(p.entry_type)) {
    throw new Error(`entry_type must be expense or income`);
  }
  if ("vendor" in p && !String(p.vendor ?? "").trim()) throw new Error("vendor can't be empty");
  return p;
}

// ── link maintenance ──────────────────────────────────────────────────

// The signed statement-line amount a GL row should match: a charge
// (expense, positive) shows as a negative line; a refund (expense,
// negative) or a deposit (income) shows as a positive line.
export function expectedLineAmount(txn) {
  const amt = Number(txn.amount) || 0;
  return txn.entry_type === "income" ? amt : -amt;
}

export function refreshStatementStatus(ctx, statementId) {
  const lines = ctx.rows(SHEETS.STATEMENT_LINES).filter((l) => l.statement_id === statementId);
  const resolved = lines.filter((l) => l.matched_txn_id || l.matched_transfer_id).length;
  let status = "imported";
  // No activity → nothing to reconcile.
  if (resolved === lines.length) status = "reconciled";
  else if (resolved > 0) status = "partially_reconciled";
  if (ctx.get(SHEETS.STATEMENTS, statementId)) ctx.update(SHEETS.STATEMENTS, statementId, { status });
}

function unmatchLine(ctx, line, effects, why) {
  ctx.update(SHEETS.STATEMENT_LINES, line.id, {
    matched_txn_id: null,
    match_method: null,
  });
  refreshStatementStatus(ctx, line.statement_id);
  effects.push(
    `Unmatched statement line ${line.id} (${line.line_date}, ${line.description}, ${line.amount}) — ${why}. Re-run reconciliation to re-match.`,
  );
}

// After a GL row changes, drop statement matches that no longer agree
// with its amount or payment source.
function recheckStatementMatches(ctx, txnId, effects) {
  const txn = ctx.get(SHEETS.GL, txnId);
  const lines = ctx.rows(SHEETS.STATEMENT_LINES).filter((l) => l.matched_txn_id === txnId);
  lines.forEach((line, i) => {
    if (i > 0) return unmatchLine(ctx, line, effects, "the entry is already matched to another line");
    const stmt = ctx.get(SHEETS.STATEMENTS, line.statement_id);
    const amountOk = Math.abs(Number(line.amount) - expectedLineAmount(txn)) < 0.005;
    const sourceOk = !txn.payment_source || !stmt?.source || stmt.source === txn.payment_source;
    if (!amountOk) unmatchLine(ctx, line, effects, `amount no longer matches $${txn.amount}`);
    else if (!sourceOk) unmatchLine(ctx, line, effects, `payment source is now ${txn.payment_source}`);
  });
}

// Point a GL/Awaiting row's primary document_path at a sensible doc after
// its documents changed: keep it if still linked, else another linked
// doc, else empty.
function repointPrimary(ctx, sheet, rowId, linkKey) {
  const row = ctx.get(sheet, rowId);
  if (!row) return;
  const docs = ctx.rows(SHEETS.DOCUMENTS).filter((d) => d[linkKey] === rowId);
  if (row.document_path && docs.some((d) => d.document_path === row.document_path)) return;
  ctx.update(sheet, rowId, { document_path: docs[0]?.document_path ?? null });
}

// ── GL ────────────────────────────────────────────────────────────────

export async function correctTransaction({ id, patch }, meta) {
  return runChangeBatch(meta, async (ctx) => {
    const txn = ctx.get(SHEETS.GL, id);
    if (!txn) throw new Error(`Ledger entry not found: ${id}`);
    const p = normalizeTxnPatch(ctx, patch);
    const effects = [];
    ctx.update(SHEETS.GL, id, p);
    if ("amount" in p || "payment_source" in p) recheckStatementMatches(ctx, id, effects);
    if ("amount" in p) {
      const aw = ctx.rows(SHEETS.AWAITING).find((a) => a.paid_txn_id === id);
      if (aw && Math.abs(Number(aw.amount) - p.amount) >= 0.005) {
        effects.push(
          `Note: this entry settles invoice ${aw.id} (${aw.vendor}, $${aw.amount}), which no longer matches the new amount.`,
        );
      }
    }
    if ("vendor" in p) {
      const docs = ctx.rows(SHEETS.DOCUMENTS).filter((d) => d.txn_id === id);
      if (docs.length) {
        effects.push(
          `Note: ${docs.length} linked document(s) are still filed under "${txn.vendor}" (${docs.map((d) => d.id).join(", ")}); use correct_document to re-file them.`,
        );
      }
    }
    return { effects };
  });
}

function detachTransaction(ctx, id, effects) {
  for (const line of ctx.rows(SHEETS.STATEMENT_LINES).filter((l) => l.matched_txn_id === id)) {
    unmatchLine(ctx, line, effects, "its ledger entry was deleted");
  }
  for (const aw of ctx.rows(SHEETS.AWAITING).filter((a) => a.paid_txn_id === id)) {
    ctx.update(SHEETS.AWAITING, aw.id, { status: "awaiting", paid_at: null, paid_txn_id: null });
    effects.push(`Invoice ${aw.id} (${aw.vendor}, $${aw.amount}) is outstanding again — it was settled by the deleted entry.`);
  }
  for (const doc of ctx.rows(SHEETS.DOCUMENTS).filter((d) => d.txn_id === id)) {
    ctx.update(SHEETS.DOCUMENTS, doc.id, { txn_id: null });
    effects.push(`Document ${doc.id} (${doc.filename}) detached; the file stays in the archive.`);
  }
  for (const refund of ctx.rows(SHEETS.GL).filter((r) => r.refund_of_txn_id === id)) {
    ctx.update(SHEETS.GL, refund.id, { refund_of_txn_id: null });
    effects.push(`Refund ${refund.id} ($${refund.amount}) no longer points at a charge.`);
  }
}

export async function deleteTransaction({ id }, meta) {
  return runChangeBatch(meta, async (ctx) => {
    const txn = ctx.get(SHEETS.GL, id);
    if (!txn) throw new Error(`Ledger entry not found: ${id}`);
    const effects = [];
    detachTransaction(ctx, id, effects);
    ctx.remove(SHEETS.GL, id);
    return { deleted: { id, vendor: txn.vendor, date: txn.date, amount: txn.amount }, effects };
  });
}

/**
 * Merge a duplicate into the entry to keep: documents, statement match
 * and invoice settlement move to `keep_id`, then `remove_id` is deleted.
 */
export async function mergeTransactions({ keep_id, remove_id, patch }, meta) {
  if (keep_id === remove_id) throw new Error("keep_id and remove_id are the same entry");
  return runChangeBatch(meta, async (ctx) => {
    const keep = ctx.get(SHEETS.GL, keep_id);
    const dup = ctx.get(SHEETS.GL, remove_id);
    if (!keep) throw new Error(`Ledger entry not found: ${keep_id}`);
    if (!dup) throw new Error(`Ledger entry not found: ${remove_id}`);
    const effects = [];

    for (const doc of ctx.rows(SHEETS.DOCUMENTS).filter((d) => d.txn_id === remove_id)) {
      ctx.update(SHEETS.DOCUMENTS, doc.id, { txn_id: keep_id });
      effects.push(`Moved document ${doc.id} (${doc.filename}) to the kept entry.`);
    }
    for (const line of ctx.rows(SHEETS.STATEMENT_LINES).filter((l) => l.matched_txn_id === remove_id)) {
      ctx.update(SHEETS.STATEMENT_LINES, line.id, { matched_txn_id: keep_id });
      effects.push(`Statement line ${line.id} now matches the kept entry.`);
    }
    for (const aw of ctx.rows(SHEETS.AWAITING).filter((a) => a.paid_txn_id === remove_id)) {
      ctx.update(SHEETS.AWAITING, aw.id, { paid_txn_id: keep_id });
      effects.push(`Invoice ${aw.id} is now settled by the kept entry.`);
    }
    for (const refund of ctx.rows(SHEETS.GL).filter((r) => r.refund_of_txn_id === remove_id)) {
      ctx.update(SHEETS.GL, refund.id, { refund_of_txn_id: keep_id });
      effects.push(`Refund ${refund.id} now points at the kept entry.`);
    }
    if (patch && Object.keys(patch).length) ctx.update(SHEETS.GL, keep_id, normalizeTxnPatch(ctx, patch));
    repointPrimary(ctx, SHEETS.GL, keep_id, "txn_id");
    ctx.remove(SHEETS.GL, remove_id);
    recheckStatementMatches(ctx, keep_id, effects);
    return {
      kept: keep_id,
      removed: { id: remove_id, vendor: dup.vendor, date: dup.date, amount: dup.amount },
      effects,
    };
  });
}

// ── Documents ─────────────────────────────────────────────────────────

/**
 * Correct a Documents row. Changing vendor/date/reference re-files the
 * archived file (moved + renamed, never overwritten) and rewrites every
 * pointer to it. Changing txn_id / awaiting_id relinks it.
 */
export async function correctDocument({ id, patch }, meta) {
  return runChangeBatch(meta, async (ctx) => {
    const doc = ctx.get(SHEETS.DOCUMENTS, id);
    if (!doc) throw new Error(`Document not found: ${id}`);
    const p = pickAllowed(patch, DOCUMENT_PATCHABLE_FIELDS, "a document");
    checkDate(p.date);
    if (p.txn_id && !ctx.get(SHEETS.GL, p.txn_id)) throw new Error(`Ledger entry not found: ${p.txn_id}`);
    if (p.awaiting_id && !ctx.get(SHEETS.AWAITING, p.awaiting_id)) {
      throw new Error(`Awaiting invoice not found: ${p.awaiting_id}`);
    }
    const effects = [];
    const oldTxn = doc.txn_id;
    const oldAwaiting = doc.awaiting_id;

    ctx.update(SHEETS.DOCUMENTS, id, p);
    const cur = ctx.get(SHEETS.DOCUMENTS, id);

    // Re-file when the naming inputs changed.
    if (["vendor", "date", "reference_kind", "reference_number"].some((k) => k in p) && cur.document_path) {
      const ext = path.posix.extname(cur.document_path).slice(1) || "pdf";
      const vendorSlug = slugify(cur.vendor) || "unknown-vendor";
      const filename = buildFilename({
        date: cur.date,
        reference:
          cur.reference_kind && cur.reference_number
            ? { kind: cur.reference_kind, value: cur.reference_number }
            : null,
        vendorSlug,
        pendingId: cur.pending_id,
        idx: 0,
        ext,
      });
      let target = path.posix.join("documents", vendorSlug, filename);
      if (target !== cur.document_path) {
        target = ctx.freePath(target);
        const oldPath = cur.document_path;
        await ctx.moveFile(oldPath, target);
        ctx.update(SHEETS.DOCUMENTS, id, {
          document_path: target,
          filename: path.posix.basename(target),
        });
        for (const sheet of [SHEETS.GL, SHEETS.AWAITING]) {
          for (const row of ctx.rows(sheet).filter((r) => r.document_path === oldPath)) {
            ctx.update(sheet, row.id, { document_path: target });
          }
        }
        effects.push(`Re-filed ${oldPath} → ${target}.`);
      }
    }

    if ("txn_id" in p && p.txn_id !== oldTxn) {
      if (oldTxn) repointPrimary(ctx, SHEETS.GL, oldTxn, "txn_id");
      if (p.txn_id) repointPrimary(ctx, SHEETS.GL, p.txn_id, "txn_id");
      effects.push(p.txn_id ? `Linked to ledger entry ${p.txn_id}.` : `Unlinked from ledger entry ${oldTxn}.`);
    }
    if ("awaiting_id" in p && p.awaiting_id !== oldAwaiting) {
      if (oldAwaiting) repointPrimary(ctx, SHEETS.AWAITING, oldAwaiting, "awaiting_id");
      if (p.awaiting_id) repointPrimary(ctx, SHEETS.AWAITING, p.awaiting_id, "awaiting_id");
      effects.push(p.awaiting_id ? `Linked to invoice ${p.awaiting_id}.` : `Unlinked from invoice ${oldAwaiting}.`);
    }
    return { effects };
  });
}

/**
 * Attach the document(s) from an inbox item (a received email/upload) to
 * an existing ledger entry, without booking a new entry. Typical use: the
 * receipt for an entry that was booked by hand or from a statement line.
 * The inbox item is marked approved. New files are kept on undo.
 */
export async function attachSourceToTransaction({ pending_id, txn_id }, meta) {
  return runChangeBatch(meta, async (ctx) => {
    const pending = ctx.get(SHEETS.PENDING, pending_id);
    const txn = ctx.get(SHEETS.GL, txn_id);
    if (!pending) throw new Error(`Inbox item not found: ${pending_id}`);
    if (!txn) throw new Error(`Ledger entry not found: ${txn_id}`);
    if (!pending.source_file) throw new Error(`Inbox item ${pending_id} has no saved email/upload`);

    const records = await archiveAttachments({
      companyId: COMPANY_ID,
      logDir: LOG_DIR,
      sourceFile: pending.source_file,
      vendor: txn.vendor,
      date: txn.date,
      reference: pending.reference_number
        ? { value: pending.reference_number, kind: pending.reference_kind || "other" }
        : null,
      pendingId: pending_id,
    });
    if (records.length === 0) throw new Error(`Inbox item ${pending_id} has no attachment or email body to archive`);

    const effects = [];
    for (const rec of records) {
      const docId = "doc_" + randomUUID().slice(0, 8);
      ctx.insert(SHEETS.DOCUMENTS, {
        id: docId,
        vendor: txn.vendor,
        date: txn.date,
        reference_kind: rec.reference_kind,
        reference_number: rec.reference_number,
        filename: rec.filename,
        original_filename: rec.original_filename,
        document_path: rec.document_path,
        txn_id,
        pending_id,
        created_at: new Date().toISOString(),
        awaiting_id: null,
      });
      effects.push(`Archived ${rec.document_path} as ${docId}.`);
    }
    repointPrimary(ctx, SHEETS.GL, txn_id, "txn_id");
    if (pending.status === "pending") {
      ctx.update(SHEETS.PENDING, pending_id, {
        status: "approved",
        resolved_at: new Date().toISOString(),
        resolution_notes: `Attached as document to ${txn_id} (no new ledger entry)`,
      });
    }
    return { effects };
  });
}

// ── AwaitingPayment ───────────────────────────────────────────────────

/** Fix fields on an invoice; status may move between awaiting and written_off. */
export async function correctAwaiting({ id, patch }, meta) {
  return runChangeBatch(meta, async (ctx) => {
    const aw = ctx.get(SHEETS.AWAITING, id);
    if (!aw) throw new Error(`Awaiting invoice not found: ${id}`);
    const p = pickAllowed(patch, new Set([...AWAITING_PATCHABLE_FIELDS, "status"]), "an awaiting invoice");
    checkDate(p.date);
    if ("amount" in p) p.amount = checkAmount(p.amount);
    if ("status" in p) {
      const ok =
        (aw.status === "awaiting" && p.status === "written_off") ||
        (aw.status === "written_off" && p.status === "awaiting") ||
        p.status === aw.status;
      if (!ok) {
        throw new Error(
          `Can't change status ${aw.status} → ${p.status}. Paid status follows its payment: delete or merge the paying ledger entry instead.`,
        );
      }
    }
    ctx.update(SHEETS.AWAITING, id, p);
    return { effects: [] };
  });
}

export async function deleteAwaiting({ id }, meta) {
  return runChangeBatch(meta, async (ctx) => {
    const aw = ctx.get(SHEETS.AWAITING, id);
    if (!aw) throw new Error(`Awaiting invoice not found: ${id}`);
    if (aw.paid_txn_id || aw.paid_transfer_id) {
      throw new Error(
        `Invoice ${id} is settled by ${aw.paid_txn_id ?? aw.paid_transfer_id}. Delete or merge that payment first, or keep the invoice.`,
      );
    }
    const transfer = ctx.rows(SHEETS.TRANSFERS).find((t) => t.awaiting_id === id);
    if (transfer) throw new Error(`Transfer ${transfer.id} points at invoice ${id}; it can't be deleted.`);
    const effects = [];
    for (const doc of ctx.rows(SHEETS.DOCUMENTS).filter((d) => d.awaiting_id === id)) {
      ctx.update(SHEETS.DOCUMENTS, doc.id, { awaiting_id: null });
      effects.push(`Document ${doc.id} (${doc.filename}) detached; the file stays in the archive.`);
    }
    ctx.remove(SHEETS.AWAITING, id);
    return { deleted: { id, vendor: aw.vendor, amount: aw.amount }, effects };
  });
}

// ── PendingInbox ──────────────────────────────────────────────────────

/** Fix an inbox item before review, or reject / restore it. */
export async function correctPending({ id, patch, status }, meta) {
  return runChangeBatch(meta, async (ctx) => {
    const row = ctx.get(SHEETS.PENDING, id);
    if (!row) throw new Error(`Inbox item not found: ${id}`);
    if (row.status === "approved") {
      throw new Error(`Inbox item ${id} is already booked; correct the ledger entry or invoice instead.`);
    }
    const update = {};
    if (patch && Object.keys(patch).length) {
      Object.assign(update, pickAllowed(patch, PENDING_PATCHABLE_FIELDS, "an inbox item"));
      checkDate(update.date);
      if ("total" in update) update.total = checkAmount(update.total, "total");
      if ("suggested_category" in update) {
        update.suggested_category = canonical(ctx, SHEETS.CATEGORIES, update.suggested_category, "category");
      }
      if ("suggested_source" in update) {
        update.suggested_source = canonical(ctx, SHEETS.SOURCES, update.suggested_source, "payment source");
      }
    }
    if (status) {
      if (!["pending", "rejected"].includes(status)) throw new Error(`status must be pending or rejected`);
      update.status = status;
      update.resolved_at = status === "rejected" ? new Date().toISOString() : null;
      update.resolution_notes = status === "rejected" ? meta.reason : null;
    }
    if (Object.keys(update).length === 0) throw new Error("No fields to change");
    ctx.update(SHEETS.PENDING, id, update);
    return { effects: [] };
  });
}
