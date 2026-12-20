<script lang="ts">
import {onMount} from 'svelte';
import {BackendNotApproved, type RefreshLoop, type WidgetPluginContext} from '@mndw/sdk';
import {createTranslator} from '@mndw/sdk/svelte';
import type {Status} from '../model/api';
import {formatInstant, formatWallClock} from '../model/format';
import {type TileStatus, tileStatus} from '../model/tile-status';
import {BackupClient, PLUGIN_NAME} from '../services/backup-client';

const IDLE_POLL_MS = 15_000;
const RUNNING_POLL_MS = 2_000;
const DOWN_POLL_MS = 5_000;

let {context}: {context: WidgetPluginContext} = $props();
// svelte-ignore state_referenced_locally
const translator = createTranslator(context.i18n);
// svelte-ignore state_referenced_locally
const client = new BackupClient(context.backend);

let state = $state<TileStatus | null>(null);
let refresh: RefreshLoop | null = null;

onMount(() => {
  let mounted = true;
  const loop = context.timers.createRefreshLoop<Status>({
    load: (signal) => client.status(signal),
    intervalMs: IDLE_POLL_MS,
    onSuccess: (status) => {
      if (mounted && !context.signal.aborted) {
        state = tileStatus(status, null);
        refresh?.setIntervalMs(status.run.running ? RUNNING_POLL_MS : IDLE_POLL_MS);
      }
    },
    onError: (error) => {
      if (!mounted || context.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
        return;
      }

      state = tileStatus(null, error instanceof BackendNotApproved ? 'not-approved' : 'unavailable');
      refresh?.setIntervalMs(DOWN_POLL_MS);
    },
  });

  refresh = loop;
  loop.start({immediate: true});

  return () => {
    mounted = false;
    loop.stop();
    refresh = null;
  };
});

const summary = $derived.by((): string => {
  if (state === null) {
    return $translator.t('tile.loading');
  }

  if (state.kind === 'backend-unavailable') {
    return $translator.t('tile.backend-unavailable');
  }

  if (state.kind === 'not-approved') {
    return $translator.t('tile.not-approved');
  }

  const last = state.last;

  if (last.kind === 'never') {
    return $translator.t('tile.never');
  }

  if (last.kind === 'running') {
    return $translator.t('tile.running');
  }

  if (last.kind === 'missed') {
    return $translator.t('tile.missed', {date: formatWallClock(last.at, $translator)});
  }

  const date = formatInstant(last.at, state.zone, $translator);

  if (last.kind === 'ok') {
    return $translator.t('tile.last', {date, state: $translator.t('tile.ok')});
  }

  if (last.kind === 'failed') {
    return $translator.t('tile.last', {
      date,
      state: $translator.t('tile.failed'),
    });
  }

  return $translator.t('tile.last', {date, state: $translator.t('tile.unconfirmed')});
});

const next = $derived.by((): string | null => {
  if (state?.kind !== 'ready' || state.next === null) {
    return null;
  }

  return $translator.t('tile.next', {date: formatWallClock(state.next, $translator)});
});

function openBackup(): void {
  context.navigation.navigate({kind: 'plugin-page', plugin: PLUGIN_NAME});
}
</script>

<section
  class="backup-tile"
  aria-label={$translator.t('tile.label')}
>
  <p
    data-testid="tile-last"
    aria-live="polite"
  >
    {summary}
  </p>
  {#if next !== null}
    <p data-testid="tile-next">{next}</p>
  {/if}
  <mndw-button
    variant="primary"
    data-testid="tile-open"
    onclick={openBackup}
  >{$translator.t('tile.open')}</mndw-button>
</section>

<style>
.backup-tile {
  display: grid;
  gap: 0.75rem;
}

.backup-tile p {
  margin: 0;
}
</style>
