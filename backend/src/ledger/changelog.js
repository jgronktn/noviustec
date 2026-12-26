// Change batches: atomic, logged, undoable corrections to the ledger.
//
// The agent may correct the books directly (decision 2026-12, see
// docs/decisions.md), and every such correction goes through here:
//
//   runChangeBatch({ actor, reason }, async (ctx) => { ctx.update(...) })
//
// - The whole batch runs inside ONE withWorkbookWrite, so either every
//   row change and its ChangeLog rows are saved, or none are.
// - Each row-level change appends a ChangeLog row holding the before and
//   after values, grouped by batch_id.
// - undoBatch(batchId) reverses a batch, refusing if any of its rows were
//   changed again since (it never silently overwrites newer edits). The
//   undo is itself a logged batch.
// - Archived files are only ever moved/renamed (never deleted or
//   overwritten). A failed batch moves them back.
//
// Note: the workbook queue is not re-entrant. Code inside a plan must use
// ctx only, never the withWorkbook* helpers (that would deadlock).

import { randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import * as path from "node:path";

import { SHEETS, COLUMNS } from "./schema.js";
import { withWorkbookWrite, withWorkbookRead, readRows } from "./workbook.js";
import { getCompaniesDir } from "../storage/documents.js";

const COMPANY_ID = process.env.NOVIUSTEC_COMPANY_ID || "default";

const shortId = (prefix) => prefix + randomUUID().replace(/-/g, "").slice(0, 10);

function isDateColumn(sheetName, key) {
  const col = COLUMNS[sheetName]?.find((c) => c.key === key);
  return col?.style?.numFmt === "yyyy-mm-dd";
}

// Comparable/serializable form of a cell value.
function norm(sheetName, key, v) {
  if (v == null) return null;
  if (v === "") return isDateColumn(sheetName, key) ? null : "";
  if (v instanceof Date) {
    return isDateColumn(sheetName, key) ? v.toISOString().slice(0, 10) : v.toISOString();
  }
  if (isDateColumn(sheetName, key) && typeof v === "string") return v.slice(0, 10);
  return v;
}

// Value to write into a cell (date columns get Date objects).
function toCell(sheetName, key, v) {
  if (v == null) return null;
  if (isDateColumn(sheetName, key) && typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) {
    return new Date(v.slice(0, 10) + "T00:00:00Z");
  }
  return v;
}

function rowToObject(sheet, row) {
  const obj = {};
  for (const { key } of sheet.columns) {
    if (!key) continue;
    let v = row.getCell(key).value;
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("richText" in v) v = v.richText.map((r) => r.text).join("");
      else if ("text" in v) v = v.text;
      else if ("result" in v) v = v.result;
    }
    obj[key] = norm(sheet.name, key, v);
  }
  return obj;
}

function companyRoot() {
  return path.join(getCompaniesDir(), COMPANY_ID);
}

/** Absolute path for a company-relative document path, confined to documents/. */
export function documentAbsPath(relPath) {
  const root = companyRoot();
  const abs = path.resolve(root, relPath);
  if (!abs.startsWith(path.join(root, "documents") + path.sep)) {
    throw new Error(`Path outside the documents archive: ${relPath}`);
  }
  return abs;
}

function makeContext(wb, { batchId, actor, reason, fileMoves }) {
  const log = wb.getWorksheet(SHEETS.CHANGELOG);
  const changes = [];

  function sheetOf(name) {
    const sheet = wb.getWorksheet(name);
    if (!sheet) throw new Error(`Unknown sheet: ${name}`);
    return sheet;
  }

  function findRow(name, id) {
    const sheet = sheetOf(name);
    let hit = null;
    sheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber === 1 || hit) return;
      if (row.getCell("id").value === id) hit = { row, rowNumber };
    });
    return hit;
  }

  function record(entity, entityId, op, before, after) {
    const entry = { entity, entity_id: entityId, op, before, after };
    changes.push(entry);
    log.addRow({
      id: shortId("chl_"),
      batch_id: batchId,
      at: new Date().toISOString(),
      actor,
      reason,
      entity,
      entity_id: entityId,
      op,
      before_json: before == null ? null : JSON.stringify(before),
      after_json: after == null ? null : JSON.stringify(after),
      undone_at: null,
      undone_by_batch: null,
    });
  }

  return {
    batchId,
    changes,

    /** All rows of a sheet as plain objects (dates as YYYY-MM-DD). */
    rows(name) {
      const sheet = sheetOf(name);
      return readRows(sheet).map((r) => {
        const o = {};
        for (const [k, v] of Object.entries(r)) o[k] = norm(name, k, v);
        return o;
      });
    },

    /** One row as a plain object, or null. */
    get(name, id) {
      const hit = findRow(name, id);
      return hit ? rowToObject(sheetOf(name), hit.row) : null;
    },

    /** Set fields on a row. Only fields that actually change are logged. */
    update(name, id, patch) {
      const hit = findRow(name, id);
      if (!hit) throw new Error(`${name} row not found: ${id}`);
      const sheet = sheetOf(name);
      const current = rowToObject(sheet, hit.row);
      const before = {};
      const after = {};
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        if (!(key in current)) throw new Error(`${name} has no column "${key}"`);
        const next = norm(name, key, value);
        if (JSON.stringify(current[key]) === JSON.stringify(next)) continue;
        before[key] = current[key];
        after[key] = next;
        hit.row.getCell(key).value = toCell(name, key, next);
      }
      if (Object.keys(after).length === 0) return null;
      hit.row.commit();
      record(name, id, "update", before, after);
      return { before, after };
    },

    /** Remove a row; the full row is logged so undo can restore it. */
    remove(name, id) {
      const hit = findRow(name, id);
      if (!hit) throw new Error(`${name} row not found: ${id}`);
      const before = rowToObject(sheetOf(name), hit.row);
      sheetOf(name).spliceRows(hit.rowNumber, 1);
      record(name, id, "delete", before, null);
      return before;
    },

    /** Append a row (must carry an id). */
    insert(name, obj) {
      if (!obj?.id) throw new Error("insert requires an id");
      if (findRow(name, obj.id)) throw new Error(`${name} row already exists: ${obj.id}`);
      const sheet = sheetOf(name);
      const cells = {};
      const after = {};
      for (const { key } of sheet.columns) {
        if (!key) continue;
        after[key] = norm(name, key, obj[key]);
        cells[key] = toCell(name, key, after[key]);
      }
      sheet.addRow(cells);
      record(name, obj.id, "insert", null, after);
      return after;
    },

    /**
     * Move/rename an archived document. Both paths are company-relative
     * (documents/...). Refuses to overwrite an existing file.
     */
    async moveFile(fromRel, toRel) {
      if (fromRel === toRel) return;
      const from = documentAbsPath(fromRel);
      const to = documentAbsPath(toRel);
      if (!existsSync(from)) throw new Error(`Archived file missing on disk: ${fromRel}`);
      if (existsSync(to)) throw new Error(`A file already exists at ${toRel}`);
      await fs.mkdir(path.dirname(to), { recursive: true });
      await fs.rename(from, to);
      fileMoves.push({ from, to });
      record("file", toRel, "move_file", { path: fromRel }, { path: toRel });
    },

    /** Free company-relative path: appends -2, -3… before the extension. */
    freePath(rel) {
      if (!existsSync(documentAbsPath(rel))) return rel;
      const ext = path.posix.extname(rel);
      const stem = rel.slice(0, rel.length - ext.length);
      for (let i = 2; i < 100; i++) {
        const cand = `${stem}-${i}${ext}`;
        if (!existsSync(documentAbsPath(cand))) return cand;
      }
      throw new Error(`No free filename near ${rel}`);
    },

    // Used by undoBatch only: stamp log rows without creating new entries.
    _markUndone(batchToUndo) {
      const now = new Date().toISOString();
      log.eachRow({ includeEmpty: false }, (row, n) => {
        if (n === 1) return;
        if (row.getCell("batch_id").value === batchToUndo) {
          row.getCell("undone_at").value = now;
          row.getCell("undone_by_batch").value = batchId;
          row.commit();
        }
      });
    },
  };
}

/**
 * Run a correction as one atomic, logged batch.
 *
 * @param {{actor: "agent"|"user", reason: string}} meta
 * @param {(ctx) => Promise<object>} plan  returns extra result fields
 * @returns {Promise<{batch_id: string|null, changes: object[], ...}>}
 *          batch_id is null when the plan changed nothing.
 */
export async function runChangeBatch({ actor, reason }, plan) {
  // auto = system automation (e.g. booking statement refunds on import).
  if (!["agent", "user", "auto"].includes(actor)) throw new Error(`Bad actor: ${actor}`);
  if (!reason || !String(reason).trim()) throw new Error("A reason is required for every correction");
  const batchId = shortId("chg_");
  const fileMoves = [];
  try {
    return await withWorkbookWrite(async (wb) => {
      const ctx = makeContext(wb, { batchId, actor, reason: String(reason).trim(), fileMoves });
      const extra = (await plan(ctx)) ?? {};
      return {
        batch_id: ctx.changes.length > 0 ? batchId : null,
        changes: ctx.changes,
        ...extra,
      };
    });
  } catch (err) {
    // Workbook was not saved; put any moved files back.
    for (const m of fileMoves.reverse()) {
      await fs.rename(m.to, m.from).catch(() => {});
    }
    throw err;
  }
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Undo a batch. Refuses (changing nothing) if any affected row was
 * changed after the batch, or the batch was already undone.
 */
export async function undoBatch(batchId, { actor }) {
  return runChangeBatch({ actor, reason: `Undo ${batchId}` }, async (ctx) => {
    const entries = ctx.rows(SHEETS.CHANGELOG).filter((r) => r.batch_id === batchId);
    if (entries.length === 0) throw new Error(`No change batch ${batchId}`);
    if (entries.some((e) => e.undone_at)) throw new Error(`Batch ${batchId} was already undone`);

    for (const e of [...entries].reverse()) {
      const before = e.before_json ? JSON.parse(e.before_json) : null;
      const after = e.after_json ? JSON.parse(e.after_json) : null;
      const conflict = (detail) => {
        throw new Error(
          `Can't undo ${batchId}: ${e.entity} ${e.entity_id} ${detail}. Nothing was changed.`,
        );
      };
      if (e.op === "update") {
        const cur = ctx.get(e.entity, e.entity_id);
        if (!cur) conflict("no longer exists");
        for (const k of Object.keys(after)) {
          if (!same(cur[k], after[k])) conflict(`was edited again since (${k})`);
        }
        ctx.update(e.entity, e.entity_id, before);
      } else if (e.op === "delete") {
        if (ctx.get(e.entity, e.entity_id)) conflict("exists again");
        ctx.insert(e.entity, before);
      } else if (e.op === "insert") {
        const cur = ctx.get(e.entity, e.entity_id);
        if (!cur) conflict("was already removed");
        for (const k of Object.keys(after)) {
          if (!same(cur[k], after[k])) conflict(`was edited again since (${k})`);
        }
        ctx.remove(e.entity, e.entity_id);
      } else if (e.op === "move_file") {
        await ctx.moveFile(after.path, before.path);
      } else {
        throw new Error(`Unknown op in change log: ${e.op}`);
      }
    }
    ctx._markUndone(batchId);
    return { undid: batchId };
  });
}

/** Recent batches, newest first, each with its row-level changes. */
export async function listChangeBatches({ limit = 20, batchId } = {}) {
  return withWorkbookRead(async (wb) => {
    const rows = readRows(wb.getWorksheet(SHEETS.CHANGELOG));
    const byBatch = new Map();
    for (const r of rows) {
      if (batchId && r.batch_id !== batchId) continue;
      if (!byBatch.has(r.batch_id)) {
        byBatch.set(r.batch_id, {
          batch_id: r.batch_id,
          at: r.at,
          actor: r.actor,
          reason: r.reason,
          undone_at: r.undone_at ?? null,
          undone_by_batch: r.undone_by_batch ?? null,
          changes: [],
        });
      }
      byBatch.get(r.batch_id).changes.push({
        entity: r.entity,
        entity_id: r.entity_id,
        op: r.op,
        before: r.before_json ? JSON.parse(r.before_json) : null,
        after: r.after_json ? JSON.parse(r.after_json) : null,
      });
    }
    return [...byBatch.values()]
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, limit);
  });
}
