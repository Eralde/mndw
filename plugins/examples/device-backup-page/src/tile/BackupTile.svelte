<script lang="ts">
import {onMount} from 'svelte';
import {BackendNotApproved, type RefreshLoop, type WidgetPluginContext} from '@mndw/sdk';
import {createTranslator} from '@mndw/sdk/svelte';
import type {CopiesAnswer, Status} from '../model/api';
import {formatInstant, formatWallClock} from '../model/format';
import {type Blocker, type RunTone, runBlocker} from '../model/run-text';
import {type TileStatus, tileStatus} from '../model/tile-status';
import {BackupClient, PLUGIN_NAME} from '../services/backup-client';
import {type BackupPassword, readBackupPassword} from '../services/backup-password';
import {startRun} from '../services/start-run';

const IDLE_POLL_MS = 15_000;
const RUNNING_POLL_MS = 2_000;
const DOWN_POLL_MS = 5_000;

let {context}: {context: WidgetPluginContext} = $props();
// svelte-ignore state_referenced_locally
const translator = createTranslator(context.i18n);
// svelte-ignore state_referenced_locally
const client = new BackupClient(context.backend);

let state = $state<TileStatus | null>(null);
// What "Back up now" needs to know, as the page reads it: the status, the key state and whether the disk is there.
let status = $state<Status | null>(null);
let password = $state<BackupPassword | null>(null);
let copies = $state<{disk: string; answer: CopiesAnswer} | null>(null);
let runProblem = $state<string | null>(null);
let starting = $state(false);
let refresh: RefreshLoop | null = null;

async function loadPassword(): Promise<void> {
  const answer = await readBackupPassword(context.device.rci, context.signal);

  if (!context.signal.aborted) {
    password = answer;
  }
}

async function loadCopies(disk: string): Promise<void> {
  try {
    const reply = await client.copies(context.signal);

    if (!context.signal.aborted) {
      copies = reply.ok ? {disk, answer: reply.value} : null;
    }
  } catch {
    // An unread disk is no blocker: the backend refuses a run that cannot start.
  }
}

function applyStatus(next: Status): void {
  status = next;
  state = tileStatus(next, null);
  refresh?.setIntervalMs(next.run.running ? RUNNING_POLL_MS : IDLE_POLL_MS);

  // A key that is set stays set, and a firmware without the command stays without it; any other answer is asked again.
  if (password !== 'set' && password !== 'unsupported') {
    void loadPassword();
  }

  // The disk is read once, and again while it is away, so the button comes back when it is plugged in.
  if (
    next.settings.disk !== '' && (copies === null || copies.disk !== next.settings.disk || !copies.answer.diskPresent)
  ) {
    void loadCopies(next.settings.disk);
  }
}

onMount(() => {
  let mounted = true;
  const loop = context.timers.createRefreshLoop<Status>({
    load: (signal) => client.status(signal),
    intervalMs: IDLE_POLL_MS,
    onSuccess: (value) => {
      if (mounted && !context.signal.aborted) {
        applyStatus(value);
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

/** A finished run: the label, then its time as the page's last-run line shows it, and the outcome unless it succeeded. */
const finished = $derived.by((): {date: string; tone: RunTone; outcome: string | null} | null => {
  if (state?.kind !== 'ready') {
    return null;
  }

  const last = state.last;

  if (last.kind !== 'ok' && last.kind !== 'failed' && last.kind !== 'unconfirmed') {
    return null;
  }

  return {
    date: formatInstant(last.at, state.zone, $translator),
    tone: last.tone,
    outcome: last.tone === 'success' ? null : $translator.t(`tile.${last.kind}`),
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

  return '';
});

const next = $derived.by((): string | null => {
  if (state?.kind !== 'ready' || state.next === null) {
    return null;
  }

  return $translator.t('tile.next', {date: formatWallClock(state.next, $translator)});
});

const blocker = $derived.by((): Blocker | null => {
  const read = copies !== null && copies.disk === status?.settings.disk ? copies.answer : null;

  return runBlocker(status, password, read);
});
const running = $derived(state?.kind === 'ready' && state.last.kind === 'running');
// The run button is there once the status is read; the page's rules decide whether it can be pressed.
const canAsk = $derived(state?.kind === 'ready');

async function runNow(): Promise<void> {
  if (blocker !== null || starting) {
    return;
  }

  runProblem = null;
  starting = true;

  try {
    const started = await startRun(client, $translator, context.signal);

    runProblem = started.problem;

    if (started.refresh) {
      // The loop would show the run at its next tick; read it now.
      applyStatus(await client.status(context.signal));
    }
  } catch {
    // The tile keeps what it showed; the next tick reads the status again.
  } finally {
    starting = false;
  }
}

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
    {#if finished === null}
      {summary}
    {:else}
      {$translator.t('tile.last-label')}
      <span
        class={['stamp', `stamp--${finished.tone}`]}
        data-testid="tile-time"
        data-tone={finished.tone}
      >{finished.date}</span>{#if finished.outcome !== null}, <span
          class={['outcome', `outcome--${finished.tone}`]}
          data-testid="tile-outcome"
          data-tone={finished.tone}
        >{finished.outcome}</span>{/if}
    {/if}
  </p>
  {#if next !== null}
    <p data-testid="tile-next">{next}</p>
  {/if}
  {#if running}
    <p
      role="status"
      data-testid="tile-running"
    >
      {$translator.t('run.running')}
    </p>
  {:else if blocker !== null && canAsk}
    <p
      class="hint"
      data-testid="tile-blocked"
      data-reason={blocker}
    >
      {$translator.t(`run.blocked.${blocker}`)}
    </p>
  {/if}
  {#if runProblem !== null}
    <p
      class="outcome outcome--error"
      role="alert"
      data-testid="tile-run-problem"
    >
      {runProblem}
    </p>
  {/if}
  <div class="actions">
    {#if canAsk && !running}
      <mndw-button
        variant="primary"
        data-testid="tile-run"
        disabled={blocker !== null || starting}
        onclick={() => void runNow()}
      >{$translator.t('run.now')}</mndw-button>
    {/if}
    <mndw-button
      data-testid="tile-copies"
      onclick={openBackup}
    >{$translator.t('tile.copies')}</mndw-button>
  </div>
</section>

<style>
.backup-tile {
  display: grid;
  gap: var(--mndw-space-3);
}

.backup-tile p {
  margin: 0;
}

/* A clear gap between the text and the buttons, wider than the gap between the lines above them. The buttons share a
   row while they fit and wrap under each other when they do not. */
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  margin-top: var(--mndw-space-3);
}

.hint {
  color: var(--mndw-text-muted);
}

.stamp {
  font-weight: var(--mndw-weight-semibold);
}

.stamp--success {
  color: var(--mndw-success);
}

.stamp--warning,
.outcome--warning {
  color: var(--mndw-warning);
}

.stamp--error,
.outcome--error {
  color: var(--mndw-danger);
}
</style>
