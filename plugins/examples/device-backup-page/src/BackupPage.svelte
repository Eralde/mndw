<script lang="ts">
import {mount, onMount, unmount} from 'svelte';
import type {LeaveCheck, PagePluginContext} from '@mndw/sdk';
import type {MndwTabs} from '@mndw/ui';
import {createTranslator} from '@mndw/sdk/svelte';
import CloudCard from './components/CloudCard.svelte';
import CopiesCard from './components/CopiesCard.svelte';
import DestinationCard from './components/DestinationCard.svelte';
import KeyDialog from './components/KeyDialog.svelte';
import LeaveDialog from './components/LeaveDialog.svelte';
import PasswordCard from './components/PasswordCard.svelte';
import RunCard from './components/RunCard.svelte';
import ScheduleCard from './components/ScheduleCard.svelte';
import type {
  CloudChecked,
  CloudInput,
  CloudSettings,
  CopiesAnswer,
  DiskInfo,
  Preview,
  Reply,
  Settings,
  Status,
} from './model/api';
import {type SendBlocker, sendBlocker} from './model/cloud-form';
import {describeCloudFailure} from './model/cloud-text';
import {normalizeCron, sameAsSaved} from './model/form-state';
import {formatWallClock} from './model/format';
import {headerStatus} from './model/header-status';
import {type Blocker} from './model/run-text';
import {isValidSubfolder} from './model/subfolder';
import {
  DEFAULT_PARTS,
  type QuickChoice,
  type QuickParts,
  canBecomeTime,
  cronOf,
  parseTime,
  quickPartsOf,
} from './model/quick-choice';
import {type SettingsField, describeSettingsFailure} from './model/settings-errors';
import {BackupClient} from './services/backup-client';
import {type BackupPassword, readBackupPassword} from './services/backup-password';

type Tab = 'copies' | 'settings';
type DownReason = 'blocked' | 'starting' | 'disabled' | 'not-approved' | 'unavailable';
type Availability = {kind: 'loading'} | {kind: 'ready'} | {kind: 'down'; reason: DownReason};

// Faster while a backup runs or a copy goes to the cloud, so the phase, the progress and the end show up. Idle, the
// poll is also what notices a disk that was pulled out (the copies answer carries its presence, and Download and Delete turn off) and a scheduled run that
// started and ended between two polls, so it is 15 s: one status read and one copies read, which asks the router once.
// A backend that does not answer is asked again soon, so the page recovers by itself.
const RUNNING_POLL_MS = 2000;
const IDLE_POLL_MS = 15_000;
// How long "Saved" stays on the bar after a Save.
const SAVED_SHOWN_MS = 3000;
const DOWN_POLL_MS = 5000;
// After "Send now" was accepted the backend names the upload only once it has read the copy from the disk. Until it
// does, or this long, the page polls fast and keeps the button off.
const SEND_ASKED_MS = 30_000;
const PREVIEW_DEBOUNCE_MS = 300;
const KEEP_MIN = 1;
const KEEP_MAX = 30;

let {context}: {context: PagePluginContext} = $props();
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
// The disk the copies were read for, and whether the last read failed: either way the free space and the disk's
// presence in `copies` are old news, and the header and the run button must not judge by them.
let copiesFor = $state('');
let copiesStale = $state(false);
let copiesProblem = $state<string | null>(null);
let deleting = $state<string | null>(null);

// The form. It follows the saved settings until the user edits it.
let enabled = $state(false);
let cron = $state('');
let keepText = $state('');
let disk = $state('');
let subfolder = $state('');
let customLock = $state(false);
// The schedule switch as it was when the disk was cleared, so choosing a disk again does not leave it off.
let enabledBeforeClear: boolean | null = null;
// What the quick controls wrote last. It stands in for the parser's reading until the reading of that text arrives, so
// two quick edits in a row build on each other.
let written = $state<QuickParts | null>(null);
// The text in the time field while the user is on it, and whether they have left it. It stays as typed (the field is not
// rewritten from the parts) and is dropped once something else writes the schedule.
let timeDraft = $state<string | null>(null);
let timeLeft = $state(false);
let preview = $state<Preview | null>(null);
let previewFor = $state<string | null>(null);
let previewFailed = $state(false);
let problems = $state<Partial<Record<SettingsField, string>>>({});
let saving = $state(false);
// The promise of the Save currently running, if any: "Save and leave" waits for it instead of starting a second one.
let pendingSave: Promise<void> | null = null;
let justSaved = $state(false);
let runProblem = $state<string | null>(null);
let sendProblem = $state<string | null>(null);
// Whether the cloud card holds changes that are not saved. They are part of the tab's Save and Cancel, and leaving
// Settings for Copies throws them away.
let cloudDirty = $state(false);
let cloudCard = $state<CloudCard | null>(null);
// The cloud card is checking, saving or erasing: Save and Cancel wait for it.
let cloudBusy = $state(false);
// The last Save kept the other settings but the cloud part was refused (its field says why).
let cloudNotSaved = $state(false);
// Set from the moment "Send now" was accepted until the status shows the send; `sendAskedLast` is the time of the last
// send result then, so a newer one also ends the wait.
let sendAsked = $state(false);
let sendAskedLast: string | null = null;
let sendAskedTimer: ReturnType<typeof setTimeout> | null = null;

// Counts the saves that went through. A status answer asked for before the latest one carries the settings from before
// it, so it must not become the saved baseline (which would turn Save on for a form that is just saved).
let saveEpoch = 0;
const askedAtEpoch = new WeakMap<Status, number>();
// What the choices held the last time they were on screen, so a detour through another choice and back gives the
// same weekday, day and Custom text again. It starts empty and is dropped when the saved schedule changes.
const held: {weekday: number | null; day: number | null; custom: string | null} = {
  weekday: null,
  day: null,
  custom: null,
};
let previewTimer: ReturnType<typeof setTimeout> | null = null;
let previewAbort: AbortController | null = null;
let previewSeq = 0;
// The previews that answered, by schedule text. Cancel puts the saved schedule's one back at once: waiting for a new
// answer would leave the choice showing the schedule that was typed until the router replies.
const previewCache: Partial<Record<string, Preview>> = {};
let loop: {setIntervalMs: (ms: number) => void} | null = null;

const keepValue = $derived.by((): number | null => {
  const text = keepText.trim();
  const value = Number(text);

  return text !== '' && Number.isInteger(value) && value >= KEEP_MIN && value <= KEEP_MAX ? value : null;
});
// Save is on only while the form differs from the saved values; a change that is undone turns it off again.
const dirty = $derived.by((): boolean => {
  const saved = status?.settings;

  return saved !== undefined && !sameAsSaved({enabled, cron, keepText, disk, subfolder}, saved);
});
// The whole tab: the settings above and the cloud card.
const anyDirty = $derived(dirty || cloudDirty);
const noDisk = $derived(disk === '');
const previewPending = $derived(previewFor !== cron);
const parts = $derived.by((): QuickParts => {
  if (previewPending && written !== null) {
    return written;
  }

  return preview?.ok === true ? quickPartsOf(preview.fields) : {choice: 'custom', ...DEFAULT_PARTS};
});
const choice = $derived.by((): QuickChoice => customLock ? 'custom' : parts.choice);
// A draft that is not a time yet keeps Save off, whether or not the error shows.
const timeUnusable = $derived(timeDraft !== null && parseTime(timeDraft) === null);
const timeInvalid = $derived(timeUnusable && (timeLeft || !canBecomeTime(timeDraft ?? '')));
const subfolderProblem = $derived(isValidSubfolder(subfolder) ? null : $translator.t('settings.error.bad-subfolder'));
// Only a checked schedule is sent: while the preview is on its way, or when it failed, the backend would be asked to
// judge text the page cannot vouch for.
const previewOk = $derived(!previewPending && !previewFailed && preview?.ok === true);
const formOk = $derived(keepValue !== null && !timeUnusable && subfolderProblem === null && previewOk);
const canSave = $derived(anyDirty && !saving && !cloudBusy && (!dirty || formOk));
// A change brings "Saved" down again, also one in the cloud card, which has no way to tell the page's `touched`.
$effect(() => {
  if (anyDirty) {
    justSaved = false;
  }
});
// "Saved" stays on the bar for a moment and then the bar goes. The cleanup also runs on a new edit (which clears
// `justSaved`) and when the page unmounts, so no timer outlives its reason.
$effect(() => {
  if (!justSaved) {
    return;
  }

  const timer = setTimeout(() => {
    justSaved = false;
  }, SAVED_SHOWN_MS);

  return () => clearTimeout(timer);
});
// The bar is there while there is something to save or to read; a clean tab has no bar. "The cloud settings were not
// saved" needs no term of its own: a refused cloud part leaves the cloud form dirty.
const barShown = $derived(anyDirty || saving || justSaved || problems.form !== undefined);
// The copies of the disk the settings name, as of the last successful read; null when there is no such read.
const liveCopies = $derived.by((): CopiesAnswer | null => {
  return copies !== null && !copiesStale && copiesFor === status?.settings.disk ? copies : null;
});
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

  return liveCopies !== null && !liveCopies.diskPresent ? 'disk-away' : null;
});
const sendOff = $derived.by((): SendBlocker | null => {
  return status === null ? null : sendBlocker(status, liveCopies) ?? (sendAsked ? 'cloud-sending' : null);
});
const header = $derived.by(() =>
  headerStatus({
    down: availability.kind === 'down' ? availability.reason : null,
    status,
    password,
    copies: liveCopies,
  })
);
// The same value the run card shows as "Next backup".
const nextText = $derived.by((): string | null => {
  return status !== null && status.settings.enabled && status.next !== null
    ? `${$translator.t('run.next')} ${formatWallClock(status.next, $translator)}`
    : null;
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
  return sameAsSaved({enabled, cron, keepText, disk, subfolder}, saved);
}

// Changes when a run finishes, including one that started and ended between two polls.
const lastKey = (run: Status['last']): string => run === null ? '' : `${run.startedAt}|${run.finishedAt}`;

function applyStatus(answer: Status): void {
  const previous = status;
  // An answer asked for before the latest save keeps the settings the page already has; the rest of it is current.
  const stale = previous !== null && (askedAtEpoch.get(answer) ?? saveEpoch) < saveEpoch;
  const next = stale ? {...answer, settings: previous.settings} : answer;

  if (previous !== null && next.settings.cron !== previous.settings.cron) {
    forgetHeld();
  }

  const wasRunning = previous?.run.running ?? false;
  const recovered = previous === null || availability.kind !== 'ready';

  if (previous === null || formMatches(previous.settings)) {
    adopt(next.settings);
  }

  status = next;
  availability = {kind: 'ready'};

  if (
    sendAsked
    && (next.cloud.upload !== null || next.cloud.pending !== null || (next.cloud.last?.at ?? null) !== sendAskedLast)
  ) {
    endSendAsk();
  }

  const sentAt = (state: Status | null): string | null => state?.cloud.last?.at ?? null;
  const runEnded = previous !== null && !next.run.running
    && (wasRunning || lastKey(previous.last) !== lastKey(next.last));

  // A newer result of a run or of a send makes an old refusal of "Send now" stale.
  if (runEnded || (previous !== null && sentAt(next) !== sentAt(previous))) {
    sendProblem = null;
  }

  // A run that made a confirmed copy hands it to the uploader, which names the upload only after it has read the disk.
  // Until the status does, the copy is on its way: wait for it as after "Send now", not for the next slow poll.
  if (
    runEnded && !sendAsked && next.cloud.settings.enabled && next.last?.ok === true && !next.last.unconfirmed
    && next.last.name !== null && next.cloud.upload === null && next.cloud.pending === null
    && sentAt(next) === sentAt(previous)
  ) {
    startSendAsk();
  }

  loop?.setIntervalMs(pollMs(next));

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

function pollMs(current: Status): number {
  return current.run.running || current.cloud.upload !== null || sendAsked ? RUNNING_POLL_MS : IDLE_POLL_MS;
}

function startSendAsk(): void {
  sendAsked = true;
  sendAskedLast = status?.cloud.last?.at ?? null;
  loop?.setIntervalMs(RUNNING_POLL_MS);

  if (sendAskedTimer !== null) {
    clearTimeout(sendAskedTimer);
  }

  sendAskedTimer = setTimeout(endSendAsk, SEND_ASKED_MS);
}

function endSendAsk(): void {
  sendAsked = false;
  sendProblem = null;

  if (sendAskedTimer !== null) {
    clearTimeout(sendAskedTimer);
    sendAskedTimer = null;
  }

  if (status !== null) {
    loop?.setIntervalMs(pollMs(status));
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

/** Reads the status, remembering how many saves had gone through when the question was asked. */
async function askStatus(signal: AbortSignal): Promise<Status> {
  const epoch = saveEpoch;
  const answer = await client.status(signal);

  askedAtEpoch.set(answer, epoch);

  return answer;
}

async function refreshStatus(): Promise<void> {
  try {
    applyStatus(await askStatus(context.signal));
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

/**
 * Opens the host's modal with the key form in it and resolves with whether the router took the key. The dialog is this
 * plugin's own component mounted into the host's modal body; the state is read from the router again after every close.
 */
async function changeKey(): Promise<boolean> {
  const title = (): string => $translator.t(password === 'set' ? 'password.change' : 'password.save');
  const layer = context.overlay.open<boolean>({
    kind: 'modal',
    title: title(),
    mount: (target, own) => {
      const app = mount(KeyDialog, {
        target,
        props: {
          translator,
          rci: context.device.rci,
          hasKey: password === 'set',
          onDone: (ok: boolean) => own.close(ok, 'action'),
          // The request can end after the dialog was closed (Escape, the close button): the router may have taken the
          // key meanwhile, so the state is read again.
          onSettled: () => {
            if (own.state === 'closing' || own.state === 'closed') {
              void loadPassword();
            }
          },
        },
      });

      own.setCleanup(() => unmount(app));
    },
  });
  // The title is set when the dialog opens; it follows the language while the dialog stays open.
  let first = true;
  const unsubscribe = translator.subscribe(() => {
    if (first) {
      first = false;

      return;
    }

    if (layer.isOpen) {
      layer.update({title: title()});
    }
  });

  try {
    const closed = await layer.closed;

    // Every close reads the key state again, with or without a result: a request still running when the dialog was
    // closed is read by `onSettled` when it ends.
    await loadPassword();

    return closed.result === true;
  } finally {
    unsubscribe();
  }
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

  const requested = status.settings.disk;

  try {
    const reply = await client.copies(context.signal);

    if (reply.ok) {
      copies = reply.value;
      copiesFor = requested;
      copiesStale = false;
      copiesProblem = null;
    } else if (reply.failure.code === 'no-disk') {
      copies = null;
    } else {
      copiesStale = true;
      copiesProblem = $translator.t('copies.error.list');
    }
  } catch {
    if (!context.signal.aborted) {
      copiesStale = true;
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
        previewCache[text] = answer;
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

// No disk means no backups, so clearing the disk turns the schedule off; choosing a disk again gives back the
// switch as it was.
function onDisk(uuid: string): void {
  if (uuid === '' && disk !== '') {
    enabledBeforeClear = enabled;
    enabled = false;
  } else if (uuid !== '' && disk === '' && enabledBeforeClear !== null) {
    enabled = enabledBeforeClear;
  }

  if (uuid !== '') {
    enabledBeforeClear = null;
  }

  disk = uuid;
  touched('disk');
}

function touched(field?: SettingsField): void {
  justSaved = false;

  if (field !== undefined && problems[field] !== undefined) {
    problems = {...problems, [field]: undefined};
  }
}

function forgetHeld(): void {
  held.weekday = null;
  held.day = null;
  held.custom = null;
}

// Keeps what the choice on screen holds before another one replaces it. A reading that is not in yet says nothing about
// a quick choice, and a Custom text is only kept when the user chose it or its reading is in.
function remember(): void {
  const readingIn = !previewPending || written !== null;

  if (choice === 'custom') {
    if (customLock || (!previewPending && !previewFailed)) {
      held.custom = cron;
    }
  } else if (readingIn && choice === 'weekly') {
    held.weekday = parts.weekday;
  } else if (readingIn && choice === 'monthly') {
    held.day = parts.day;
  }
}

function writeQuick(next: Exclude<QuickChoice, 'custom'>, from: Omit<QuickParts, 'choice'>): void {
  if (next === 'weekly') {
    held.weekday = from.weekday;
  } else if (next === 'monthly') {
    held.day = from.day;
  }

  cron = cronOf(next, from);
  written = {...from, choice: next};
  timeDraft = null;
  touched('cron');
  requestPreview(cron, 0);
}

function onCron(text: string): void {
  cron = text;
  written = null;
  customLock = true;
  timeDraft = null;
  touched('cron');
  requestPreview(text, PREVIEW_DEBOUNCE_MS);
}

function onChoice(next: QuickChoice): void {
  remember();

  if (next === 'custom') {
    customLock = true;

    // The text the user had in Custom comes back, unless the cron on screen is the saved one: that is the newer text.
    const saved = status?.settings.cron;
    const restore = held.custom;

    if (
      restore !== null && restore !== cron && (saved === undefined || normalizeCron(saved) !== normalizeCron(cron))
    ) {
      cron = restore;
      written = null;
      timeDraft = null;
      touched('cron');
      requestPreview(cron, 0);
    }

    return;
  }

  customLock = false;
  writeQuick(next, {...parts, weekday: held.weekday ?? parts.weekday, day: held.day ?? parts.day});
}

// `commit` is the user leaving the field (or Enter); typing alone comes without it. Every valid text writes the schedule
// at once, so Save follows the field, but the text stays as typed until the field is left.
function onTime(text: string, commit: boolean): void {
  const time = parseTime(text);

  if (time !== null && choice !== 'custom') {
    writeQuick(choice, {...parts, ...time});
  }

  timeDraft = commit && time !== null ? null : text;
  timeLeft = commit;
}

// Saves the settings, then the cloud settings when they changed. The cloud part is saved as it is, without a test
// ("Check connection" tests); when it is refused the settings stay saved and the cloud card says why.
async function save(): Promise<void> {
  if (!canSave) {
    return;
  }

  const run = runSave();

  pendingSave = run;
  await run;
}

async function runSave(): Promise<void> {
  saving = true;
  problems = {};
  cloudNotSaved = false;
  justSaved = false;

  try {
    if (dirty && keepValue !== null) {
      const reply = await client.saveSettings({enabled, cron, keepLocal: keepValue, disk, subfolder}, context.signal);

      if (!reply.ok) {
        const problem = describeSettingsFailure(reply.failure, $translator);

        problems = {[problem.field]: problem.text};

        return;
      }

      saveEpoch += 1;
      forgetHeld();
      // The saved values are the baseline from now on, before the next status says so.
      status = status === null ? status : {...status, settings: reply.value};
      adopt(reply.value);
      enabledBeforeClear = null;
    }

    if (cloudDirty && cloudCard !== null) {
      cloudNotSaved = (await cloudCard.save()) === 'refused';
    }

    justSaved = !cloudNotSaved;
    await refreshStatus();
    void loadCopies();
  } catch {
    if (!context.signal.aborted) {
      problems = {form: $translator.t('settings.error.unreachable')};
    }
  } finally {
    saving = false;
  }
}

// Puts every field of the tab back to the saved values.
function cancel(): void {
  const saved = status?.settings;

  if (saved === undefined) {
    return;
  }

  adopt(saved);

  const known = previewCache[saved.cron];

  if (known !== undefined) {
    preview = known;
    previewFor = saved.cron;
    previewFailed = false;
  }

  customLock = false;
  written = null;
  timeDraft = null;
  timeLeft = false;
  problems = {};
  justSaved = false;
  cloudNotSaved = false;
  enabledBeforeClear = null;
  forgetHeld();
  cloudCard?.cancel();
}

// The leave guard's question. A clean, idle tab leaves at once; otherwise the page opens its own three-way dialog.
// "Save and leave" saves and answers with whether the save left the form clean; an invalid form saves nothing, so the
// answer is false. "Leave" leaves. "Stay", Escape and any other close stay.
async function askToLeave(check: LeaveCheck): Promise<boolean> {
  if (!anyDirty && !saving) {
    return true;
  }

  // The check was dropped before the dialog could open: stay without showing it.
  if (check.signal.aborted) {
    return false;
  }

  const session = context.overlay.open<'save' | 'leave' | 'stay'>({
    kind: 'modal',
    title: $translator.t('leave.title'),
    mount: (target, own) => {
      const app = mount(LeaveDialog, {
        target,
        props: {
          translator,
          onAnswer: (answer) => own.close(answer, 'action'),
        },
      });

      own.setCleanup(() => unmount(app));
    },
  });
  // The host dropped this check (a newer leave attempt, or the page is being removed): the dialog answers nobody
  // anymore, so it closes as a stay.
  const closeAsStay = (): void => {
    session.close(undefined, 'api');
  };

  check.signal.addEventListener('abort', closeAsStay, {once: true});

  const closed = await session.closed;

  check.signal.removeEventListener('abort', closeAsStay);

  if (closed.result === 'leave') {
    return true;
  }

  if (closed.result !== 'save') {
    return false;
  }

  const running = pendingSave;

  if (saving && running !== null) {
    // A Save is already running: wait for it and then judge the form, instead of doing nothing visible while the
    // user stays.
    await running;
  } else {
    await save();
  }

  return !anyDirty;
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

// The tabs element has already moved by the time this runs; staying on Settings puts it back.
async function changeTab(event: CustomEvent<{value: string}>): Promise<void> {
  const element = event.currentTarget as MndwTabs;
  const next: Tab = event.detail.value === 'settings' ? 'settings' : 'copies';

  // The running Save would go on behind a tab that was reset; it ends first.
  if (saving) {
    element.value = tab;

    return;
  }

  if (next === 'copies' && tab === 'settings' && anyDirty) {
    const t = $translator.t;
    const leave = await context.overlay.confirm({
      title: t('cloud.leave-title'),
      message: t('cloud.leave-message'),
      confirmLabel: t('cloud.leave-confirm'),
      cancelLabel: t('action.cancel'),
    });

    if (!leave) {
      element.value = 'settings';

      return;
    }

    cancel();
  }

  cloudDirty = false;
  tab = next;
}

async function sendNow(): Promise<void> {
  sendProblem = null;

  try {
    const reply = await client.sendNow(context.signal);

    if (reply.ok) {
      startSendAsk();
    } else {
      sendProblem = describeCloudFailure(reply.failure, false, $translator).text;
    }
  } catch {
    if (!context.signal.aborted) {
      sendProblem = $translator.t('cloud.send.error');
    }

    return;
  }

  await refreshStatus();
}

// The card shows the answer itself; the page only keeps what it reads from the status in step with it.
async function checkCloud(input: CloudInput): Promise<Reply<CloudChecked>> {
  return await client.checkCloud(input, context.signal);
}

async function saveCloud(input: CloudInput): Promise<Reply<CloudSettings>> {
  // The status is read once, by the Save that called this.
  return await client.saveCloud(input, context.signal);
}

async function forgetCloud(): Promise<CloudSettings | 'failed' | null> {
  const t = $translator.t;
  const confirmed = await context.overlay.confirm({
    title: t('cloud.forget-title'),
    message: t('cloud.forget-message'),
    confirmLabel: t('cloud.forget-confirm'),
    cancelLabel: t('action.cancel'),
    danger: true,
  });

  if (!confirmed) {
    return null;
  }

  try {
    const reply = await client.forgetCloud(context.signal);

    if (!reply.ok) {
      return 'failed';
    }

    await refreshStatus();
    void loadCopies();

    return reply.value;
  } catch {
    return 'failed';
  }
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
  // The host asks the guard before the user leaves the page (menu, links, back/forward, logout) and reads it when
  // the tab closes; it removes the guard itself when the page ends.
  const removeGuard = context.navigation.guard({
    canLeave: askToLeave,
    canUnload: (): boolean => !anyDirty && !saving,
  });
  const refresh = context.timers.createRefreshLoop<Status>({
    load: askStatus,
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
    removeGuard();
    document.removeEventListener('visibilitychange', onVisible);
    refresh.stop();
    loop = null;

    if (previewTimer !== null) {
      clearTimeout(previewTimer);
    }

    previewAbort?.abort();

    if (sendAskedTimer !== null) {
      clearTimeout(sendAskedTimer);
    }
  };
});
</script>

<div
  class="page"
  data-testid="backup-page"
>
  <div class="head">
    <h1>{$translator.t('title')}</h1>
    {#if header !== null}
      {#snippet badge(focusable: boolean)}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <span
          class={[
            'mndw-badge',
            header.state === 'on' && 'mndw-badge--success',
            header.state === 'warning' && 'mndw-badge--warning',
            header.state === 'error' && 'mndw-badge--danger',
          ]}
          role="status"
          tabindex={focusable ? 0 : undefined}
          data-testid="header-status"
          data-state={header.state}
          data-reason={header.reason ?? ''}
        >{$translator.t(`status.${header.state}`)}</span>
      {/snippet}
      <!-- Only "Runs on schedule" has something to say: when the next backup is. Off has nothing planned, Error says why. -->
      {#if header.state === 'on' && nextText !== null}
        <mndw-tooltip
          text={nextText}
          placement="bottom"
          data-testid="header-tooltip"
        >{@render badge(true)}</mndw-tooltip>
      {:else}
        {@render badge(false)}
      {/if}
      {#if header.reason !== null}
        <span
          class="reason"
          data-testid="header-reason"
        >{$translator.t(`status.reason.${header.reason}`)}</span>
      {/if}
    {/if}
  </div>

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
    onmndwtabchange={(event: CustomEvent<{value: string}>) => void changeTab(event)}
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
            sendBlocker={sendOff}
            {sendProblem}
            i18n={$translator}
            onRun={() => void runNow()}
            onSend={() => void sendNow()}
            onOpenSettings={() => (tab = 'settings')}
          />

          {#if copies !== null && copiesFor === status.settings.disk && status.settings.disk !== ''}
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
          <PasswordCard
            {password}
            i18n={$translator}
            onChange={changeKey}
          />

          {#if availability.kind === 'ready' && status !== null}
            {#if noDisk}
              <p
                class="hint"
                data-testid="no-disk-note"
              >
                {$translator.t('settings.no-disk')}
              </p>
            {/if}

            <DestinationCard
              {disks}
              {disk}
              savedDisk={status.settings.disk}
              {subfolder}
              {disksError}
              diskProblem={problems.disk ?? null}
              subfolderProblem={problems.subfolder ?? subfolderProblem}
              {keepText}
              keepProblem={keepValue === null
              ? $translator.t('settings.error.bad-keep-local')
              : (problems.keepLocal ?? null)}
              i18n={$translator}
              onDisk={(uuid) => {
                onDisk(uuid);
              }}
              onSubfolder={(value) => {
                subfolder = value;
                touched('subfolder');
              }}
              onKeep={(text) => {
                keepText = text;
                touched('keepLocal');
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
              {timeInvalid}
              {timeDraft}
              cronProblem={problems.cron ?? null}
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
            />

            <CloudCard
              bind:this={cloudCard}
              settings={status.cloud.settings}
              i18n={$translator}
              scheduleOn={enabled}
              inactive={noDisk}
              onSave={saveCloud}
              onCheck={checkCloud}
              onForget={forgetCloud}
              locked={saving}
              bind:dirty={cloudDirty}
              bind:occupied={cloudBusy}
            />

            {#if barShown}
              <div
                class="bar"
                data-testid="settings-bar"
              >
                <mndw-button
                  variant="primary"
                  data-testid="save"
                  disabled={!canSave}
                  onclick={() => void save()}
                >{$translator.t('settings.save')}</mndw-button>
                <mndw-button
                  variant="secondary"
                  data-testid="cancel"
                  disabled={!anyDirty || saving || cloudBusy}
                  onclick={cancel}
                >{$translator.t('action.cancel')}</mndw-button>
                {#if saving}
                  <span class="hint">{$translator.t('settings.saving')}</span>
                {:else if cloudNotSaved && cloudDirty}
                  <span
                    class="problem"
                    role="alert"
                    data-testid="cloud-not-saved"
                  >{$translator.t('settings.cloud-not-saved')}</span>
                {:else if justSaved && !anyDirty}
                  <span
                    class="hint"
                    role="status"
                    data-testid="saved"
                  >{$translator.t('settings.saved')}</span>
                {:else if anyDirty}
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
          {/if}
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
  max-width: 56rem;
  min-width: 0;
  margin: 0 auto;
  padding: var(--mndw-space-4);
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.head {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-1) var(--mndw-space-3);
  align-items: center;
}

/* The badge takes focus only when it carries the tooltip, so the keyboard reaches the next backup's time. */
span[tabindex]:focus-visible {
  outline: var(--mndw-focus-w) solid var(--mndw-focus-ring);
  outline-offset: 2px;
}

.reason {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

h1 {
  margin: 0;
  font: var(--mndw-type-heading-1);
}

/* The panel element pads its content on every side; the cards would sit inside the title's edge, and a narrow tile
   would lose that width twice. The cards carry their own padding. */
mndw-tab-panel {
  padding: 0;
}

/* A grid column is as wide as its widest item by default. The disk picker shows a long line, and that line would make
   every card in the tab wider than a phone; the columns shrink to the tab instead. */
.panel {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-4);
  padding-top: var(--mndw-space-4);
}

/* Stuck to the bottom of the content area, which is the page's scroller, so Save and Cancel stay in reach. It sits
   last in the panel: at the end of the scroll it rests below the last card and covers nothing. */
.bar {
  position: sticky;
  /* The scroller pads its content by the host's content inset, and a sticky box stops at the content edge; the
     negative offset brings the bar to the scroller's own edge. */
  bottom: calc(-1 * var(--mndw-content-inset, 1rem));
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-3);
  align-items: center;
  padding: var(--mndw-space-3) var(--mndw-space-4);
  border: var(--mndw-border-w) solid var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  background: var(--mndw-surface-raised);
  box-shadow: var(--mndw-shadow-2);
}

/* One rhythm for every card: a little room under the heading, and around a switch that turns a feature on. The heading
   is the first child of each card. */
.page :global(.mndw-card > :first-child) {
  margin-bottom: var(--mndw-space-1);
}

.page :global(.mndw-card > mndw-switch) {
  margin-block: var(--mndw-space-1);
}

/* A field focused with the keyboard must not end under the bar. */
.panel :global(mndw-input),
.panel :global(mndw-select),
.panel :global(mndw-switch),
.panel :global(mndw-checkbox),
.panel :global(mndw-radio-group),
.panel :global(mndw-segmented),
.panel :global(mndw-button) {
  scroll-margin-bottom: 6rem;
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}
</style>
