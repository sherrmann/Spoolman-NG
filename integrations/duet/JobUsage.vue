<script setup>
import { ref, watch } from "vue";
import { recordUsage } from "./inventory.mjs";

const props = defineProps({
  spool: { type: Object, required: true },
  printer: { type: String, required: true },
  token: { type: String, required: true },
});
const started = ref("");
const length = ref("");
const sending = ref(false);
const result = ref("");
watch([started, length], () => { result.value = ""; });

async function submit() {
  if (sending.value) return;
  sending.value = true;
  result.value = "";
  try {
    const replayed = await recordUsage(props.spool, props.printer, started.value, Number(length.value), props.token);
    result.value = replayed
      ? "Already recorded. The original amount is unchanged."
      : "Spoolman accepted the print. Only its first submission counts.";
  } catch (cause) {
    result.value = cause.message + ". To retry, use the same spool and print start time.";
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <form @submit.prevent="submit">
    <h3 class="mb-2">Record a completed print</h3>
    <v-text-field v-model="started" label="Print started (UTC)" type="datetime-local" step="1" required :disabled="sending" />
    <v-text-field v-model="length" label="Filament used from this spool (mm)" type="number" min="0" step="any" required :disabled="sending" />
    <v-btn type="submit" :loading="sending">Record usage on #{{ spool.id }}</v-btn>
    <p v-if="result" role="status" class="mt-2">{{ result }}</p>
  </form>
</template>
