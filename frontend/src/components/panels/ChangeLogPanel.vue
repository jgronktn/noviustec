<script setup>
// Corrections the agent (or an undo) made to the books: one card per
// ChangeLog batch, before → after per field, with an Undo button.
import { ref, inject, onMounted } from "vue";
import { undoChange } from "../../api.js";

const props = defineProps({
  data: { type: Object, required: true },
});

const token = inject("apiToken");
const signalLedgerChange = inject("signalLedgerChange", () => {});

const batches = ref((props.data.batches ?? []).map((b) => ({ ...b })));
const busy = ref(null);
const errors = ref({});

// A fresh correction just changed the books: refresh other open views.
onMounted(() => {
  if (props.data.fresh) signalLedgerChange();
});

const ENTITY_LABELS = {
  GL: "Ledger entry",
  AwaitingPayment: "Invoice",
  Documents: "Document",
  PendingInbox: "Inbox item",
  StatementLines: "Statement line",
  Statements: "Statement",
  file: "File",
};

const SUMMARY_KEYS = ["vendor", "date", "amount", "total", "category", "filename", "description"];

function fmt(v) {
  if (v == null || v === "") return "—";
  return String(v);
}

function summary(row) {
  if (!row) return "";
  return SUMMARY_KEYS.filter((k) => row[k] != null && row[k] !== "")
    .map((k) => fmt(row[k]))
    .join(" · ");
}

function fields(change) {
  return Object.keys(change.after ?? {}).map((k) => ({
    key: k,
    before: fmt(change.before?.[k]),
    after: fmt(change.after?.[k]),
  }));
}

function when(at) {
  if (!at) return "";
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

async function undo(batch) {
  if (!confirm(`Undo "${batch.reason}"?`)) return;
  busy.value = batch.batch_id;
  errors.value = { ...errors.value, [batch.batch_id]: null };
  try {
    const res = await undoChange(token.value, batch.batch_id);
    Object.assign(batch, res.batch ?? { undone_at: new Date().toISOString() });
    signalLedgerChange();
  } catch (e) {
    errors.value = { ...errors.value, [batch.batch_id]: e.message };
  } finally {
    busy.value = null;
  }
}
</script>

<template>
  <div class="cl-root">
    <p v-if="batches.length === 0" class="cl-empty">No corrections yet.</p>

    <article
      v-for="b in batches"
      :key="b.batch_id"
      class="cl-batch"
      :class="{ undone: b.undone_at }"
    >
      <header class="cl-head">
        <div>
          <strong class="cl-reason">{{ b.reason }}</strong>
          <div class="cl-meta">
            {{ b.actor === "agent" ? "Agent" : "You" }} · {{ when(b.at) }}
            <span v-if="b.undone_at" class="cl-badge">Undone</span>
          </div>
        </div>
        <button
          v-if="!b.undone_at && !b.reason?.startsWith('Undo ')"
          class="cl-undo"
          :disabled="busy === b.batch_id"
          @click="undo(b)"
        >
          {{ busy === b.batch_id ? "Undoing…" : "Undo" }}
        </button>
      </header>

      <p v-if="errors[b.batch_id]" class="cl-error">{{ errors[b.batch_id] }}</p>

      <ul class="cl-changes">
        <li v-for="(c, i) in b.changes" :key="i">
          <span class="cl-entity">{{ ENTITY_LABELS[c.entity] ?? c.entity }}</span>
          <template v-if="c.op === 'update'">
            <span class="cl-id">{{ c.entity_id }}</span>
            <table class="cl-diff">
              <tr v-for="f in fields(c)" :key="f.key">
                <th>{{ f.key }}</th>
                <td class="before">{{ f.before }}</td>
                <td class="arrow">→</td>
                <td class="after">{{ f.after }}</td>
              </tr>
            </table>
          </template>
          <template v-else-if="c.op === 'delete'">
            <span class="cl-op del">deleted</span> {{ summary(c.before) }}
          </template>
          <template v-else-if="c.op === 'insert'">
            <span class="cl-op add">added</span> {{ summary(c.after) }}
          </template>
          <template v-else-if="c.op === 'move_file'">
            <span class="cl-op">moved</span>
            <span class="mono">{{ c.before?.path }}</span> →
            <span class="mono">{{ c.after?.path }}</span>
          </template>
        </li>
      </ul>
    </article>
  </div>
</template>

<style scoped>
.cl-root {
  display: flex;
  flex-direction: column;
  gap: 0.75rem;
  font-size: 13px;
}
.cl-empty {
  color: var(--text-muted);
  margin: 0;
}
.cl-batch {
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.6rem 0.75rem;
}
.cl-batch.undone {
  opacity: 0.6;
}
.cl-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 1rem;
}
.cl-meta {
  color: var(--text-muted);
  font-size: 12px;
  margin-top: 2px;
}
.cl-badge {
  margin-left: 0.4rem;
  padding: 0 0.35rem;
  border-radius: 4px;
  background: #f3f4f6;
  color: var(--text-muted);
}
.cl-undo {
  flex-shrink: 0;
}
.cl-error {
  color: #b91c1c;
  font-size: 12px;
  margin: 0.4rem 0 0;
}
.cl-changes {
  list-style: none;
  margin: 0.5rem 0 0;
  padding: 0;
}
.cl-changes li {
  padding: 0.3rem 0;
  border-top: 1px dashed var(--border);
}
.cl-entity {
  font-weight: 600;
  margin-right: 0.35rem;
}
.cl-id,
.mono {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--text-muted);
  word-break: break-all;
}
.cl-op {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  margin-right: 0.3rem;
  color: var(--text-muted);
}
.cl-op.del {
  color: #b91c1c;
}
.cl-op.add {
  color: #15803d;
}
.cl-diff {
  margin-top: 0.25rem;
  border-collapse: collapse;
}
.cl-diff th {
  text-align: left;
  font-weight: normal;
  color: var(--text-muted);
  padding: 1px 0.75rem 1px 0;
}
.cl-diff td {
  padding: 1px 0.3rem;
}
.cl-diff .before {
  color: #b91c1c;
  text-decoration: line-through;
}
.cl-diff .after {
  color: #15803d;
}
.cl-diff .arrow {
  color: var(--text-muted);
}
</style>
