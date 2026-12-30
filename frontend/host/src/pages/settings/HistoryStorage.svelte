<script lang="ts">
import {onDestroy, onMount} from 'svelte';
import type {MndwSelect, MndwStatusNoticeTone} from '@mndw/ui';
import {appState} from '../../state/app.svelte.js';
import {getHostServices} from '../../host-services-context.js';
import {getPluginListSnapshot} from '../../runtime/plugin-load-state.svelte.js';
import {
  BYTES_PER_MB,
  HISTORY_LIMIT_SIZES_MB,
  type HistoryStorageStatus,
} from '../../services/history-storage-schema.js';
import {MgmtError} from '../../services/mgmt-client.js';
import {confirmHost} from '../../services/overlay/host-overlay.js';
import {getPluginListPresentation} from '../../services/plugin-catalog.service.js';
import {formatSize} from './plugin-manager/format-size.js';

interface Props {
  /** Undefined until the background telemetry setting is known, so the note does not flash. */
  telemetryEnabled: boolean | undefined;
}

let {telemetryEnabled}: Props = $props();
const services = getHostServices();
const hostT = services.locale.hostT;

let status = $state<HistoryStorageStatus | null>(null);
let loading = $state(true);
let loadFailed = $state(false);
// What the select shows: the choice while it is being saved, else the limit the device holds.
let limitMb = $state<number | undefined>();
let saving = $state(false);
let saveError = $state('');
let removing = $state(false);
let removeNote = $state('');
let limitSelect: MndwSelect | undefined = $state();
let destroyed = false;

const savedLimitMb = $derived(status === null ? undefined : Math.round(status.limitBytes / BYTES_PER_MB));
// The device takes any whole number, so a limit that is not in the list is shown too.
const sizes = $derived(
  [...new Set([...HISTORY_LIMIT_SIZES_MB, ...(savedLimitMb === undefined ? [] : [savedLimitMb])])].sort((a, b) =>
    a - b
  ),
);
const limitFormat = $derived(new Intl.NumberFormat(services.locale.getLocale(), {style: 'unit', unit: 'megabyte'}));
const rows = $derived.by(() => {
  const snapshot = getPluginListSnapshot();

  return (status?.plugins ?? [])
    .map((usage) => {
      const entry = snapshot?.find((item) => item.name === usage.pluginId);

      return {
        id: usage.pluginId,
        label: entry === undefined ? usage.pluginId : getPluginListPresentation(entry, appState.locale).label,
        // No plugin is called removed before the host knows which ones are installed.
        removed: snapshot !== null && entry === undefined,
        usedBytes: usage.usedBytes,
      };
    })
    .filter((row) => !row.removed || row.usedBytes > 0)
    .sort((a, b) => b.usedBytes - a.usedBytes || a.id.localeCompare(b.id));
});
const usageText = $derived.by(() => {
  if (status === null || savedLimitMb === undefined) {
    return '';
  }

  const megabytes = status.usedBytes / BYTES_PER_MB;
  const used = new Intl.NumberFormat(services.locale.getLocale(), {maximumFractionDigits: megabytes < 10 ? 1 : 0});

  return hostT('settings.history-usage', {used: used.format(megabytes), limit: savedLimitMb});
});
// One notice at a time, the one the person can act on first. Retry comes with every "not available".
const notice = $derived.by((): {tone: MndwStatusNoticeTone; text: string; retry: boolean} | null => {
  if (saveError !== '') {
    return {tone: 'error', text: saveError, retry: false};
  }

  if (loadFailed || status?.down === true) {
    return {tone: status === null ? 'error' : 'warning', text: hostT('settings.history-unavailable'), retry: true};
  }

  if (status?.full === true) {
    return {tone: 'warning', text: hostT('settings.history-full'), retry: false};
  }

  return removeNote === '' ? null : {tone: 'info', text: removeNote, retry: false};
});

onMount(() => {
  void load();
});

onDestroy(() => {
  destroyed = true;
});

async function load(): Promise<void> {
  loading = true;
  loadFailed = false;

  try {
    const result = await services.mgmtClient.getHistoryStorage();

    if (destroyed) {
      return;
    }

    status = result;
    limitMb = savedLimitMb;
  } catch {
    if (destroyed) {
      return;
    }

    loadFailed = true;
  } finally {
    if (!destroyed) {
      loading = false;
    }
  }
}

async function changeLimit(event: Event): Promise<void> {
  const select = event.currentTarget as MndwSelect;

  if (saving || status === null || savedLimitMb === undefined) {
    select.value = String(limitMb);

    return;
  }

  const nextMb = Number(select.value);

  limitMb = nextMb;
  saving = true;
  saveError = '';

  try {
    if (nextMb < savedLimitMb && !(await confirmLowerLimit(nextMb))) {
      return;
    }

    const limitBytes = nextMb * BYTES_PER_MB;

    await services.mgmtClient.setHistoryLimit(limitBytes);

    if (destroyed) {
      return;
    }

    // The device holds this limit now, whatever the read after it says.
    status = {...status, limitBytes};

    await load();
  } catch (error) {
    if (!destroyed) {
      saveError = error instanceof MgmtError && error.code === 'BACKEND_UNAVAILABLE'
        ? hostT('settings.history-unavailable')
        : hostT('settings.history-save-error');
    }
  } finally {
    if (!destroyed) {
      saving = false;
      limitMb = savedLimitMb;
    }
  }
}

/** A limit below the use deletes the oldest records at once, and they do not come back. */
async function confirmLowerLimit(nextMb: number): Promise<boolean> {
  // The page can be open for long: ask by what is used now.
  const current = await services.mgmtClient.getHistoryStorage();

  if (destroyed) {
    return false;
  }

  status = current;

  if (nextMb * BYTES_PER_MB >= current.usedBytes) {
    return true;
  }

  const confirmed = await confirmHost(
    services.hostOverlay,
    {
      title: hostT('settings.history-lower-title', {limit: nextMb}),
      message: hostT('settings.history-lower-message'),
      confirmLabel: hostT('settings.history-lower-confirm'),
      danger: true,
    },
  );

  return !destroyed && confirmed;
}

async function removeHistory(id: string, name: string): Promise<void> {
  const confirmed = await confirmHost(
    services.hostOverlay,
    {
      title: hostT('settings.history-delete-confirm', {name}),
      confirmLabel: hostT('settings.plugin-manager.delete'),
      danger: true,
    },
  );

  if (destroyed || !confirmed) {
    return;
  }

  removing = true;
  removeNote = '';
  saveError = '';

  try {
    const result = await services.mgmtClient.deletePluginHistory(id);

    removeNote = result.historyKept ? hostT('settings.history-delete-pending', {name}) : '';
  } catch {
    saveError = hostT('settings.history-delete-error', {name});
  }

  if (destroyed) {
    return;
  }

  await load();

  removing = false;

  // The button that was pressed went away with its row.
  limitSelect?.focus();
}
</script>

<div
  class="mndw-history-storage"
  aria-busy={loading}
>
  {#if telemetryEnabled === false}
    <p>{hostT('settings.history-needs-telemetry')}</p>
  {/if}

  {#if status !== null}
    <div class="mndw-history-storage__block">
      <mndw-field label={hostT('settings.history-limit-label')}>
        <mndw-select
          bind:this={limitSelect}
          value={String(limitMb)}
          aria-busy={saving}
          onchange={(event: Event) => void changeLimit(event)}
        >
          {#each sizes as size (size)}
            <mndw-option value={String(size)}>{limitFormat.format(size)}</mndw-option>
          {/each}
        </mndw-select>
      </mndw-field>
      <p
        class="mndw-history-storage__usage"
        role="status"
      >
        {usageText}
      </p>
      <mndw-progress
        value={status.usedBytes}
        max={status.limitBytes}
        label={hostT('settings.history-limit-label')}
      ></mndw-progress>
    </div>
    <p>{hostT('settings.history-policy')}</p>
  {:else if loading}
    <mndw-progress label={hostT('app.loading')}></mndw-progress>
  {/if}

  {#if notice !== null}
    <mndw-status-notice tone={notice.tone}>
      {notice.text}
      {#if notice.retry}
        <mndw-button
          slot="actions"
          variant="secondary"
          onclick={() => void load()}
        >
          {hostT('common.retry')}
        </mndw-button>
      {/if}
    </mndw-status-notice>
  {/if}

  {#if status !== null}
    {#if rows.length > 0}
      <ul
        class="mndw-history-storage__plugins"
        class:mndw-history-storage__plugins--actions={rows.some((row) => row.removed)}
      >
        {#each rows as row (row.id)}
          <li class="mndw-history-storage__plugin">
            <span class="mndw-history-storage__plugin-name">
              <span id={`mndw-history-plugin-${row.id}`}>{row.label}</span>
              {#if row.removed}
                <span class="mndw-history-storage__removed">{hostT('settings.history-plugin-removed')}</span>
              {/if}
            </span>
            <span class="mndw-history-storage__plugin-size">{
              formatSize(row.usedBytes, services.locale.getLocale())
            }</span>
            {#if row.removed}
              <mndw-button
                variant="secondary"
                disabled={removing}
                aria-describedby={`mndw-history-plugin-${row.id}`}
                onclick={() => void removeHistory(row.id, row.label)}
              >
                {hostT('settings.plugin-manager.delete')}
              </mndw-button>
            {/if}
          </li>
        {/each}
      </ul>
    {:else if status.usedBytes === 0}
      <p class="mndw-history-storage__empty">{hostT('settings.history-no-plugins')}</p>
    {/if}
  {/if}
</div>

<style>
.mndw-history-storage {
  display: grid;
  gap: var(--mndw-space-2);
  max-width: 36rem;
  margin-top: var(--mndw-space-3);
}

.mndw-history-storage p {
  margin: 0;
}

/* The select and the bar share one width. Over the whole page the bar reads as a separator. */
.mndw-history-storage__block {
  display: grid;
  gap: var(--mndw-space-2);
  width: min(16rem, 100%);
}

.mndw-history-storage__usage,
.mndw-history-storage__empty {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

/* Names, sizes and buttons share columns: the sizes stand right-aligned in one column and Delete right of it. The
   button column exists only while some row has a button. */
.mndw-history-storage__plugins {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: var(--mndw-space-1) var(--mndw-space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.mndw-history-storage__plugins--actions {
  grid-template-columns: minmax(0, 1fr) auto auto;
}

.mndw-history-storage__plugin {
  display: grid;
  grid-column: 1 / -1;
  grid-template-columns: subgrid;
  align-items: center;
}

.mndw-history-storage__plugin-name {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--mndw-space-2);
  min-width: 0;
  overflow-wrap: anywhere;
}

.mndw-history-storage__removed {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-history-storage__plugin-size {
  text-align: end;
  color: var(--mndw-text-muted);
  font-variant-numeric: tabular-nums;
}
</style>
