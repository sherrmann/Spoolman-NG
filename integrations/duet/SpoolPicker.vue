<script setup>
import { computed, onUnmounted, ref, watch } from "vue";
import { useMachineStore, useSettingsStore } from "DuetWebControl";
import { listSpools } from "./inventory.mjs";
import JobUsage from "./JobUsage.vue";

const machine = useMachineStore();
const settings = useSettingsStore();
const host = computed(() => machine.connector?.hostname);
const printerKey = computed(() => "printer:" + host.value);
const active = computed(() => settings.plugins.SpoolmanNG?.[printerKey.value]);
const rawExtrusion = computed(() => machine.model.job.rawExtrusion);
const lastFile = computed(() => machine.model.job.lastFileName);

const address = ref("");
const token = ref("");
const spools = ref([]);
const loadedUrl = ref("");
const loading = ref(false);
const error = ref("");
let request;
let addressEdited = false;

function resetList() {
  request?.abort();
  request = undefined;
  loading.value = false;
  loadedUrl.value = "";
  spools.value = [];
  error.value = "";
}

watch(host, () => {
  resetList();
  addressEdited = false;
  token.value = "";
  address.value = active.value?.url || "";
}, { immediate: true, flush: "sync" });
// On reconnect DWC loads the printer's settings after the connector becomes available.
watch(() => active.value?.url, (savedUrl) => {
  if (!addressEdited && !address.value && savedUrl) address.value = savedUrl;
});
watch(address, () => {
  resetList();
  token.value = "";
}, { flush: "sync" });
onUnmounted(resetList);

async function loadSpools() {
  resetList();
  const controller = new AbortController();
  request = controller;
  loading.value = true;
  try {
    const inventory = await listSpools(address.value, token.value, controller.signal);
    if (!controller.signal.aborted) {
      spools.value = inventory.spools;
      loadedUrl.value = inventory.url;
    }
  } catch (cause) {
    if (!controller.signal.aborted) error.value = cause.message;
  } finally {
    if (!controller.signal.aborted) loading.value = false;
  }
}

function setActive(id) {
  if (!host.value) return;
  if (id !== null && !spools.value.some((row) => row.id === id)) return;
  settings.registerPluginData("SpoolmanNG", printerKey.value, null);
  settings.setPluginData("SpoolmanNG", printerKey.value, id === null ? null : { url: loadedUrl.value, id });
}

function editAddress(value) {
  addressEdited = true;
  address.value = value;
}
</script>

<template>
  <v-card title="Spoolman NG">
    <v-card-text v-if="host">
      <p v-if="active" class="mb-4">
        Active spool for {{ host }}: #{{ active.id }} ({{ active.url }})
        <v-btn variant="text" size="small" @click="setActive(null)">Clear</v-btn>
      </p>
      <p v-else class="mb-4">No active spool selected for {{ host }}.</p>
      <p class="mb-4">
        {{ settings.settingsStorageLocal ? "DWC stores this selection in this browser." : "DWC stores this selection in the printer’s settings." }}
      </p>
      <form @submit.prevent="loadSpools">
        <v-text-field :model-value="address" label="Spoolman base URL" type="url" required @update:model-value="editAddress" />
        <v-text-field v-model="token" label="API token (optional)" type="password" autocomplete="off" />
        <v-btn type="submit" :loading="loading">Load spools</v-btn>
      </form>
      <p v-if="error" role="alert" class="mt-4">{{ error }}</p>
      <p v-if="rawExtrusion !== null" class="mt-4">
        Live RRF extrusion reference: {{ rawExtrusion.toFixed(1) }} mm before extrusion factors.
      </p>
      <p v-if="lastFile" class="mt-4">Last printer file: {{ lastFile }}</p>
      <v-autocomplete v-if="loadedUrl" class="mt-4" label="Active spool"
        :items="spools" item-title="label" item-value="id" no-data-text="No matching active spools"
        :model-value="active?.url === loadedUrl ? active.id : null" @update:model-value="setActive" />
      <JobUsage v-if="loadedUrl && active?.url === loadedUrl && spools.some((row) => row.id === active.id)"
        :key="JSON.stringify([host, loadedUrl, active.id])" :spool="active" :printer="host" :token="token" />
    </v-card-text>
    <v-card-text v-else>Connect DWC to a printer to select its active spool.</v-card-text>
  </v-card>
</template>
