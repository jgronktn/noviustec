<script setup>
// View / Download buttons for every archived document linked to a
// timeline item (GL transaction, invoice/awaiting row, or statement).
// Drop into any dialog: <DocumentLinks kind="transaction" :id="txnId" />
import { ref, inject, watch } from "vue";
import { listLinkedDocuments, openApiDocument, downloadFile } from "../api.js";

const props = defineProps({
  kind: { type: String, required: true }, // transaction | awaiting | statement
  id: { type: String, required: true },
});

const token = inject("apiToken");
const docs = ref(null); // null = loading
const error = ref(null);
const busy = ref(null); // `${action}:${doc.id}`

async function load() {
  docs.value = null;
  error.value = null;
  try {
    const res = await listLinkedDocuments(token.value, props.kind, props.id);
    docs.value = res.documents ?? [];
  } catch (e) {
    docs.value = [];
    error.value = `Couldn't load documents: ${e.message}`;
  }
}

async function run(action, doc) {
  if (busy.value) return;
  error.value = null;
  busy.value = `${action}:${doc.id}`;
  try {
    if (action === "view") await openApiDocument(token.value, doc.api_path);
    else await downloadFile(token.value, doc.api_path, doc.filename);
  } catch (e) {
    error.value = `${action === "view" ? "Open" : "Download"} failed: ${e.message}`;
  } finally {
    busy.value = null;
  }
}

watch(() => [props.kind, props.id], load, { immediate: true });
</script>

<template>
  <section class="dl-root">
    <span class="dl-label">Documents</span>
    <span v-if="docs === null" class="dl-muted">Loading…</span>
    <span v-else-if="docs.length === 0 && !error" class="dl-muted">No document on file</span>
    <ul v-else class="dl-list">
      <li v-for="d in docs" :key="d.api_path" class="dl-item">
        <span class="dl-name" :title="d.filename">
          <strong>{{ d.label }}</strong>
          <span class="dl-file">{{ d.filename }}</span>
          <span v-if="d.missing" class="dl-missing">file missing</span>
        </span>
        <span class="dl-actions">
          <button
            type="button"
            :disabled="d.missing || !!busy"
            @click="run('view', d)"
          >{{ busy === `view:${d.id}` ? "Opening…" : "View" }}</button>
          <button
            type="button"
            :disabled="d.missing || !!busy"
            @click="run('download', d)"
          >{{ busy === `download:${d.id}` ? "…" : "Download" }}</button>
        </span>
      </li>
    </ul>
    <p v-if="error" class="dl-error">{{ error }}</p>
  </section>
</template>

<style scoped>
.dl-root {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0.35rem 0.75rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg);
  font-size: 0.82rem;
}
.dl-label {
  font-weight: 600;
  color: var(--text-muted);
  text-transform: uppercase;
  font-size: 0.7rem;
  letter-spacing: 0.04em;
}
.dl-muted {
  color: var(--text-muted);
}
.dl-list {
  list-style: none;
  margin: 0;
  padding: 0;
  flex: 1 1 100%;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}
.dl-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
}
.dl-name {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  min-width: 0;
  overflow: hidden;
}
.dl-file {
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: 0.75rem;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dl-missing {
  color: #b91c1c;
  font-size: 0.75rem;
}
.dl-actions {
  display: flex;
  gap: 0.35rem;
  flex-shrink: 0;
}
.dl-actions button {
  padding: 0.2rem 0.6rem;
  font-size: 0.78rem;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--surface);
  color: var(--text);
  cursor: pointer;
}
.dl-actions button:hover:not(:disabled) {
  border-color: var(--accent);
  color: var(--accent);
}
.dl-actions button:disabled {
  opacity: 0.5;
  cursor: default;
}
.dl-error {
  flex: 1 1 100%;
  margin: 0;
  color: #b91c1c;
}
</style>
