<script setup lang="ts">
import {
  ClientActionError,
  type ClientsSnapshot,
  type ClientsState,
  domainService,
  type LoadState,
  type PluginContext,
} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';
import {useTranslator} from '@mndw/sdk/vue';
import type {MndwSwitch} from '@mndw/ui';
import {type Subscription} from 'rxjs';
import {computed, onMounted, onUnmounted, ref, watchEffect} from 'vue';
import ClientsTable from './components/ClientsTable.vue';
import {NO_NODE_NAMES, type NodeNames, nodeNamesOf, sameNodeNames} from './components/remembered-link.js';
import {DEFAULT_RSSI_THRESHOLDS, isValidRssiThresholds, type RssiThresholds} from './components/rssi.js';
import {type ClientRecord, filterVisibleClients, toClientRecord} from './services/clients.js';
import {openClientSettingsDialog} from './services/open-client-settings.js';
import {openSettingsDialog} from './services/open-settings-dialog.js';

const props = defineProps<{ctx: PluginContext}>();

const COLUMN_KEYS = ['address', 'connection', 'uptime', 'lastSeen'] as const;
const KEY_COLUMNS = 'column-visibility';
const KEY_OFFLINE = 'show-offline';
const KEY_INTERVAL = 'refresh-interval';
const KEY_RSSI_THRESHOLDS = 'rssi-thresholds';
const DEFAULT_INTERVAL_SECONDS = 3;

type ClientLoadError = string;

const translator = useTranslator(props.ctx.i18n);
const t = (key: string, values?: Record<string, unknown>): string => translator.t(key, values);
const clients = domainService(props.ctx, 'clients');
const mws = domainService(props.ctx, 'mws');
const clientSettingsAvailable = typeof clients?.settings === 'function';
const widget = ref<HTMLElement | null>(null);
const loadState = ref<LoadState<ClientRecord[], ClientLoadError>>(
  clients === undefined ? {status: 'error', error: ''} : {status: 'loading'},
);
const lastSuccessAt = ref<number | null>(null);
const refreshFailed = ref(false);
const showOffline = ref(false);
const refreshIntervalSeconds = ref(DEFAULT_INTERVAL_SECONDS);
const wakeSending = ref<string[]>([]);
const rssiThresholds = ref<RssiThresholds>({...DEFAULT_RSSI_THRESHOLDS});
const nodeNames = ref<NodeNames>(NO_NODE_NAMES);
const columnVisibility = ref<Record<string, boolean>>(
  Object.fromEntries(COLUMN_KEYS.map((key) => [key, key !== 'lastSeen'])),
);
const dirty = new Set<string>();
const unsubscribeLocale = bindLocale(props.ctx.i18n, () => {
  if (props.ctx.kind === 'widget') {
    props.ctx.tile.setTitle(t('title'));
  }
});

let watchSubscription: Subscription | null = null;
let mwsSubscription: Subscription | null = null;
let lastReportedError: ClientsState['error'] = null;
const wakeAbort = new AbortController();
const WAKE_SENT_TOAST_MS = 4000;

function recordsOf(snapshot: ClientsSnapshot): ClientRecord[] {
  return snapshot.clients
    .map((client) => toClientRecord(client, snapshot.readAt))
    .sort((left, right) => left.displayName.localeCompare(right.displayName));
}

function applyState(state: ClientsState): void {
  if (state.error !== null && state.error !== lastReportedError) {
    console.warn('[clients-widget] refresh failed', state.error);
  }

  lastReportedError = state.error;

  if (state.snapshot === null) {
    refreshFailed.value = false;
    loadState.value = state.error === null
      ? {status: 'loading'}
      : {status: 'error', error: state.error.message};

    return;
  }

  lastSuccessAt.value = state.snapshot.readAt;

  const records = recordsOf(state.snapshot);

  if (state.error !== null) {
    refreshFailed.value = true;
    loadState.value = {status: 'error', error: state.error.message, data: records};

    return;
  }

  refreshFailed.value = false;
  loadState.value = {status: state.refreshing ? 'refreshing' : 'success', data: records};
}

function startWatching(): void {
  if (clients === undefined || wakeAbort.signal.aborted) {
    return;
  }

  const next = clients.watch({intervalMs: refreshIntervalSeconds.value * 1000}).subscribe(applyState);
  const previous = watchSubscription;

  watchSubscription = next;
  previous?.unsubscribe();
}

// The names come from what the MWS service already reads for the client list: this starts no read of its own. A new
// object is stored only when a name changed, because the table is rebuilt for every new one.
function takeNodeNames(): void {
  const next = nodeNamesOf(mws?.snapshot ?? null);

  if (!sameNodeNames(next, nodeNames.value)) {
    nodeNames.value = next;
  }
}

function stopWatching(): void {
  watchSubscription?.unsubscribe();
  watchSubscription = null;
}

const allClients = computed<ClientRecord[]>(() => {
  const state = loadState.value;

  return state.status === 'success' || state.status === 'refreshing'
    ? state.data
    : state.status === 'error'
    ? state.data ?? []
    : [];
});
const tableError = computed<string | null>(() => {
  if (clients === undefined) {
    return t('update-required');
  }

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
  showOffline.value = (event.currentTarget as MndwSwitch).checked;
  persist(KEY_OFFLINE, String(showOffline.value));
}

function onRefreshIntervalChange(value: number): void {
  refreshIntervalSeconds.value = value;
  persist(KEY_INTERVAL, String(value));
  startWatching();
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

function focusClientSettingsButton(mac: string): void {
  const root = widget.value;

  if (root === null || !root.isConnected) {
    return;
  }

  const buttons = [...root.querySelectorAll<HTMLElement>('button[data-client-settings]')];
  const target = buttons.find((button) => button.dataset.clientSettings === mac);

  if (target !== undefined) {
    target.focus();

    return;
  }

  (root.querySelector<HTMLElement>('mndw-table') ?? root).focus();
}

function openClientSettings(client: ClientRecord): void {
  if (clients === undefined || !clientSettingsAvailable) {
    return;
  }

  openClientSettingsDialog(props.ctx, {
    clients,
    client,
    translator,
    nodeNames: nodeNames.value,
    onClosed: () => focusClientSettingsButton(client.mac),
  });
}

// The translator is reactive, so the button's label follows the locale.
watchEffect(() => {
  if (props.ctx.kind === 'widget') {
    props.ctx.tile.setActions([{id: 'settings', icon: 'settings', label: t('settings'), onClick: openSettings}]);
  }
});

function wakeFailureText(name: string, caught: unknown): string {
  const reason = caught instanceof ClientActionError ? caught.reason : null;

  return reason === null ? t('wake.error', {name}) : t('wake.error-reason', {name, reason});
}

async function wake(client: ClientRecord): Promise<void> {
  if (clients === undefined || wakeSending.value.includes(client.mac)) {
    return;
  }

  wakeSending.value = [...wakeSending.value, client.mac];

  try {
    await clients.wake(client.mac, {signal: wakeAbort.signal});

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
  // The watch state reports a failed read; swallow the duplicate rejection here.
  void clients?.refresh().catch(() => undefined);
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

  refreshIntervalSeconds.value = Math.max(parsed, 3);
  startWatching();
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
  startWatching();
  takeNodeNames();

  mwsSubscription = mws?.snapshot$.subscribe(takeNodeNames) ?? null;

  restore(KEY_COLUMNS, applyStoredColumns);
  restore(KEY_OFFLINE, applyStoredOffline);
  restore(KEY_INTERVAL, applyStoredInterval);
  restore(KEY_RSSI_THRESHOLDS, applyStoredRssiThresholds);
});

onUnmounted(() => {
  unsubscribeLocale();
  wakeAbort.abort();
  stopWatching();
  mwsSubscription?.unsubscribe();
});
</script>

<template>
  <div ref="widget" class="clients-widget" :class="{'clients-widget--stale': stale}" tabindex="-1">
    <header class="clients-widget__header mndw-table-controls">
      <mndw-switch
        class="clients-widget__toggle"
        :checked="showOffline"
        @change="onOfflineChange"
      >
        {{ t('show-offline') }}
      </mndw-switch>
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
      :node-names="nodeNames"
      :rssi-thresholds="rssiThresholds"
      :show-offline="showOffline"
      :translator="translator"
      :wake-sending="wakeSending"
      :open-client="clientSettingsAvailable ? openClientSettings : undefined"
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
