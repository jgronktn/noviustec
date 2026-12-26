<script setup>
// Read-only detail for a transfer between our own accounts (e.g. paying
// the card from checking): what it paid, and where it shows up on each
// account's statement. Opened from a transfer card on the timeline.
import { ref, onMounted, onBeforeUnmount, inject } from "vue";
import { fetchTransferDetail, openStatementDocument } from "../api.js";

const props = defineProps({
  transferId: { type: String, required: true },
});
const emit = defineEmits(["cancel"]);
const token = inject("apiToken");

const detail = ref(null);
const loading = ref(true);
const error = ref(null);
const docError = ref(null);

function fmt(amount, currency = "USD") {
  if (amount == null) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency }).format(amount);
}

function period(s) {
  return s ? `${s.period_start ?? "?"} → ${s.period_end ?? "?"}` : "";
}

async function viewStatement(statementId) {
  docError.value = null;
  try {
    await openStatementDocument(token.value, statementId);
  } catch (e) {
    docError.value = e.message;
  }
}

function onKeyDown(e) {
  if (e.key === "Escape") emit("cancel");
}

onMounted(async () => {
  window.addEventListener("keydown", onKeyDown);
  try {
    detail.value = await fetchTransferDetail(token.value, props.transferId);
  } catch (e) {
    error.value = e.message;
  } finally {
    loading.value = false;
  }
});
onBeforeUnmount(() => window.removeEventListener("keydown", onKeyDown));
</script>

<template>
  <div class="ed-backdrop" @click.self="emit('cancel')">
    <div class="ed-card" role="dialog" aria-modal="true">
      <header class="ed-head">
        <div>
          <span class="ed-kicker">Transfer between your accounts</span>
          <h3 class="ed-title">
            {{ detail?.transfer.date ?? "…" }}
            <span v-if="detail" class="ed-amount-pill">
              {{ fmt(detail.transfer.amount, detail.transfer.currency) }}
            </span>
          </h3>
          <p class="ed-sub mono">{{ transferId }}</p>
        </div>
        <button class="ed-close" @click="emit('cancel')" aria-label="Close">×</button>
      </header>

      <div v-if="loading" class="td-muted">Loading…</div>
      <p v-else-if="error" class="td-error">{{ error }}</p>

      <template v-else-if="detail">
        <section class="td-section">
          <div class="td-flow">
            <div class="td-acct">
              <span class="td-label">From</span>
              {{ detail.transfer.from_source ?? "?" }}
            </div>
            <span class="td-arrow">→</span>
            <div class="td-acct">
              <span class="td-label">To</span>
              {{ detail.transfer.to_source ?? "?" }}
            </div>
          </div>
          <p v-if="detail.transfer.description" class="td-text">{{ detail.transfer.description }}</p>
          <p v-if="detail.transfer.notes" class="td-text td-muted">{{ detail.transfer.notes }}</p>
          <p class="td-muted td-small">
            Recorded by {{ detail.transfer.created_by ?? "?" }}
            <span v-if="detail.transfer.created_at">on {{ detail.transfer.created_at.slice(0, 10) }}</span>
          </p>
        </section>

        <section class="td-section">
          <h4>What it paid</h4>
          <p v-if="!detail.settles" class="td-muted">
            Not linked to a card balance or invoice.
          </p>
          <div v-else>
            <p class="td-text">
              <strong>{{ detail.settles.kind === "card_balance" ? "Card balance" : "Invoice" }}</strong>
              · {{ detail.settles.vendor }} · {{ fmt(detail.settles.amount) }}
              <span class="ed-status-pill" :class="detail.settles.status">{{ detail.settles.status }}</span>
            </p>
            <p v-if="detail.settles.description" class="td-muted td-small">{{ detail.settles.description }}</p>
            <p v-if="detail.settles.statement" class="td-small">
              From statement {{ period(detail.settles.statement) }}, closing balance
              {{ fmt(detail.settles.statement.closing_balance) }}
              <button
                v-if="detail.settles.statement.has_document"
                class="td-link"
                @click="viewStatement(detail.settles.statement.id)"
              >View statement</button>
            </p>
            <p v-if="detail.other_transfers.length" class="td-small">
              Paid together with:
              <span v-for="o in detail.other_transfers" :key="o.id" class="td-chip">
                {{ o.date }} · {{ fmt(o.amount) }}
              </span>
              — total {{ fmt(detail.settles.paid_total) }}
            </p>
            <p v-if="Math.abs(detail.settles.difference) >= 0.01" class="td-warn td-small">
              {{ detail.settles.difference > 0 ? "Overpaid" : "Short" }} by
              {{ fmt(Math.abs(detail.settles.difference)) }}.
            </p>
          </div>
        </section>

        <section class="td-section">
          <h4>On your statements</h4>
          <table class="td-lines">
            <tr v-for="side in ['from', 'to']" :key="side">
              <th>{{ side === "from" ? "Paid out of" : "Received by" }}</th>
              <template v-if="detail.statement_lines.find((l) => l.side === side)">
                <td v-for="l in [detail.statement_lines.find((x) => x.side === side)]" :key="l.id">
                  <div>{{ l.line_date }} · {{ l.description }}</div>
                  <div class="td-muted td-small">
                    {{ fmt(l.amount) }} · {{ l.statement?.source }} · {{ period(l.statement) }}
                    <button
                      v-if="l.statement?.has_document"
                      class="td-link"
                      @click="viewStatement(l.statement.id)"
                    >View statement</button>
                  </div>
                </td>
              </template>
              <td v-else class="td-muted">
                Not matched to a statement line yet — upload or reconcile that account's statement.
              </td>
            </tr>
          </table>
          <p v-if="docError" class="td-error td-small">{{ docError }}</p>
        </section>
      </template>
    </div>
  </div>
</template>

<style scoped>
.ed-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.35);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding: 3rem 1rem 2rem;
  z-index: 1000;
  overflow-y: auto;
}
.ed-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  width: min(640px, 100%);
  padding: 1rem 1.1rem 1.1rem;
  box-shadow: 0 10px 30px rgba(0, 0, 0, 0.15);
}
.ed-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  padding-bottom: 0.65rem;
  border-bottom: 1px solid var(--border);
}
.ed-kicker {
  font-size: 0.65rem;
  text-transform: uppercase;
  letter-spacing: 0.07em;
  font-weight: 700;
  color: var(--text-muted);
}
.ed-title {
  margin: 0.1rem 0 0;
  font-size: 1.05rem;
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 0.5rem;
}
.ed-amount-pill {
  font-family: var(--font-mono);
  font-size: 0.85rem;
  background: #eff6ff;
  color: #1d4ed8;
  border: 1px solid #bfdbfe;
  padding: 1px 8px;
  border-radius: 10px;
}
.ed-status-pill {
  display: inline-block;
  margin-left: 0.3rem;
  padding: 0 7px;
  border-radius: 10px;
  font-size: 0.65rem;
  font-weight: 700;
  text-transform: uppercase;
  font-family: var(--font-mono);
  background: #f0f0eb;
  color: var(--text-muted);
  border: 1px solid var(--border);
}
.ed-status-pill.paid {
  background: #f0fdf4;
  color: var(--ok);
  border-color: #bbf7d0;
}
.ed-status-pill.awaiting {
  background: #fffbeb;
  color: #b45309;
  border-color: #fde68a;
}
.ed-sub {
  margin: 0.25rem 0 0;
  font-size: 0.7rem;
  color: var(--text-muted);
}
.mono {
  font-family: var(--font-mono);
}
.ed-close {
  background: transparent;
  border: none;
  color: var(--text-muted);
  font-size: 1.5rem;
  line-height: 1;
  padding: 0 0.4rem;
  cursor: pointer;
}
.td-section {
  padding: 0.75rem 0;
  border-bottom: 1px solid var(--border);
  font-size: 13px;
}
.td-section:last-child {
  border-bottom: none;
  padding-bottom: 0;
}
.td-section h4 {
  margin: 0 0 0.4rem;
  font-size: 0.75rem;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
}
.td-flow {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}
.td-acct {
  flex: 1;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 0.4rem 0.6rem;
}
.td-label {
  display: block;
  font-size: 0.65rem;
  text-transform: uppercase;
  color: var(--text-muted);
}
.td-arrow {
  color: var(--text-muted);
  font-size: 1.1rem;
}
.td-text {
  margin: 0.4rem 0 0;
}
.td-muted {
  color: var(--text-muted);
}
.td-small {
  font-size: 12px;
  margin: 0.3rem 0 0;
}
.td-warn {
  color: #b45309;
}
.td-error {
  color: #b91c1c;
}
.td-chip {
  display: inline-block;
  margin: 0 0.25rem;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-family: var(--font-mono);
  font-size: 11px;
}
.td-link {
  background: none;
  border: none;
  padding: 0;
  margin-left: 0.4rem;
  color: #1d4ed8;
  cursor: pointer;
  font-size: 12px;
  text-decoration: underline;
}
.td-lines {
  width: 100%;
  border-collapse: collapse;
}
.td-lines th {
  text-align: left;
  vertical-align: top;
  font-weight: normal;
  color: var(--text-muted);
  white-space: nowrap;
  padding: 0.3rem 0.75rem 0.3rem 0;
  width: 1%;
}
.td-lines td {
  padding: 0.3rem 0;
}
</style>
