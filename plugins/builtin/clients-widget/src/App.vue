<script setup lang="ts">
import type {LoadState, PluginContext, RefreshLoop} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';
import {useTranslator} from '@mndw/sdk/vue';
import type {MndwCheckbox} from '@mndw/ui';
import {computed, onMounted, onUnmounted, ref, watchEffect} from 'vue';
import ClientsTable from './components/ClientsTable.vue';
import {DEFAULT_RSSI_THRESHOLDS, isValidRssiThresholds, type RssiThresholds} from './components/rssi.js';
import {type ClientRecord, fetchClients, filterVisibleClients} from './services/clients.js';
import {openSettingsDialog} from './services/open-settings-dialog.js';
import {WakeError, wakeClient} from './services/wake.js';

const props = defineProps<{ctx: PluginContext}>();

const COLUMN_KEYS = ['address', 'connection', 'uptime', 'lastSeen'] as const;
const KEY_COLUMNS = 'column-visibility';
const KEY_OFFLINE = 'show-offline';
const KEY_INTERVAL = 'refresh-interval';
const KEY_RSSI_THRESHOLDS = 'rssi-thresholds';
const DEFAULT_INTERVAL_SECONDS = 3;

type ClientLoadError = string;

const loadState = ref<LoadState<ClientRecord[], ClientLoadError>>({status: 'loading'});
const lastSuccessAt = ref<number | null>(null);
const refreshFailed = ref(false);
const showOffline = ref(false);
const refreshIntervalSeconds = ref(DEFAULT_INTERVAL_SECONDS);
const wakeSending = ref<string[]>([]);
const rssiThresholds = ref<RssiThresholds>({...DEFAULT_RSSI_THRESHOLDS});
const columnVisibility = ref<Record<string, boolean>>(
  Object.fromEntries(COLUMN_KEYS.map((key) => [key, key !== 'lastSeen'])),
);
const dirty = new Set<string>();
const translator = useTranslator(props.ctx.i18n);
const t = (key: string, values?: Record<string, unknown>): string => translator.t(key, values);
const unsubscribeLocale = bindLocale(props.ctx.i18n, () => {
  if (props.ctx.kind === 'widget') {
    props.ctx.tile.setTitle(t('title'));
  }
});

let refreshLoop: RefreshLoop | null = null;
const wakeAbort = new AbortController();
const WAKE_SENT_TOAST_MS = 4000;

const allClients = computed<ClientRecord[]>(() => {
  const state = loadState.value;

  return state.status === 'success' || state.status === 'refreshing'
    ? state.data
    : state.status === 'error'
    ? state.data ?? []
    : [];
});
const tableError = computed<string | null>(() => {
  const state = loadState.value;

  return state.status === 'error' && state.data === undefined ? state.error : null;
});
const stale = computed(() => refreshFailed.value && lastSuccessAt.value !== null);
const lastUpdatedTime = computed(() => {
  const updatedAt = lastSuccessAt.value;

  return updatedAt === null
    ? ''
    : translator.formatDate(new Date(updatedAt), {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
});
const visibleClients = computed(() => filterVisibleClients(allClients.value, showOffline.value));
function persist(key: string, value: string): void {
  dirty.add(key);
  void props.ctx.storage.instance.set(key, value).catch((caught: unknown) => {
    console.warn('[clients-widget] could not persist', key, caught);
  });
}

function onColumnChange(key: string, value: boolean): void {
  columnVisibility.value = {...columnVisibility.value, [key]: value};
  persist(KEY_COLUMNS, JSON.stringify(columnVisibility.value));
}

function onOfflineChange(event: Event): void {
  showOffline.value = (event.currentTarget as MndwCheckbox).checked;
  persist(KEY_OFFLINE, String(showOffline.value));
}

function onRefreshIntervalChange(value: number): void {
  refreshIntervalSeconds.value = value;
  persist(KEY_INTERVAL, String(value));
  refreshLoop?.setIntervalMs(value * 1000);
}

function onRssiThresholdsChange(value: RssiThresholds): void {
  rssiThresholds.value = value;
  persist(KEY_RSSI_THRESHOLDS, JSON.stringify(value));
}

function openSettings(): void {
  openSettingsDialog(props.ctx, {
    visibility: columnVisibility.value,
    refreshIntervalSeconds: refreshIntervalSeconds.value,
    rssiThresholds: rssiThresholds.value,
    onColumnChange,
    onRefreshIntervalChange,
    onRssiThresholdsChange,
    translator,
  });
}

// The translator is reactive, so the button's label follows the locale.
watchEffect(() => {
  if (props.ctx.kind === 'widget') {
    props.ctx.tile.setActions([{id: 'settings', icon: 'settings', label: t('settings'), onClick: openSettings}]);
  }
});

function wakeFailureText(name: string, caught: unknown): string {
  const reason = caught instanceof WakeError ? caught.reason : null;

  return reason === null ? t('wake.error', {name}) : t('wake.error-reason', {name, reason});
}

async function wake(client: ClientRecord): Promise<void> {
  if (wakeSending.value.includes(client.mac)) {
    return;
  }

  wakeSending.value = [...wakeSending.value, client.mac];

  try {
    await wakeClient(props.ctx.device.rci, client.mac, wakeAbort.signal);

    props.ctx.toast.success(t('wake.sent', {name: client.displayName}), {
      key: `wake-${client.mac}`,
      duration: WAKE_SENT_TOAST_MS,
    });
  } catch (caught: unknown) {
    if (wakeAbort.signal.aborted) {
      return;
    }

    console.warn('[clients-widget] wake failed', caught);
    props.ctx.toast.error(wakeFailureText(client.displayName, caught), {key: `wake-${client.mac}`});
  } finally {
    wakeSending.value = wakeSending.value.filter((mac) => mac !== client.mac);
  }
}

function retry(): void {
  refreshLoop?.stop();
  refreshLoop?.start();
}

// Tiles saved before the Address column was renamed store its visibility under `ip`. A value already stored under
// the new id wins. The next save writes only the new id.
function migrateStoredColumns(stored: Record<string, unknown>): Record<string, unknown> {
  if (!('ip' in stored)) {
    return stored;
  }

  const {ip, ...rest} = stored;

  return {address: ip, ...rest};
}

function applyStoredColumns(raw: string): void {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn('[clients-widget] ignoring malformed column-visibility');

    return;
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    console.warn('[clients-widget] ignoring non-object column-visibility');

    return;
  }

  const stored = migrateStoredColumns(parsed as Record<string, unknown>);
  const merged = {...columnVisibility.value};

  for (const key of COLUMN_KEYS) {
    const value = stored[key];

    if (typeof value === 'boolean') {
      merged[key] = value;
    }
  }

  columnVisibility.value = merged;
}

function applyStoredOffline(raw: string): void {
  if (raw !== 'true' && raw !== 'false') {
    console.warn('[clients-widget] ignoring malformed show-offline');

    return;
  }

  showOffline.value = raw === 'true';
}

function applyStoredInterval(raw: string): void {
  const parsed = Number.parseInt(raw, 10);

  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10) {
    console.warn('[clients-widget] ignoring malformed refresh-interval');

    return;
  }

  refreshIntervalSeconds.value = parsed;
  refreshLoop?.setIntervalMs(parsed * 1000);
}

function applyStoredRssiThresholds(raw: string): void {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    console.warn('[clients-widget] ignoring malformed rssi-thresholds');

    return;
  }

  if (!isValidRssiThresholds(parsed)) {
    console.warn('[clients-widget] ignoring invalid rssi-thresholds');

    return;
  }

  rssiThresholds.value = parsed;
}

function restore(key: string, apply: (raw: string) => void): void {
  void props.ctx.storage.instance.get(key).then((raw) => {
    if (raw !== null && !dirty.has(key)) {
      apply(raw);
    }
  }).catch((caught: unknown) => {
    console.warn('[clients-widget] could not read', key, caught);
  });
}

onMounted(() => {
  refreshLoop = props.ctx.timers.createRefreshLoop({
    load: (signal) => {
      const state = loadState.value;

      if (state.status === 'success' || state.status === 'refreshing') {
        loadState.value = {status: 'refreshing', data: state.data};
      } else if (state.status === 'error' && state.data !== undefined) {
        loadState.value = {status: 'refreshing', data: state.data};
      } else {
        loadState.value = {status: 'loading'};
      }

      return fetchClients(props.ctx.device.rci, signal, props.ctx.device.info.hasComponent('mws'));
    },
    intervalMs: refreshIntervalSeconds.value * 1000,
    onSuccess: (clients) => {
      loadState.value = {status: 'success', data: clients};
      lastSuccessAt.value = Date.now();
      refreshFailed.value = false;
    },
    onError: (caught, isInitial) => {
      const errorMessage = caught instanceof Error ? caught.message : String(caught);
      const state = loadState.value;

      if (state.status === 'refreshing') {
        loadState.value = {status: 'error', error: errorMessage, data: state.data};
        refreshFailed.value = true;
      } else if (isInitial || state.status === 'loading') {
        loadState.value = {status: 'error', error: errorMessage};
      }

      console.warn('[clients-widget] refresh failed', caught);
    },
  });

  refreshLoop.start();

  restore(KEY_COLUMNS, applyStoredColumns);
  restore(KEY_OFFLINE, applyStoredOffline);
  restore(KEY_INTERVAL, applyStoredInterval);
  restore(KEY_RSSI_THRESHOLDS, applyStoredRssiThresholds);
});

onUnmounted(() => {
  unsubscribeLocale();
  wakeAbort.abort();
  refreshLoop = null;
});
</script>

<template>
  <div class="clients-widget" :class="{'clients-widget--stale': stale}">
    <header class="clients-widget__header mndw-table-controls">
      <mndw-checkbox
        class="clients-widget__toggle"
        :checked="showOffline"
        @change="onOfflineChange"
      >
        {{ t('show-offline') }}
      </mndw-checkbox>
    </header>
    <div
      class="clients-widget__stale"
      :class="stale ? 'mndw-alert mndw-alert--warning' : 'clients-widget__stale--sr-only'"
    >
      <span class="clients-widget__stale-text" role="status">
        <template v-if="stale">{{ t('stale.message', {time: lastUpdatedTime}) }}</template>
      </span>
      <mndw-button v-if="stale" variant="secondary" @click="retry">{{ t('stale.retry') }}</mndw-button>
    </div>
    <ClientsTable
      :clients="visibleClients"
      :column-visibility="columnVisibility"
      :error="tableError"
      :loading="loadState.status === 'loading'"
      :rssi-thresholds="rssiThresholds"
      :show-offline="showOffline"
      :translator="translator"
      :wake-sending="wakeSending"
      @wake="wake"
    />
  </div>
</template>

<style scoped>
.clients-widget {
  display: grid;
  grid-template-rows: auto minmax(0, 1fr);
  gap: var(--mndw-space-2);
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.clients-widget--stale {
  grid-template-rows: auto auto minmax(0, 1fr);
}

.clients-widget__stale {
  display: flex;
  gap: var(--mndw-space-2);
  align-items: center;
  justify-content: space-between;
  font: var(--mndw-type-body);
}

.clients-widget__stale--sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.clients-widget__header {
  display: flex;
  position: sticky;
  top: 0;
  z-index: 1;
  gap: var(--mndw-space-3);
  align-items: center;
  background: var(--mndw-surface);
  box-sizing: border-box;
  height: var(--mndw-control-h);
  padding: var(--mndw-space-1) 0;
  font: var(--mndw-type-body);
}

.clients-widget__toggle {
  display: flex;
  gap: var(--mndw-space-1);
  align-items: center;
  margin-left: auto;
}
</style>
