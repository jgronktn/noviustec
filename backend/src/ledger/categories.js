// Chart of accounts (the Categories sheet).
//
// GL rows (and PendingInbox suggestions) reference a category by NAME,
// so a rename cascades to every row using it. All edits go through
// runChangeBatch: one atomic, logged, undoable batch per user action.

import { SHEETS } from "./schema.js";
import { withWorkbookRead, withWorkbookWrite, readRows, newCategoryId } from "./workbook.js";
import { runChangeBatch } from "./changelog.js";

export const CATEGORY_TYPES = ["expense", "income"];

// Code paths book into this category by name (refund fallback in
// reconciliation/credits.js), so it can't be renamed, archived or deleted.
export const PROTECTED_CATEGORIES = new Set(["Other / Uncategorized"]);

const isActive = (r) => r.active === true || r.active === "TRUE" || r.active === 1;
const sameName = (a, b) =>
  String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();

export class CategoryError extends Error {
  constructor(message, { status = 400, details = null } = {}) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export async function getCategories({ activeOnly = true } = {}) {
  return withWorkbookRead(async (wb) => {
    const sheet = wb.getWorksheet(SHEETS.CATEGORIES);
    const rows = readRows(sheet);
    return activeOnly ? rows.filter(isActive) : rows;
  });
}

/**
 * Every category (active and archived) with how many GL rows and inbox
 * suggestions use it. Feeds the chart-of-accounts panel.
 */
export async function listCategoriesWithUsage() {
  return withWorkbookRead(async (wb) => {
    const cats = readRows(wb.getWorksheet(SHEETS.CATEGORIES));
    const gl = readRows(wb.getWorksheet(SHEETS.GL));
    const pending = readRows(wb.getWorksheet(SHEETS.PENDING));
    const glCount = new Map();
    const glTotal = new Map();
    for (const r of gl) {
      if (!r.category) continue;
      glCount.set(r.category, (glCount.get(r.category) ?? 0) + 1);
      glTotal.set(r.category, (glTotal.get(r.category) ?? 0) + (Number(r.amount) || 0));
    }
    const pendingCount = new Map();
    for (const r of pending) {
      if (r.status && r.status !== "pending") continue;
      if (!r.suggested_category) continue;
      pendingCount.set(r.suggested_category, (pendingCount.get(r.suggested_category) ?? 0) + 1);
    }
    const known = new Set(cats.map((c) => c.name));
    // GL rows whose category isn't in the sheet (typo / edited in Excel).
    const orphans = [...glCount.keys()]
      .filter((n) => !known.has(n))
      .map((n) => ({ name: n, gl_count: glCount.get(n) }));
    return {
      categories: cats.map((c) => ({
        id: c.id,
        name: c.name,
        type: c.type || "expense",
        description: c.description || "",
        account_code: c.account_code == null ? "" : String(c.account_code),
        active: isActive(c),
        protected: PROTECTED_CATEGORIES.has(c.name),
        gl_count: glCount.get(c.name) ?? 0,
        gl_total: Math.round((glTotal.get(c.name) ?? 0) * 100) / 100,
        pending_count: pendingCount.get(c.name) ?? 0,
      })),
      orphans,
    };
  });
}

/**
 * Append a category. Idempotent on `name` (case-insensitive) — if a row
 * with the same name exists the call is a no-op and returns
 * { added: false, name: <existing> }. Safe to call from a seeding script.
 * (Not logged; the UI uses createCategory.)
 */
export async function addCategory({ name, type = "expense", description = "", account_code = "", active = true }) {
  if (!name || !name.trim()) throw new Error("addCategory: name required");
  const trimmed = name.trim();
  return withWorkbookWrite(async (wb) => {
    const sheet = wb.getWorksheet(SHEETS.CATEGORIES);
    const existing = readRows(sheet).find((r) => sameName(r.name, trimmed));
    if (existing) return { added: false, name: existing.name };
    sheet.addRow({ name: trimmed, type, description, account_code, active, id: newCategoryId() });
    return { added: true, name: trimmed };
  });
}

function cleanFields(input) {
  const out = {};
  if (input.name !== undefined) {
    const name = String(input.name).trim().replace(/\s+/g, " ");
    if (!name) throw new CategoryError("Name is required");
    if (name.length > 80) throw new CategoryError("Name is too long (80 characters max)");
    out.name = name;
  }
  if (input.type !== undefined) {
    if (!CATEGORY_TYPES.includes(input.type)) {
      throw new CategoryError(`Type must be one of: ${CATEGORY_TYPES.join(", ")}`);
    }
    out.type = input.type;
  }
  if (input.description !== undefined) out.description = String(input.description ?? "").trim();
  if (input.account_code !== undefined) out.account_code = String(input.account_code ?? "").trim();
  if (input.active !== undefined) out.active = !!input.active;
  return out;
}

/** Add a category (logged + undoable). */
export async function createCategory(input, { actor = "user" } = {}) {
  const fields = cleanFields({ type: "expense", description: "", account_code: "", ...input, active: true });
  if (!fields.name) throw new CategoryError("Name is required");
  return runChangeBatch({ actor, reason: `Add category "${fields.name}"` }, async (ctx) => {
    const clash = ctx.rows(SHEETS.CATEGORIES).find((r) => sameName(r.name, fields.name));
    if (clash) {
      throw new CategoryError(`A category named "${clash.name}" already exists`, { status: 409 });
    }
    const id = newCategoryId();
    ctx.insert(SHEETS.CATEGORIES, { id, ...fields });
    return { id, name: fields.name };
  });
}

/**
 * Edit a category. A rename updates every GL row and pending inbox
 * suggestion that used the old name, in the same batch.
 */
export async function updateCategory(id, patch, { actor = "user" } = {}) {
  const fields = cleanFields(patch);
  return runChangeBatch({ actor, reason: "Edit category" }, async (ctx) => {
    const cat = ctx.get(SHEETS.CATEGORIES, id);
    if (!cat) throw new CategoryError("Category not found", { status: 404 });
    const oldName = cat.name;
    const renaming = fields.name !== undefined && fields.name !== oldName;

    if (PROTECTED_CATEGORIES.has(oldName) && (renaming || fields.active === false)) {
      throw new CategoryError(
        `"${oldName}" is used automatically by the books and can't be renamed or archived`,
        { status: 409 },
      );
    }
    if (renaming) {
      const clash = ctx
        .rows(SHEETS.CATEGORIES)
        .find((r) => r.id !== id && sameName(r.name, fields.name));
      if (clash) {
        throw new CategoryError(
          `A category named "${clash.name}" already exists — delete this one and move its entries there instead`,
          { status: 409 },
        );
      }
    }

    ctx.update(SHEETS.CATEGORIES, id, fields);

    let glUpdated = 0;
    let pendingUpdated = 0;
    if (renaming) {
      for (const r of ctx.rows(SHEETS.GL)) {
        if (r.category === oldName) {
          ctx.update(SHEETS.GL, r.id, { category: fields.name });
          glUpdated += 1;
        }
      }
      for (const r of ctx.rows(SHEETS.PENDING)) {
        if (r.suggested_category === oldName) {
          ctx.update(SHEETS.PENDING, r.id, { suggested_category: fields.name });
          pendingUpdated += 1;
        }
      }
    }
    return { id, renamed_from: renaming ? oldName : null, gl_updated: glUpdated, pending_updated: pendingUpdated };
  });
}

/**
 * Delete a category. If GL rows use it, `reassign_to` (another category's
 * id) is required and those rows move there first — same batch.
 */
export async function deleteCategory(id, { reassign_to = null, actor = "user" } = {}) {
  return runChangeBatch({ actor, reason: "Delete category" }, async (ctx) => {
    const cat = ctx.get(SHEETS.CATEGORIES, id);
    if (!cat) throw new CategoryError("Category not found", { status: 404 });
    if (PROTECTED_CATEGORIES.has(cat.name)) {
      throw new CategoryError(`"${cat.name}" is used automatically by the books and can't be deleted`, {
        status: 409,
      });
    }
    const glRows = ctx.rows(SHEETS.GL).filter((r) => r.category === cat.name);
    const pendingRows = ctx.rows(SHEETS.PENDING).filter((r) => r.suggested_category === cat.name);

    let target = null;
    if (reassign_to) {
      target = ctx.get(SHEETS.CATEGORIES, reassign_to);
      if (!target) throw new CategoryError("Category to move entries into was not found", { status: 404 });
      if (target.id === id) throw new CategoryError("Pick a different category to move entries into");
    }
    if (glRows.length > 0 && !target) {
      throw new CategoryError(
        `${glRows.length} ledger entr${glRows.length === 1 ? "y uses" : "ies use"} "${cat.name}". Pick a category to move them to, or archive it instead.`,
        { status: 409, details: { gl_count: glRows.length } },
      );
    }

    for (const r of glRows) ctx.update(SHEETS.GL, r.id, { category: target.name });
    for (const r of pendingRows) {
      ctx.update(SHEETS.PENDING, r.id, { suggested_category: target ? target.name : "" });
    }
    ctx.remove(SHEETS.CATEGORIES, id);
    return {
      id,
      name: cat.name,
      moved_to: target?.name ?? null,
      gl_moved: glRows.length,
      pending_updated: pendingRows.length,
    };
  });
}
