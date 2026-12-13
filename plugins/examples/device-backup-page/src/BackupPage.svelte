<script lang="ts">
import {onMount} from 'svelte';
import type {PluginContext} from '@mndw/sdk';
import {createTranslator} from '@mndw/sdk/svelte';
import CopiesCard from './components/CopiesCard.svelte';
import DestinationCard from './components/DestinationCard.svelte';
import PasswordCard from './components/PasswordCard.svelte';
import RunCard from './components/RunCard.svelte';
import ScheduleCard from './components/ScheduleCard.svelte';
import type {CopiesAnswer, DiskInfo, Preview, Settings, Status} from './model/api';
import {type Blocker} from './model/run-text';
import {isValidSubfolder} from './model/subfolder';
import {DEFAULT_PARTS, type QuickChoice, type QuickParts, cronOf, parseTime, quickPartsOf} from './model/quick-choice';
import {type SettingsField, describeSettingsFailure} from './model/settings-errors';
import {BackupClient} from './services/backup-client';
import {type BackupPassword, readBackupPassword, setBackupPassword} from './services/backup-password';

type Tab = 'copies' | 'settings';
type DownReason = 'blocked' | 'starting' | 'disabled' | 'not-approved' | 'unavailable';
type Availability = {kind: 'loading'} | {kind: 'ready'} | {kind: 'down'; reason: DownReason};

// Faster while a backup runs, so the phase and the end show up. Idle, the poll is also what notices a disk that was
// pulled out (the copies answer carries its presence, and Download and Delete turn off) and a scheduled run that
// started and ended between two polls, so it is 15 s: one status read and one copies read, which asks the router once.
// A backend that does not answer is asked again soon, so the page recovers by itself.
const RUNNING_POLL_MS = 2000;
const IDLE_POLL_MS = 15_000;
const DOWN_POLL_MS = 5000;
const PREVIEW_DEBOUNCE_MS = 300;
const KEEP_MIN = 1;
const KEEP_MAX = 30;

let {context}: {context: PluginContext} = $props();
// svelte-ignore state_referenced_locally
const translator = createTranslator(context.i18n);
// svelte-ignore state_referenced_locally
const client = new BackupClient(context.backend);

let availability = $state<Availability>({kind: 'loading'});
// Kept for as long as the page is open, so a poll that redraws the page does not bring the user back to Copies.
let tab = $state<Tab>('copies');
let password = $state<BackupPassword | null>(null);
let status = $state<Status | null>(null);
let disks = $state<DiskInfo[] | null>(null);
let disksError = $state<string | null>(null);
let copies = $state<CopiesAnswer | null>(null);
let copiesProblem = $state<string | null>(null);
let deleting = $state<string | null>(null);

// The form. It follows the saved settings until the user edits it.
let enabled = $state(false);
let cron = $state('');
let keepText = $state('');
let disk = $state('');
let subfolder = $state('');
let customLock = $state(false);
// What the quick controls wrote last. It stands in for the parser's reading until the reading of that text arrives, so
// two quick edits in a row build on each other.
let written = $state<QuickParts | null>(null);
let timeInvalid = $state(false);
let preview = $state<Preview | null>(null);
let previewFor = $state<string | null>(null);
let previewFailed = $state(false);
let problems = $state<Partial<Record<SettingsField, string>>>({});
let saving = $state(false);
let justSaved = $state(false);
let runProblem = $state<string | null>(null);

let previewTimer: ReturnType<typeof setTimeout> | null = null;
let previewAbort: AbortController | null = null;
let previewSeq = 0;
let loop: {setIntervalMs: (ms: number) => void} | null = null;

const keepValue = $derived.by((): number | null => {
  const text = keepText.trim();
  const value = Number(text);

  return text !== '' && Number.isInteger(value) && value >= KEEP_MIN && value <= KEEP_MAX ? value : null;
});
const dirty = $derived.by((): boolean => {
  const saved = status?.settings;

  return saved !== undefined
    && (enabled !== saved.enabled || cron !== saved.cron || disk !== saved.disk || subfolder !== saved.subfolder
      || keepText.trim() !== String(saved.keepLocal));
});
const previewPending = $derived(previewFor !== cron);
const parts = $derived.by((): QuickParts => {
  if (previewPending && written !== null) {
    return written;
  }

  return preview?.ok === true ? quickPartsOf(preview.fields) : {choice: 'custom', ...DEFAULT_PARTS};
});
const choice = $derived.by((): QuickChoice => customLock ? 'custom' : parts.choice);
const subfolderProblem = $derived(isValidSubfolder(subfolder) ? null : $translator.t('settings.error.bad-subfolder'));
// Only a checked schedule is sent: while the preview is on its way, or when it failed, the backend would be asked to
// judge text the page cannot vouch for.
const previewOk = $derived(!previewPending && !previewFailed && preview?.ok === true);
const canSave = $derived(
  dirty && !saving && keepValue !== null && !timeInvalid && subfolderProblem === null && previewOk,
);
const blocker = $derived.by((): Blocker | null => {
  if (status === null || status.settings.disk === '') {
    return 'no-disk';
  }

  if (password === 'not-set') {
    return 'no-password';
  }

  if (password === 'unsupported') {
    return 'unsupported';
  }

  return copies !== null && !copies.diskPresent ? 'disk-away' : null;
});
const settingsHref = $derived(context.navigation.href({kind: 'settings', tab: 'plugins'}));

function adopt(settings: Settings): void {
  enabled = settings.enabled;
  keepText = String(settings.keepLocal);
  disk = settings.disk;
  subfolder = settings.subfolder;

  if (cron !== settings.cron) {
    cron = settings.cron;
    customLock = false;
    written = null;
    requestPreview(cron, 0);
  }
}

function formMatches(saved: Settings): boolean {
  return enabled === saved.enabled && cron === saved.cron && disk === saved.disk && subfolder === saved.subfolder
    && keepText.trim() === String(saved.keepLocal);
}

// Changes when a run finishes, including one that started and ended between two polls.
const lastKey = (run: Status['last']): string => run === null ? '' : `${run.startedAt}|${run.finishedAt}`;

function applyStatus(next: Status): void {
  const previous = status;
  const wasRunning = previous?.run.running ?? false;
  const recovered = previous === null || availability.kind !== 'ready';

  if (previous === null || formMatches(previous.settings)) {
    adopt(next.settings);
  }

  status = next;
  availability = {kind: 'ready'};
  loop?.setIntervalMs(next.run.running ? RUNNING_POLL_MS : IDLE_POLL_MS);

  if (recovered) {
    void loadDisks();
    void loadCopies();
  } else if (next.run.running) {
    return;
  } else if (wasRunning || lastKey(previous?.last ?? null) !== lastKey(next.last)) {
    void loadDisks();
    void loadCopies();
    void loadPassword();
  } else {
    void loadCopies();
  }
}

function refreshDisks(): void {
  void loadDisks();
  void loadCopies();
}

async function handleDown(error: unknown): Promise<void> {
  if (context.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
    return;
  }

  loop?.setIntervalMs(DOWN_POLL_MS);

  let reason: DownReason = 'unavailable';

  try {
    const live = await context.backend.status({signal: context.signal});

    if (live.state === 'blocked') {
      reason = 'blocked';
    } else if (live.state === 'starting' || live.state === 'maintenance') {
      reason = 'starting';
    } else if (live.state === 'disabled' || live.state === 'not-approved') {
      reason = live.state;
    }
  } catch {
    // The reason stays "unavailable": the page cannot tell more than that the backend does not answer.
  }

  if (!context.signal.aborted) {
    availability = {kind: 'down', reason};
  }
}

async function refreshStatus(): Promise<void> {
  try {
    applyStatus(await client.status(context.signal));
  } catch (error: unknown) {
    await handleDown(error);
  }
}

async function loadPassword(): Promise<void> {
  const answer = await readBackupPassword(context.device.rci, context.signal);

  if (!context.signal.aborted) {
    password = answer;
  }
}

/** Sends the security key to the router, then asks the router again whether one is set. */
async function setPassword(key: string): Promise<boolean> {
  const ok = await setBackupPassword(context.device.rci, key);

  if (ok) {
    await loadPassword();
  }

  return ok;
}

async function loadDisks(): Promise<void> {
  try {
    const reply = await client.disks(context.signal);

    if (reply.ok) {
      disks = reply.value;
      disksError = null;
    } else {
      disks ??= [];
      disksError = reply.failure.code === 'no-access' || reply.failure.code === 'timeout'
        ? reply.failure.code
        : 'unknown';
    }
  } catch {
    if (!context.signal.aborted) {
      disks ??= [];
      disksError = 'unknown';
    }
  }
}

async function loadCopies(): Promise<void> {
  if (status === null || status.settings.disk === '') {
    copies = null;

    return;
  }

  try {
    const reply = await client.copies(context.signal);

    if (reply.ok) {
      copies = reply.value;
      copiesProblem = null;
    } else if (reply.failure.code === 'no-disk') {
      copies = null;
    } else {
      copiesProblem = $translator.t('copies.error.list');
    }
  } catch {
    if (!context.signal.aborted) {
      copiesProblem = $translator.t('copies.error.list');
    }
  }
}

function requestPreview(text: string, delayMs: number): void {
  if (previewTimer !== null) {
    clearTimeout(previewTimer);
    previewTimer = null;
  }

  previewAbort?.abort();
  previewAbort = null;

  const ask = async (): Promise<void> => {
    previewTimer = null;

    const seq = ++previewSeq;
    const abort = new AbortController();

    previewAbort = abort;

    try {
      const answer = await client.preview(text, abort.signal);

      if (seq === previewSeq) {
        preview = answer;
        previewFor = text;
        previewFailed = false;
      }
    } catch {
      if (seq === previewSeq && !abort.signal.aborted && !context.signal.aborted) {
        previewFor = text;
        previewFailed = true;
      }
    }
  };

  if (delayMs <= 0) {
    void ask();
  } else {
    previewTimer = setTimeout(() => void ask(), delayMs);
  }
}

function touched(field?: SettingsField): void {
  justSaved = false;

  if (field !== undefined && problems[field] !== undefined) {
    problems = {...problems, [field]: undefined};
  }
}

function writeQuick(next: Exclude<QuickChoice, 'custom'>, from: Omit<QuickParts, 'choice'>): void {
  cron = cronOf(next, from);
  written = {...from, choice: next};
  timeInvalid = false;
  touched('cron');
  requestPreview(cron, 0);
}

function onCron(text: string): void {
  cron = text;
  written = null;
  customLock = true;
  timeInvalid = false;
  touched('cron');
  requestPreview(text, PREVIEW_DEBOUNCE_MS);
}

function onChoice(next: QuickChoice): void {
  if (next === 'custom') {
    customLock = true;

    return;
  }

  customLock = false;
  writeQuick(next, parts);
}

function onTime(text: string): void {
  const time = parseTime(text);

  if (time === null) {
    timeInvalid = true;

    return;
  }

  timeInvalid = false;

  if (choice !== 'custom') {
    writeQuick(choice, {...parts, ...time});
  }
}

async function save(): Promise<void> {
  if (!canSave || keepValue === null) {
    return;
  }

  saving = true;
  problems = {};

  try {
    const reply = await client.saveSettings({enabled, cron, keepLocal: keepValue, disk, subfolder}, context.signal);

    if (reply.ok) {
      adopt(reply.value);
      justSaved = true;
      await refreshStatus();
      void loadCopies();
    } else {
      const problem = describeSettingsFailure(reply.failure, $translator);

      problems = {[problem.field]: problem.text};
    }
  } catch {
    if (!context.signal.aborted) {
      problems = {form: $translator.t('settings.error.unreachable')};
    }
  } finally {
    saving = false;
  }
}

async function runNow(): Promise<void> {
  runProblem = null;

  try {
    const reply = await client.run(context.signal);

    if (!reply.ok && reply.failure.code !== 'already-running') {
      const known = ['no-disk', 'no-access'].includes(reply.failure.code) ? reply.failure.code : 'unknown';

      runProblem = $translator.t(`run.error.${known}`);
    }
  } catch {
    if (!context.signal.aborted) {
      runProblem = $translator.t('run.error.unknown');
    }

    return;
  }

  await refreshStatus();
}

async function deleteCopy(name: string): Promise<void> {
  const t = $translator.t;
  const confirmed = await context.overlay.confirm({
    title: t('copies.delete-title'),
    message: t('copies.delete-message', {name}),
    confirmLabel: t('copies.delete'),
    cancelLabel: t('action.cancel'),
    danger: true,
  });

  if (!confirmed) {
    return;
  }

  let problem: string | null = null;

  deleting = name;
  copiesProblem = null;

  try {
    const reply = await client.deleteCopy(name, context.signal);

    if (!reply.ok) {
      problem = t(reply.failure.code === 'disk-missing' ? 'copies.error.disk-away' : 'copies.error.delete');
    }
  } catch {
    problem = context.signal.aborted ? null : t('copies.error.delete');
  }

  // The list is read again either way; it would clear a message set before it.
  await loadCopies();
  copiesProblem = problem ?? copiesProblem;
  deleting = null;
}

onMount(() => {
  const refresh = context.timers.createRefreshLoop<Status>({
    load: (signal) => client.status(signal),
    intervalMs: IDLE_POLL_MS,
    onSuccess: applyStatus,
    onError: (error) => void handleDown(error),
  });
  const onVisible = (): void => {
    if (document.visibilityState === 'visible') {
      void refreshStatus();
      void loadPassword();
      void loadCopies();
    }
  };

  loop = refresh;
  document.addEventListener('visibilitychange', onVisible);
  refresh.start({immediate: true});
  void loadPassword();

  return () => {
    document.removeEventListener('visibilitychange', onVisible);
    refresh.stop();
    loop = null;

    if (previewTimer !== null) {
      clearTimeout(previewTimer);
    }

    previewAbort?.abort();
  };
});
</script>

<div
  class="page"
  data-testid="backup-page"
>
  <h1>{$translator.t('title')}</h1>

  {#if availability.kind === 'down'}
    <mndw-status-notice
      tone="warning"
      data-testid="backend-down"
      data-reason={availability.reason}
    >
      {$translator.t(`access.${availability.reason}`)}
      {#if settingsHref !== undefined && (availability.reason === 'blocked' || availability.reason === 'unavailable')}
        <a
          slot="actions"
          class="mndw-link"
          href={settingsHref}
        >{$translator.t('access.open-settings')}</a>
      {/if}
    </mndw-status-notice>
  {/if}

  <mndw-tabs
    data-testid="tabs"
    value={tab}
    onmndwtabchange={(event: CustomEvent<{value: string}>) => {
      tab = event.detail.value === 'settings' ? 'settings' : 'copies';
    }}
  >
    <mndw-tab id="copies">{$translator.t('tab.copies')}</mndw-tab>
    <mndw-tab id="settings">{$translator.t('tab.settings')}</mndw-tab>

    <mndw-tab-panel for="copies">
      {#if tab === 'copies' && availability.kind === 'ready' && status !== null}
        <div class="panel">
          <RunCard
            {status}
            {blocker}
            {runProblem}
            unsaved={dirty}
            i18n={$translator}
            onRun={() => void runNow()}
            onOpenSettings={() => (tab = 'settings')}
          />

          {#if copies !== null && status.settings.disk !== ''}
            <CopiesCard
              {copies}
              zone={status.zone}
              {deleting}
              problem={copiesProblem}
              i18n={$translator}
              onDelete={(name) => void deleteCopy(name)}
            />
          {/if}
        </div>
      {/if}
    </mndw-tab-panel>

    <mndw-tab-panel for="settings">
      {#if tab === 'settings'}
        <div class="panel">
          {#if availability.kind === 'ready' && status !== null}
            <DestinationCard
              {disks}
              {disk}
              {subfolder}
              {disksError}
              diskProblem={problems.disk ?? null}
              subfolderProblem={problems.subfolder ?? subfolderProblem}
              i18n={$translator}
              onDisk={(uuid) => {
                disk = uuid;
                touched('disk');
              }}
              onSubfolder={(value) => {
                subfolder = value;
                touched('subfolder');
              }}
              onRefresh={refreshDisks}
            />

            <ScheduleCard
              {enabled}
              canEnable={disk !== ''}
              {choice}
              {parts}
              {cron}
              {preview}
              {previewFailed}
              pending={previewPending}
              {keepText}
              {timeInvalid}
              cronProblem={problems.cron ?? null}
              keepProblem={keepValue === null
              ? $translator.t('settings.error.bad-keep-local')
              : (problems.keepLocal ?? null)}
              i18n={$translator}
              onEnabled={(value) => {
                enabled = value;
                touched();
              }}
              {onChoice}
              {onTime}
              onWeekday={(weekday) => writeQuick('weekly', {...parts, weekday})}
              onDay={(day) => writeQuick('monthly', {...parts, day})}
              {onCron}
              onKeep={(text) => {
                keepText = text;
                touched('keepLocal');
              }}
            />

            <div class="save">
              <mndw-button
                variant="primary"
                data-testid="save"
                disabled={!canSave}
                onclick={() => void save()}
              >{$translator.t('settings.save')}</mndw-button>
              {#if saving}
                <span class="hint">{$translator.t('settings.saving')}</span>
              {:else if justSaved && !dirty}
                <span
                  class="hint"
                  role="status"
                  data-testid="saved"
                >{$translator.t('settings.saved')}</span>
              {:else if dirty}
                <span class="hint">{$translator.t('settings.unsaved')}</span>
              {/if}
              {#if problems.form !== undefined}
                <span
                  class="problem"
                  role="alert"
                  data-testid="form-problem"
                >{problems.form}</span>
              {/if}
            </div>
          {/if}

          <PasswordCard
            {password}
            i18n={$translator}
            onSet={setPassword}
          />
        </div>
      {/if}
    </mndw-tab-panel>
  </mndw-tabs>
</div>

<style>
.page {
  display: grid;
  gap: var(--mndw-space-4);
  box-sizing: border-box;
  max-width: 48rem;
  min-width: 0;
  margin: 0 auto;
  padding: var(--mndw-space-4);
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

h1 {
  margin: 0;
  font: var(--mndw-type-heading-1);
}

.panel {
  display: grid;
  gap: var(--mndw-space-4);
  padding-top: var(--mndw-space-4);
}

.save {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-3);
  align-items: center;
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}
</style>
