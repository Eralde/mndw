<script lang="ts">
import {onMount} from 'svelte';
import type {Readable} from 'svelte/store';
import {formatSpeed, getSpeedUpperLimit} from '@mndw/ui';
import type {MndwSegmented, MndwSelect} from '@mndw/ui';
import type {PluginI18n, PluginRciManager, PluginStorage, PluginTimers, Translator} from '@mndw/sdk';
import {createTranslator} from '@mndw/sdk/svelte';
import {type ClockDate, RciService} from '../services/rci.js';
import type {HostBar, HostClient} from '../types.js';
import {toDeviceTrafficChartData} from '../utils/chart-data.js';
import type {OpenSettingsArgs} from '../open-settings-dialog.js';

interface Props {
  rci: PluginRciManager;
  storage: PluginStorage;
  timers: PluginTimers;
  openSettings: (args: OpenSettingsArgs) => void;
  setTileTitle: (title: string) => void;
  i18n: PluginI18n;
}

let {rci, storage, timers, openSettings, setTileTitle, i18n}: Props = $props();
// svelte-ignore state_referenced_locally
const translator: Readable<Translator> = createTranslator(i18n);

function t(key: string, values?: Record<string, unknown>): string {
  return $translator.t(key, values);
}

const POLL_INTERVAL = 5000;
const DEVICE_TIME_INTERVAL = 30000;
const STORAGE_MAC = 'selected-mac';
const STORAGE_DETAIL = 'detail';

// Intentional: `rci` is a stable host-provided manager, captured once.
// svelte-ignore state_referenced_locally
const rciService = new RciService(rci);

let hosts = $state<HostClient[]>([]);
let selectedMac = $state('');
let rawChartData = $state<HostBar[]>([]);
let detail = $state(0);
let deviceTime = $state<Date | null>(null);
let error = $state('');
let isLoading = $state(true);

// Intentional: context timers are stable for this plugin lifetime.
// svelte-ignore state_referenced_locally
const chartLoop = timers.createRefreshLoop({
  load: (signal) => loadChartData(signal),
  intervalMs: POLL_INTERVAL,
  onSuccess: (nextData) => {
    rawChartData = nextData;
    error = '';
  },
  onError: (caught) => {
    error = t('error.load-data');
    console.error('[device-traffic-widget]', caught);
  },
});
// svelte-ignore state_referenced_locally
const timeLoop = timers.createRefreshLoop({
  load: (signal) => loadDeviceTime(signal),
  intervalMs: DEVICE_TIME_INTERVAL,
  onSuccess: (nextTime) => deviceTime = nextTime,
  onError: (caught) => console.error('[device-traffic-widget]', caught),
});

let chartData = $derived(toDeviceTrafficChartData(rawChartData, deviceTime));
let trafficValueDomain = $derived.by(() => {
  const max = Math.max(...chartData.points.map((point) => point.value), 0);

  return {min: 0, max: getSpeedUpperLimit(max)};
});

$effect(() => {
  const name = hosts.find((h) => h.mac === selectedMac)?.name || selectedMac;

  setTileTitle(name || t('title'));
});

const detailLabels = [
  {value: 0, label: '3m'},
  {value: 1, label: '1h'},
  {value: 2, label: '3h'},
  {value: 3, label: '1d'},
];

async function loadHosts() {
  try {
    hosts = await rciService.getHosts();
  } catch (ex) {
    console.error('[device-traffic-widget]', ex);
  }
}

async function loadDeviceTime(signal?: AbortSignal): Promise<Date> {
  const d: ClockDate = await rciService.getDeviceTime(signal);

  return new Date(
    d.year,
    d.month - 1,
    d.day,
    d.hour,
    d.min,
    d.sec,
    d.msec,
  );
}

async function loadChartData(signal?: AbortSignal): Promise<HostBar[]> {
  if (!selectedMac) {
    return [];
  }

  const rciChartData = await rciService.getChartData(
    [selectedMac],
    detail,
    signal,
  );

  return rciChartData.bar || [];
}

function stopPolling() {
  chartLoop.stop();
  timeLoop.stop();
}

function startPolling() {
  stopPolling();

  if (!selectedMac) {
    return;
  }

  chartLoop.start();
  timeLoop.start();
}

function handleOpenSettings() {
  openSettings({
    hosts,
    selectedMac,
    translator,
    onSelect: handleSelectDevice,
  });
}

async function handleSelectDevice(mac: string) {
  selectedMac = mac;

  if (mac) {
    await storage.set(STORAGE_MAC, mac);
    startPolling();
  } else {
    await storage.delete(STORAGE_MAC);
    stopPolling();

    rawChartData = [];
  }
}

async function handleDetailChange(newDetail: number) {
  detail = newDetail;

  await storage.set(STORAGE_DETAIL, String(newDetail));

  if (selectedMac) {
    startPolling();
  }
}

onMount(() => {
  (async () => {
    const savedMac = await storage.get(STORAGE_MAC);
    const savedDetail = await storage.get(STORAGE_DETAIL);

    if (savedDetail) {
      detail = parseInt(savedDetail, 10) || 0;
    }

    await loadHosts();
    try {
      deviceTime = await loadDeviceTime();
    } catch (caught) {
      console.error('[device-traffic-widget]', caught);
    }

    if (savedMac && hosts.some(h => h.mac === savedMac)) {
      selectedMac = savedMac;
      startPolling();
    }

    isLoading = false;
  })();
});
</script>

<div class="device-traffic-widget">
  {#if error}
    <div
      class="mndw-alert mndw-alert--danger notice"
      role="alert"
    >
      {error}
      <mndw-button
        variant="danger"
        class="retry-btn"
        onclick={() => {
          error = '';
          if (selectedMac) {
            startPolling();
          }
        }}
      >
        {t('action.retry')}
      </mndw-button>
    </div>
  {/if}

  {#if isLoading}
    <div class="msg">{t('status.loading')}</div>
  {:else if !selectedMac}
    <div class="empty-state">
      <p class="empty-state__subtitle">{t('status.select-device')}</p>
      <mndw-select
        label={t('field.device')}
        placeholder={t('field.select-device')}
        value={selectedMac}
        onchange={(e: Event) => handleSelectDevice((e.currentTarget as MndwSelect).value)}
      >
        {#each hosts as host (host.mac)}
          <mndw-option value={host.mac}>
            {host.name}{#if !host.active} (offline){/if}
          </mndw-option>
        {/each}
      </mndw-select>
      {#if hosts.length === 0}
        <p class="mndw-alert mndw-alert--danger">{t('status.no-devices')}</p>
      {/if}
    </div>
  {:else}
    <div class="chart-view">
      <div class="widget-header">
        <div class="header-actions">
          <mndw-segmented
            class="btn-group"
            label={t('field.detail')}
            value={String(detail)}
            onchange={(event: Event) => handleDetailChange(Number((event.currentTarget as MndwSegmented).value))}
          >
            {#each detailLabels as d (d.value)}
              <mndw-segment value={String(d.value)}>
                {d.label}
              </mndw-segment>
            {/each}
          </mndw-segmented>
          <mndw-button
            class="gear-btn"
            variant="ghost"
            title={t('action.settings')}
            aria-label={t('action.settings')}
            onclick={handleOpenSettings}
          >
            <mndw-icon name="settings"></mndw-icon>
          </mndw-button>
        </div>
      </div>
      {#if !deviceTime}
        <div class="msg">{t('status.loading-data')}</div>
      {:else}
        <div class="chart-wrap">
          <mndw-bar-chart
            points={chartData.points}
            valueFormatter={formatSpeed}
            valueDomain={trafficValueDomain}
            empty-label={t('status.no-data')}
            aria-label={t('aria.history')}
          ></mndw-bar-chart>
          <div
            class="traffic-summary"
            aria-label={t('aria.average')}
          >
            ↓ {formatSpeed(chartData.averageRx)} ↑ {formatSpeed(chartData.averageTx)}
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>

<style>
.device-traffic-widget {
  container-type: inline-size;
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  padding: 0;
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

/* Layout only. `.mndw-alert--danger` owns the box and the severity colours. */
.device-traffic-widget .notice {
  display: flex;
  gap: 0.375rem;
  align-items: center;
  align-self: stretch;
  margin: 0.5rem 0.75rem;
  font: var(--mndw-type-caption);
}

.device-traffic-widget .retry-btn {
  flex-shrink: 0;
  margin-left: auto;
  font: var(--mndw-type-caption);
}

.device-traffic-widget .retry-btn::part(button) {
  min-height: auto;
  padding: 0.125rem 0.5rem;
}

.device-traffic-widget .empty-state {
  display: flex;
  flex-direction: column;
  gap: 0.5rem;
  justify-content: center;
  align-items: center;
  width: 100%;
  max-width: 20rem;
  margin: auto;
  padding: 1rem;
  text-align: center;
}

.device-traffic-widget .empty-state__subtitle {
  margin: 0 0 0.25rem;
  color: var(--mndw-text-subtle);
  font: var(--mndw-type-body);
}

.device-traffic-widget .chart-view {
  display: flex;
  flex: 1;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
  min-height: 0;
  padding: 0.5rem;
}

.device-traffic-widget .widget-header {
  display: flex;
  flex-shrink: 0;
  justify-content: space-between;
  align-items: center;
  padding: 0 0.25rem 0.375rem;
}

.device-traffic-widget .header-actions {
  display: flex;
  flex-shrink: 0;
  gap: 0.5rem;
  align-items: center;
}

.device-traffic-widget .btn-group::part(group) {
  gap: 0;
  padding: 0;
  border: 0;
  background: transparent;
}

.device-traffic-widget .btn-group mndw-segment {
  font: var(--mndw-type-caption);
}

.device-traffic-widget .btn-group mndw-segment::part(segment) {
  padding: 0.1875rem 0.5rem;
  border: 1px solid var(--mndw-border);
  border-radius: 0;
  background: var(--mndw-surface);
}

.device-traffic-widget .btn-group mndw-segment:first-child::part(segment) {
  border-radius: 0.1875rem 0 0 0.1875rem;
}

.device-traffic-widget .btn-group mndw-segment:last-child::part(segment) {
  border-radius: 0 0.1875rem 0.1875rem 0;
}

.device-traffic-widget .btn-group mndw-segment:not(:last-child)::part(segment) {
  border-right: 0;
}

.device-traffic-widget .gear-btn {
  flex-shrink: 0;
  font-size: 1.125rem; /* type-exception: icon */
  line-height: 1;
}

.device-traffic-widget .msg {
  padding: 1rem;
  color: var(--mndw-text-subtle);
  font: var(--mndw-type-body);
  text-align: center;
}

.device-traffic-widget .chart-wrap {
  display: flex;
  flex: 1;
  flex-direction: column;
  width: 100%;
  min-height: 0;
}

.device-traffic-widget .chart-wrap mndw-bar-chart {
  flex: 1;
  min-height: 0;
}

.device-traffic-widget .traffic-summary {
  flex: 0 0 auto;
  padding: 0.25rem 0 0;
  color: var(--mndw-text-subtle);
  font: var(--mndw-type-caption);
  text-align: left;
}
</style>
