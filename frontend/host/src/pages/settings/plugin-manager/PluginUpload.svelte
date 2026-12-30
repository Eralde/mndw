<script lang="ts">
import {composedContains, deepActiveElement} from '@mndw/ui';
import {onDestroy, tick} from 'svelte';

import {MgmtError, type UploadResult, classifyMutationFailure, messageForError} from '../../../services/mgmt-client.js';
import {getPluginListPresentation} from '../../../services/plugin-catalog.service.js';
import {getUploadLimitBytes, getUploadLimitLabel} from '../../../services/upload-limit.js';
import {getHostServices} from '../../../host-services-context.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import InstallVersionWarnings from './InstallVersionWarnings.svelte';
import {openApprovalModal} from './approval-modal.js';
import {decisionArgs} from './decision-args.js';
import {type UploadTargetMismatch, validateExampleUploadTarget} from './upload-target.js';

type UploadStatus = 'idle' | 'uploading' | 'busy' | 'success';
type ApprovalDecision = 'approve' | 'deny' | undefined;

const PLUGIN_INSTALL_TOAST_KEY = 'settings.plugin-manager.install';
const PLUGIN_APPROVAL_TOAST_KEY = 'settings.plugin-manager.approval';

interface ApprovalOutcome {
  decision: ApprovalDecision;
  aborted: boolean;
}

interface Props {
  uploadFile: (file: File) => Promise<UploadResult>;
  onInstalled: () => void;
  /** `update` is the staged update digest; `install` is the uploaded first-install digest. */
  onApprove: (name: string, update?: string, install?: string) => Promise<boolean>;
  onDeny: (name: string, update?: string, install?: string) => Promise<boolean>;
  onDismiss: () => void;
  /** Called with the plugin's name once an upload (or its approval) succeeded. */
  onUploaded?: (name: string) => void;
  /** Told when an upload or install starts and when it ends, so a neighbor that starts installs can wait. */
  onBusyChange?: (busy: boolean) => void;
  backendTarget?: string;
  /** Runs when a file was chosen, before it is checked or sent: the page closes "Add plugin" there. */
  onFileChosen?: () => Promise<void>;
  /** Told when a chosen file is on its way, from the first byte to the end of its approval. */
  onFileBusyChange?: (busy: boolean) => void;
  /** The connection broke while a file was sent: the file may have arrived, so the page reads its list again. */
  onConnectionLost?: () => void;
  /** An install from outside is running: choosing another file would be dropped, so its button is off. */
  chooseDisabled?: boolean;
  /** Where focus goes when the line that held it goes away: the button that opens "Add plugin". */
  focusAnchor?: () => HTMLElement | undefined;
  openApproval?: (
    entry: PluginListEntry,
    signal?: AbortSignal,
  ) => Promise<'approve' | 'deny' | undefined>;
}

let {
  uploadFile,
  onInstalled,
  onApprove,
  onDeny,
  onDismiss,
  onUploaded = () => {},
  onBusyChange = () => {},
  backendTarget,
  onFileChosen = () => Promise.resolve(),
  onFileBusyChange = () => {},
  onConnectionLost = () => {},
  chooseDisabled = false,
  focusAnchor = () => undefined,
  openApproval: providedOpenApproval,
}: Props = $props();
const services = getHostServices();
const toast = services.toast;
const hostT = services.locale.hostT;

function openApproval(
  entry: PluginListEntry,
  signal?: AbortSignal,
): Promise<'approve' | 'deny' | undefined> {
  if (providedOpenApproval) {
    return providedOpenApproval(entry, signal);
  }

  return openApprovalModal(services, entry, signal);
}

function formatError(error: unknown): string {
  return messageForError(error, hostT, () => getUploadLimitLabel(hostT));
}

/** The list's translated name, as the installed list shows it, in the language active when the toast appears. */
function pluginLabel(entry: PluginListEntry): string {
  return getPluginListPresentation(entry, services.locale.getLocale()).label;
}

let status = $state<UploadStatus>('idle');
// An install started from outside shows its own progress and errors where the person clicked; this line stays quiet.
let callerOwnsStatus = $state(false);
// The file that is on its way or that was refused: its name leads the progress line and the error line.
let fileName = $state('');
// A chosen file is being taken: the page closes its dialog and the old line leaves before the file is checked.
let taking = false;
let error = $state('');
let installedEntry = $state<PluginListEntry | null>(null);
let approvalController: AbortController | undefined;
let destroyed = false;
let root: HTMLElement | undefined = $state();
let input: HTMLInputElement | undefined = $state();
let chooseAnother: HTMLElement | undefined = $state();

$effect(() => {
  onBusyChange(status === 'uploading' || status === 'busy');
});

$effect(() => {
  onFileBusyChange(!callerOwnsStatus && (status === 'uploading' || status === 'busy'));
});

onDestroy(() => {
  destroyed = true;

  approvalController?.abort();
});

function validate(file: File): string | undefined {
  if (!file.name.toLowerCase().endsWith('.zip')) {
    return hostT('settings.plugin-manager.choose-zip');
  }

  if (file.size === 0) {
    return hostT('settings.plugin-manager.empty-zip');
  }

  // Until the daemon has reported its limit there is nothing to check against; the daemon still answers 413.
  const limit = getUploadLimitBytes();

  if (limit !== undefined && file.size > limit) {
    return hostT(
      'settings.plugin-manager.zip-too-large',
      {
        limit: getUploadLimitLabel(hostT),
      },
    );
  }
}

function uploadTargetMessage(mismatch: UploadTargetMismatch): string {
  return hostT(
    'settings.plugin-manager.upload-target-mismatch',
    {
      archiveTarget: mismatch.archiveTarget,
      deviceTarget: mismatch.deviceTarget,
    },
  );
}

function validationErrorFor(file: File): string | undefined {
  const fileError = validate(file);

  if (fileError) {
    return fileError;
  }

  const targetMismatch = validateExampleUploadTarget(file.name, backendTarget);

  if (targetMismatch !== undefined) {
    return uploadTargetMessage(targetMismatch);
  }
}

// The file name stands in its own isolated run: a direction character inside it must not turn the sentence around.
const NAME_MARK = '\uE000';

function aroundName(key: string, params: Record<string, string> = {}): {before: string; after: string} {
  const [before = '', after = ''] = hostT(key, {...params, filename: NAME_MARK}).split(NAME_MARK);

  return {before, after};
}

const progressLine = $derived(aroundName('settings.plugin-manager.upload-progress'));
const errorLine = $derived(aroundName('settings.plugin-manager.upload-error', {error}));

function showError(message: string): void {
  error = message;
  status = 'idle';
}

function markInstalled(entry: PluginListEntry): void {
  installedEntry = entry;

  toast.success(
    hostT(
      'settings.plugin-manager.installed-success',
      {
        label: pluginLabel(entry),
      },
    ),
    {key: PLUGIN_INSTALL_TOAST_KEY},
  );

  status = 'success';

  onInstalled();
  onUploaded(entry.name);
}

async function requestApproval(
  entry: PluginListEntry,
): Promise<ApprovalOutcome> {
  const controller = new AbortController();
  const opener = deepActiveElement();

  approvalController = controller;

  try {
    const decision = await openApproval(entry, controller.signal);

    return {
      decision,
      aborted: controller.signal.aborted,
    };
  } finally {
    if (approvalController === controller) {
      approvalController = undefined;
    }

    if (!destroyed) {
      restoreFocusAfterApproval(opener);
    }
  }
}

/**
 * The dialog hands focus back to nobody (it does not scroll to its opener, which may be a plugin row far from the
 * button). Whatever held focus before keeps it without scrolling; when that is gone, the button that opens "Add
 * plugin" takes it, so focus never falls to the page body.
 */
function restoreFocusAfterApproval(opener: Element | null): void {
  const active = deepActiveElement();

  if (active !== null && active !== document.body) {
    return;
  }

  if (opener instanceof HTMLElement && opener !== document.body && opener.isConnected) {
    opener.focus({preventScroll: true});

    return;
  }

  focusAnchor()?.focus({preventScroll: true});
}

async function resolvePending(
  entry: PluginListEntry,
  decision: ApprovalDecision,
  installDigest?: string,
): Promise<void> {
  if (destroyed) {
    return;
  }

  if (decision === 'approve') {
    const approved = await onApprove(...decisionArgs(entry.name, entry.pendingUpdate?.digest, installDigest));

    if (destroyed) {
      return;
    }

    if (!approved) {
      status = 'idle';

      return;
    }

    toast.success(
      hostT(
        entry.pendingUpdate === undefined
          ? 'settings.plugin-manager.approved-success'
          : 'settings.plugin-manager.updated-success',
        {
          label: pluginLabel(entry),
          version: entry.pendingUpdate?.version,
        },
      ),
      {key: PLUGIN_APPROVAL_TOAST_KEY},
    );

    status = 'success';

    onUploaded(entry.name);
  } else if (decision === 'deny') {
    await onDeny(...decisionArgs(entry.name, entry.pendingUpdate?.digest, installDigest));

    if (destroyed) {
      return;
    }

    status = 'idle';
  } else {
    if (destroyed) {
      return;
    }

    onDismiss();

    status = 'idle';
  }
}

/** What an install started from outside reports back: the error text when it failed, nothing otherwise. */
interface InstallOutcome {
  error?: string;
}

function fail(message: string): InstallOutcome {
  if (callerOwnsStatus) {
    status = 'idle';

    return {error: message};
  }

  showError(message);

  return {};
}

/** Runs an install that answers like an upload and carries it through the approval dialog. */
async function runInstall(
  start: () => Promise<UploadResult>,
  fromCaller: boolean,
  describe: (caught: unknown) => string = formatError,
): Promise<InstallOutcome> {
  if (status === 'uploading' || status === 'busy') {
    return {};
  }

  // An install from outside leaves a refused file's line alone: it stays until closed or another file is chosen.
  if (!fromCaller) {
    error = '';
  }

  callerOwnsStatus = fromCaller;
  status = 'uploading';

  let result: UploadResult;

  try {
    result = await start();
  } catch (caught) {
    return destroyed ? {} : fail(describe(caught));
  }

  if (destroyed) {
    return {};
  }

  if (result.status === 'installed') {
    markInstalled(result.entry);

    return {};
  }

  const installDigest = result.entry.installDigest;
  status = 'busy';

  let approval: ApprovalOutcome;

  try {
    approval = await requestApproval(result.entry);
  } catch (caught) {
    return destroyed ? {} : fail(formatError(caught));
  }

  if (destroyed || approval.aborted) {
    return {};
  }

  await resolvePending(result.entry, approval.decision, installDigest);

  return {};
}

/** What the person reads when a file was refused: the daemon's answers for a name that is taken or a broken link. */
function describeFileError(caught: unknown): string {
  if (caught instanceof MgmtError && caught.code === 'CONFLICT') {
    return hostT('settings.plugin-manager.upload-name-taken');
  }

  // The file may have arrived before the link broke: the list tells, so it is read again.
  if (classifyMutationFailure(caught) === 'ambiguous') {
    onConnectionLost();

    return hostT('settings.plugin-manager.upload-connection-lost');
  }

  return formatError(caught);
}

function lineHoldsFocus(): boolean {
  const active = deepActiveElement();

  return active !== null && root !== undefined && composedContains(root, active);
}

async function upload(file: File): Promise<void> {
  if (isBusy()) {
    return;
  }

  // A file chosen while this one is still being taken (the dialog closing, an old line leaving) is ignored too.
  taking = true;

  try {
    await onFileChosen();

    // The error line is about to give way to the progress line: its button must not take focus with it.
    if (lineHoldsFocus()) {
      focusAnchor()?.focus({preventScroll: true});
    }

    // The old line goes first and is drawn without the file: a refusal that comes again is a new alert, and focus
    // reaches its button again.
    if (error !== '') {
      error = '';

      await tick();
    }

    if (destroyed) {
      return;
    }

    fileName = file.name;

    const validationError = validationErrorFor(file);

    if (validationError) {
      showError(validationError);

      return;
    }

    // `runInstall` sets its status before it first waits, so the guard above takes over from `taking` at once.
    const running = runInstall(() => uploadFile(file), false, describeFileError);

    taking = false;

    await running;
  } finally {
    taking = false;
  }
}

/**
 * Installs from outside the file choice, such as the catalog, with the same approval flow as an upload. The caller shows
 * the progress and the error that comes back.
 */
export function install(start: () => Promise<UploadResult>): Promise<InstallOutcome> {
  return runInstall(start, true);
}

function onChosen(event: Event): void {
  const target = event.currentTarget as HTMLInputElement;
  const file = target.files?.[0];

  // The same file can be chosen again after it failed: the input must not remember it.
  target.value = '';

  if (file) {
    void upload(file);
  }
}

/** Opens the browser's file dialog. A cancelled choice changes nothing. */
export function chooseFile(): void {
  input?.click();
}

/** True while an upload or its approval is in flight; a further file would be ignored. */
export function isBusy(): boolean {
  return taking || status === 'uploading' || status === 'busy';
}

function dismissError(): void {
  focusAnchor()?.focus({preventScroll: true});

  // Only the line goes: `status` may belong to an install from outside that is still running.
  error = '';
}

// The error appears while the person may have moved on: focus goes to its action only from the places the flow itself
// left it, so a person who is typing elsewhere is not interrupted.
$effect(() => {
  if (error === '' || chooseAnother === undefined) {
    return;
  }

  const active = deepActiveElement();
  const anchor = focusAnchor();

  // A control inside a button's shadow root is the active one when the button holds focus.
  if (active === null || active === document.body || (anchor !== undefined && composedContains(anchor, active))) {
    void tick().then(() => (chooseAnother as HTMLElement | undefined)?.focus());
  }
});
</script>

<div
  class="mndw-upload"
  bind:this={root}
>
  <input
    bind:this={input}
    class="mndw-upload__input"
    type="file"
    accept=".zip"
    tabindex="-1"
    aria-hidden="true"
    onchange={onChosen}
  />

  {#if status === 'uploading' && !callerOwnsStatus}
    <p
      class="mndw-upload__status"
      role="status"
    >
      <mndw-spinner
        class="mndw-upload__spinner"
        aria-hidden="true"
      ></mndw-spinner>
      {progressLine.before}<bdi>{fileName}</bdi>{progressLine.after}
    </p>
  {:else if error !== ''}
    <div class="mndw-alert mndw-alert--danger mndw-upload__error">
      <span role="alert">{errorLine.before}<bdi>{fileName}</bdi>{errorLine.after}</span>
      <mndw-button
        bind:this={chooseAnother}
        variant="secondary"
        disabled={chooseDisabled}
        onclick={chooseFile}
      >
        {hostT('settings.plugin-manager.choose-another-file')}
      </mndw-button>
      <mndw-button
        variant="ghost"
        onclick={dismissError}
      >
        {hostT('settings.plugin-manager.dismiss')}
      </mndw-button>
    </div>
  {/if}

  {#if status === 'success' && installedEntry}
    <InstallVersionWarnings lock={installedEntry.lock} />
  {/if}
</div>

<style>
/* Its lines are items of the page's own grid, so a line that is not shown leaves no gap behind. */
.mndw-upload {
  display: contents;
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

/* The browser's own control: the visible one is the button that calls `chooseFile`. */
.mndw-upload__input {
  display: none;
}

/* The line says what the spinner would: its own word stays out of the picture and out of the speech. */
.mndw-upload__spinner::part(label) {
  display: none;
}

.mndw-upload__status {
  display: flex;
  align-items: center;
  gap: var(--mndw-space-2);
  margin: 0;
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

/* Layout only. `.mndw-alert--danger` owns the box and the severity colors. */
.mndw-upload__error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2);
  font: var(--mndw-type-body);
}

/* A file name has no break opportunity. */
.mndw-upload__error > span {
  min-width: 0;
  overflow-wrap: anywhere;
}
</style>
