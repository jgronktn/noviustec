<script setup>
// Chart of accounts: add, edit, archive and delete categories.
// Every change is one logged ChangeLog batch, so each save offers Undo.
// Renames update every ledger entry that used the old name.
import { ref, computed, inject, onMounted } from "vue";
import {
  listCategoriesForManage,
  createCategory,
  updateCategory,
  deleteCategory,
  undoChange,
} from "../../api.js";

defineProps({
  data: { type: Object, default: () => ({}) },
});

const token = inject("apiToken");
const signalLedgerChange = inject("signalLedgerChange", () => {});

const TYPES = [
  { value: "expense", label: "Expense" },
  { value: "income", label: "Income" },
];

const loading = ref(true);
const categories = ref([]);
const orphans = ref([]);
const showArchived = ref(false);
const error = ref(null);
const busy = ref(false);
// Last successful change: { message, batch_id } — drives the Undo bar.
const lastChange = ref(null);

const newCat = ref(blankNew());
function blankNew() {
  return { name: "", type: "expense", account_code: "", description: "" };
}

// Row being edited: { id, name, type, account_code, description }
const editing = ref(null);
// Row pending delete confirmation: { id, reassign_to }
const deleting = ref(null);

async function load() {
  try {
    const res = await listCategoriesForManage(token.value);
    categories.value = res.categories ?? [];
    orphans.value = res.orphans ?? [];
  } catch (e) {
    error.value = `Couldn't load the chart of accounts: ${e.message}`;
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function sortKey(c) {
  return `${c.account_code ? "0" + c.account_code.padStart(10, "0") : "1"}|${c.name.toLowerCase()}`;
}

const groups = computed(() =>
  TYPES.map((t) => ({
    ...t,
    rows: categories.value
      .filter((c) => (c.type || "expense") === t.value)
      .filter((c) => showArchived.value || c.active)
      .sort((a, b) => sortKey(a).localeCompare(sortKey(b))),
  })),
);

const archivedCount = computed(() => categories.value.filter((c) => !c.active).length);

function reassignOptions(cat) {
  return categories.value
    .filter((c) => c.id !== cat.id && c.active)
    .sort((a, b) => a.name.localeCompare(b.name));
}

async function run(fn, successMessage) {
  if (busy.value) return false;
  busy.value = true;
  error.value = null;
  try {
    const res = await fn();
    lastChange.value = res?.batch_id
      ? { message: typeof successMessage === "function" ? successMessage(res) : successMessage, batch_id: res.batch_id }
      : null;
    await load();
    if (res?.batch_id) signalLedgerChange();
    return true;
  } catch (e) {
    error.value = e.message;
    return false;
  } finally {
    busy.value = false;
  }
}

async function addCategory(name = null) {
  const body = name
    ? { name, type: "expense" }
    : {
        name: newCat.value.name.trim(),
        type: newCat.value.type,
        account_code: newCat.value.account_code.trim(),
        description: newCat.value.description.trim(),
      };
  if (!body.name) {
    error.value = "Enter a name for the new category.";
    return;
  }
  const ok = await run(() => createCategory(token.value, body), `Added "${body.name}".`);
  if (ok && !name) newCat.value = blankNew();
}

function startEdit(cat) {
  deleting.value = null;
  editing.value = {
    id: cat.id,
    name: cat.name,
    type: cat.type || "expense",
    account_code: cat.account_code || "",
    description: cat.description || "",
    original: cat,
  };
}

const editRenames = computed(
  () => editing.value && editing.value.name.trim() !== editing.value.original.name,
);

async function saveEdit() {
  const e = editing.value;
  if (!e) return;
  const orig = e.original;
  const patch = {};
  if (e.name.trim() !== orig.name) patch.name = e.name.trim();
  if (e.type !== (orig.type || "expense")) patch.type = e.type;
  if (e.account_code.trim() !== (orig.account_code || "")) patch.account_code = e.account_code.trim();
  if (e.description.trim() !== (orig.description || "")) patch.description = e.description.trim();
  if (Object.keys(patch).length === 0) {
    editing.value = null;
    return;
  }
  const ok = await run(
    () => updateCategory(token.value, e.id, patch),
    (res) =>
      res.renamed_from
        ? `Renamed "${res.renamed_from}" → "${patch.name}"` +
          (res.gl_updated ? ` and updated ${res.gl_updated} ledger entr${res.gl_updated === 1 ? "y" : "ies"}.` : ".")
        : `Saved "${patch.name ?? orig.name}".`,
  );
  if (ok) editing.value = null;
}

async function setActive(cat, active) {
  await run(
    () => updateCategory(token.value, cat.id, { active }),
    active ? `Restored "${cat.name}".` : `Archived "${cat.name}" — hidden from pickers; existing entries keep it.`,
  );
}

function startDelete(cat) {
  editing.value = null;
  deleting.value = { id: cat.id, reassign_to: "" };
}

async function confirmDelete(cat) {
  const d = deleting.value;
  if (!d) return;
  if (cat.gl_count > 0 && !d.reassign_to) {
    error.value = `Pick a category to move ${cat.gl_count} entr${cat.gl_count === 1 ? "y" : "ies"} into.`;
    return;
  }
  const ok = await run(
    () => deleteCategory(token.value, cat.id, d.reassign_to || null),
    (res) =>
      `Deleted "${res.name}"` +
      (res.gl_moved ? ` and moved ${res.gl_moved} entr${res.gl_moved === 1 ? "y" : "ies"} to "${res.moved_to}".` : "."),
  );
  if (ok) deleting.value = null;
}

async function undoLast() {
  const lc = lastChange.value;
  if (!lc || busy.value) return;
  busy.value = true;
  error.value = null;
  try {
    await undoChange(token.value, lc.batch_id);
    lastChange.value = null;
    await load();
    signalLedgerChange();
  } catch (e) {
    error.value = `Undo failed: ${e.message}`;
  } finally {
    busy.value = false;
  }
}

function fmt(n) {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(n ?? 0);
}
</script>

<template>
  <div class="coa">
    <form class="coa-add" @submit.prevent="addCategory()">
      <input v-model="newCat.account_code" class="coa-code" placeholder="Code" maxlength="20" />
      <input v-model="newCat.name" class="coa-name" placeholder="New category name" maxlength="80" />
      <select v-model="newCat.type">
        <option v-for="t in TYPES" :key="t.value" :value="t.value">{{ t.label }}</option>
      </select>
      <input v-model="newCat.description" class="coa-desc" placeholder="Description (optional)" maxlength="500" />
      <button type="submit" class="primary" :disabled="busy || !newCat.name.trim()">+ Add</button>
    </form>

    <div v-if="lastChange" class="coa-done">
      <span>{{ lastChange.message }}</span>
      <button type="button" class="link" :disabled="busy" @click="undoLast">Undo</button>
      <button type="button" class="link muted" @click="lastChange = null">Dismiss</button>
    </div>
    <p v-if="error" class="coa-error">{{ error }}</p>

    <div v-if="orphans.length" class="coa-orphans">
      <strong>Not in the chart:</strong>
      ledger entries use
      <template v-for="(o, i) in orphans" :key="o.name">
        <span class="coa-orphan">
          "{{ o.name }}" ({{ o.gl_count }})
          <button type="button" class="link" :disabled="busy" @click="addCategory(o.name)">Add</button>
        </span><template v-if="i < orphans.length - 1">, </template>
      </template>
    </div>

    <div v-if="loading" class="coa-muted">Loading…</div>

    <template v-else>
      <section v-for="g in groups" :key="g.value" class="coa-group">
        <h4 class="coa-group-title">{{ g.label }} <span class="coa-muted">({{ g.rows.length }})</span></h4>
        <p v-if="g.rows.length === 0" class="coa-muted">No {{ g.label.toLowerCase() }} categories.</p>
        <table v-else>
          <thead>
            <tr>
              <th class="c-code">Code</th>
              <th>Name</th>
              <th>Description</th>
              <th class="num">Entries</th>
              <th class="num">Total</th>
              <th class="c-actions"></th>
            </tr>
          </thead>
          <tbody>
            <template v-for="c in g.rows" :key="c.id">
              <!-- Edit row -->
              <tr v-if="editing?.id === c.id" class="editing">
                <td><input v-model="editing.account_code" class="coa-code" maxlength="20" /></td>
                <td>
                  <input v-model="editing.name" maxlength="80" :disabled="c.protected" />
                  <select v-model="editing.type" class="coa-type-edit">
                    <option v-for="t in TYPES" :key="t.value" :value="t.value">{{ t.label }}</option>
                  </select>
                </td>
                <td><input v-model="editing.description" maxlength="500" /></td>
                <td colspan="3" class="c-actions">
                  <span v-if="editRenames && c.gl_count" class="coa-warn">
                    Renames {{ c.gl_count }} entr{{ c.gl_count === 1 ? "y" : "ies" }}
                  </span>
                  <button type="button" class="primary" :disabled="busy || !editing.name.trim()" @click="saveEdit">Save</button>
                  <button type="button" :disabled="busy" @click="editing = null">Cancel</button>
                </td>
              </tr>

              <!-- Normal row -->
              <tr v-else :class="{ archived: !c.active }">
                <td class="mono c-code">{{ c.account_code || "—" }}</td>
                <td>
                  {{ c.name }}
                  <span v-if="!c.active" class="pill">archived</span>
                  <span v-if="c.protected" class="pill" title="Used automatically when booking refunds; can't be renamed, archived or deleted">system</span>
                </td>
                <td class="coa-muted">{{ c.description }}</td>
                <td class="num mono">
                  {{ c.gl_count }}
                  <span v-if="c.pending_count" class="coa-muted" title="Suggested on inbox items awaiting review">+{{ c.pending_count }} inbox</span>
                </td>
                <td class="num mono">{{ c.gl_count ? fmt(c.gl_total) : "" }}</td>
                <td class="c-actions">
                  <button type="button" :disabled="busy" @click="startEdit(c)">Edit</button>
                  <template v-if="!c.protected">
                    <button v-if="c.active" type="button" :disabled="busy" title="Hide from pickers; existing entries keep this category" @click="setActive(c, false)">Archive</button>
                    <button v-else type="button" :disabled="busy" @click="setActive(c, true)">Restore</button>
                    <button type="button" class="danger" :disabled="busy" @click="startDelete(c)">Delete</button>
                  </template>
                </td>
              </tr>

              <!-- Delete confirmation -->
              <tr v-if="deleting?.id === c.id" class="confirm">
                <td colspan="6">
                  <template v-if="c.gl_count > 0">
                    Move {{ c.gl_count }} entr{{ c.gl_count === 1 ? "y" : "ies" }} to
                    <select v-model="deleting.reassign_to">
                      <option value="" disabled>Pick a category…</option>
                      <option v-for="o in reassignOptions(c)" :key="o.id" :value="o.id">{{ o.name }}</option>
                    </select>
                    and delete "{{ c.name }}"?
                  </template>
                  <template v-else>Delete "{{ c.name }}"? Nothing uses it.</template>
                  <button
                    type="button"
                    class="danger solid"
                    :disabled="busy || (c.gl_count > 0 && !deleting.reassign_to)"
                    @click="confirmDelete(c)"
                  >Delete</button>
                  <button type="button" :disabled="busy" @click="deleting = null">Cancel</button>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </section>

      <label v-if="archivedCount" class="coa-toggle">
        <input v-model="showArchived" type="checkbox" />
        Show archived ({{ archivedCount }})
      </label>
      <p class="coa-muted coa-foot">
        Every change is recorded in the change log and can be undone there.
        Renaming a category updates the ledger entries that use it.
      </p>
    </template>
  </div>
</template>

<style scoped>
.coa {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  font-size: 0.85rem;
}
.coa-add {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
  align-items: center;
}
.coa-add .coa-name {
  flex: 1 1 200px;
}
.coa-add .coa-desc {
  flex: 2 1 220px;
}
input,
select {
  font: inherit;
  padding: 0.3rem 0.45rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  min-width: 0;
}
input.coa-code {
  width: 5.5rem;
}
td input {
  width: 100%;
  box-sizing: border-box;
}
.coa-type-edit {
  margin-top: 0.25rem;
}
button {
  font: inherit;
  font-size: 0.78rem;
  padding: 0.25rem 0.6rem;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--surface);
  color: var(--text);
  cursor: pointer;
}
button:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
button:disabled {
  opacity: 0.5;
  cursor: default;
}
button.primary {
  background: var(--accent);
  border-color: var(--accent);
  color: #fff;
}
button.primary:hover:not(:disabled) {
  color: #fff;
  filter: brightness(1.08);
}
button.danger {
  color: var(--danger);
}
button.danger:hover:not(:disabled) {
  border-color: var(--danger);
  color: var(--danger);
}
button.danger.solid {
  background: var(--danger);
  border-color: var(--danger);
  color: #fff;
}
button.link {
  border: none;
  background: none;
  padding: 0 0.25rem;
  color: var(--accent);
  text-decoration: underline;
}
button.link.muted {
  color: var(--text-muted);
}
.coa-done {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  padding: 0.45rem 0.7rem;
  border: 1px solid #bbf7d0;
  background: #f0fdf4;
  border-radius: var(--radius);
}
.coa-done span {
  flex: 1;
}
.coa-error {
  margin: 0;
  padding: 0.45rem 0.7rem;
  border: 1px solid #fecaca;
  background: #fef2f2;
  border-radius: var(--radius);
  color: var(--danger);
}
.coa-orphans {
  padding: 0.45rem 0.7rem;
  border: 1px solid #fde68a;
  background: #fffbeb;
  border-radius: var(--radius);
}
.coa-group-title {
  margin: 0.25rem 0 0.35rem;
  font-size: 0.9rem;
}
.coa-muted {
  color: var(--text-muted);
}
table {
  width: 100%;
  border-collapse: collapse;
}
th {
  text-align: left;
  font-size: 0.72rem;
  text-transform: uppercase;
  letter-spacing: 0.03em;
  color: var(--text-muted);
  font-weight: 600;
  padding: 0.3rem 0.45rem;
  border-bottom: 1px solid var(--border);
}
td {
  padding: 0.35rem 0.45rem;
  border-bottom: 1px solid var(--border);
  vertical-align: middle;
}
.num {
  text-align: right;
  white-space: nowrap;
}
.mono {
  font-family: var(--font-mono);
}
.c-code {
  width: 6rem;
}
.c-actions {
  text-align: right;
  white-space: nowrap;
}
.c-actions button {
  margin-left: 0.25rem;
}
tr.archived td {
  color: var(--text-muted);
}
tr.editing td,
tr.confirm td {
  background: #f8fafc;
}
tr.confirm td select {
  margin: 0 0.35rem;
}
tr.confirm td button {
  margin-left: 0.35rem;
}
.pill {
  display: inline-block;
  margin-left: 0.35rem;
  padding: 0 0.4rem;
  font-size: 0.68rem;
  border-radius: 999px;
  background: #f1f5f9;
  color: var(--text-muted);
  border: 1px solid var(--border);
}
.coa-warn {
  font-size: 0.75rem;
  color: #b45309;
  margin-right: 0.35rem;
}
.coa-toggle {
  display: flex;
  align-items: center;
  gap: 0.35rem;
  color: var(--text-muted);
}
.coa-foot {
  margin: 0;
  font-size: 0.75rem;
}
</style>
