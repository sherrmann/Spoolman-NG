<script setup>
import { ref, watch } from "vue";
import { recordUsage } from "./inventory.mjs";

const props = defineProps({
  spool: { type: Object, required: true },
  printer: { type: String, required: true },
  token: { type: String, required: true },
});
const started = ref("");
const amount = ref("");
const unit = ref("g");
const sending = ref(false);
const result = ref("");
watch([started, amount, unit], () => { result.value = ""; });

async function submit() {
  if (sending.value) return;
  sending.value = true;
  result.value = "";
  try {
    await recordUsage(props.spool, props.printer, started.value, Number(amount.value), props.token, unit.value);
    result.value = "Spoolman accepted the report. If this print was already submitted, the original amount is kept.";
  } catch (cause) {
    result.value = cause.message + ". To retry, use the same server, spool, print start time, amount and unit.";
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <form @submit.prevent="submit">
    <h3 class="mb-2">Record a completed print</h3>
    <v-text-field v-model="started" label="Print started (UTC)" type="datetime-local" step="1" required :disabled="sending" />
    <v-text-field v-model="amount" label="Measured filament used" type="number" min="0" step="any" required :disabled="sending" />
    <v-select v-model="unit" label="Usage unit" :items="['g', 'mm']" :disabled="sending" />
    <v-btn type="submit" :loading="sending">Record usage on #{{ spool.id }}</v-btn>
    <p v-if="result" role="status" class="mt-2">{{ result }}</p>
  </form>
</template>
