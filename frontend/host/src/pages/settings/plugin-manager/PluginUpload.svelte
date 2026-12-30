<script lang="ts">
import {type MndwAccordionItem, type MndwAccordionToggleDetail, type MndwDropzone, deepActiveElement} from '@mndw/ui';
import {onDestroy, tick} from 'svelte';

import {type UploadResult, messageForError} from '../../../services/mgmt-client.js';
import {getPluginListPresentation} from '../../../services/plugin-catalog.service.js';
import {getUploadLimitBytes, getUploadLimitLabel} from '../../../services/upload-limit.js';
import {getHostServices} from '../../../host-services-context.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import InstallVersionWarnings from './InstallVersionWarnings.svelte';
import {openApprovalModal} from './approval-modal.js';
import {decisionArgs} from './decision-args.js';
import {readPluginUploadOpen, writePluginUploadOpen} from './plugin-upload-state.js';
import {type UploadTargetMismatch, validateExampleUploadTarget} from './upload-target.js';

type UploadStatus = 'idle' | 'uploading' | 'busy' | 'success' | 'error';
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
// An install started from outside shows its own progress and errors where the person clicked; this area stays quiet.
let callerOwnsStatus = $state(false);
// Expanded by default, whatever the number of installed plugins; only an explicit collapse changes that.
let rememberedOpen = readPluginUploadOpen();
let open = $state(rememberedOpen);
let uploadItem: MndwAccordionItem | undefined = $state();
let dropzone: MndwDropzone | undefined = $state();
let error = $state('');
let installedEntry = $state<PluginListEntry | null>(null);
let approvalController: AbortController | undefined;
let destroyed = false;

$effect(() => {
  onBusyChange(status === 'uploading' || status === 'busy');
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
      filename: mismatch.filename,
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

function showError(message: string): void {
  error = message;
  status = 'error';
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

  restoreUploadOpen();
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
 * dropzone). Whatever held focus before keeps it without scrolling; when that is gone, the upload block's trigger
 * takes it, so focus never falls to the page body.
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

  uploadItem?.focus({preventScroll: true});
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

      restoreUploadOpen();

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

    restoreUploadOpen();
    onUploaded(entry.name);
  } else if (decision === 'deny') {
    await onDeny(...decisionArgs(entry.name, entry.pendingUpdate?.digest, installDigest));

    if (destroyed) {
      return;
    }

    status = 'idle';

    restoreUploadOpen();
  } else {
    if (destroyed) {
      return;
    }

    onDismiss();

    status = 'idle';

    restoreUploadOpen();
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
async function runInstall(start: () => Promise<UploadResult>, fromCaller: boolean): Promise<InstallOutcome> {
  if (status === 'uploading' || status === 'busy') {
    return {};
  }

  error = '';
  callerOwnsStatus = fromCaller;
  status = 'uploading';

  let result: UploadResult;

  try {
    result = await start();
  } catch (caught) {
    return destroyed ? {} : fail(formatError(caught));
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

async function upload(file: File): Promise<void> {
  if (status === 'uploading' || status === 'busy') {
    return;
  }

  const validationError = validationErrorFor(file);

  if (validationError) {
    showError(validationError);

    return;
  }

  await runInstall(() => uploadFile(file), false);
}

/**
 * Installs from outside the dropzone, such as the catalog, with the same approval flow as an upload. The caller shows
 * the progress and the error that comes back.
 */
export function install(start: () => Promise<UploadResult>): Promise<InstallOutcome> {
  return runInstall(start, true);
}

function onFiles(event: Event): void {
  const file = (event.currentTarget as MndwDropzone).files[0];

  if (file) {
    void upload(file);
  }
}

/** Upload a file that was dropped on the plugin list area instead of on the dropzone. */
export function submit(file: File): void {
  // A collapsed zone opens first, so the dropzone is on screen with the upload's status and errors.
  // This reveal is not the user's choice: the remembered value is left untouched.
  open = true;
  void upload(file);
}

/** Opens the block from the empty-state action without starting an upload or storing the reveal. */
export async function reveal(): Promise<void> {
  open = true;

  await tick();
  dropzone?.focus();
}

/** True while the dropzone is on screen, so it is the visible drop target. */
export function isOpen(): boolean {
  return open;
}

/** True while an upload or its approval is in flight; a further file would be ignored. */
export function isBusy(): boolean {
  return status === 'uploading' || status === 'busy';
}

function focusIsInsideUploadPanel(): boolean {
  let active: Element | null = document.activeElement;

  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }

  if (active === null) {
    return false;
  }

  return active === dropzone
    || dropzone?.contains(active) === true
    || dropzone?.shadowRoot?.contains(active) === true;
}

/**
 * Returning to a remembered collapse is not a new choice, so it does not write the stored value.
 * Move focus to the trigger first when the panel held it, or it would fall to the page body as the panel hides.
 */
function collapseUpload(): void {
  const moveFocus = focusIsInsideUploadPanel();

  open = false;

  if (moveFocus) {
    uploadItem?.focus();
  }
}

/** After an upload flow that may have opened the block, show the user's own open or collapsed state. */
function restoreUploadOpen(): void {
  if (rememberedOpen) {
    open = true;

    return;
  }

  collapseUpload();
}

/**
 * The only place that writes the remembered choice: the item reports user toggles with `mndwaccordiontoggle`,
 * which does not fire for the programmatic reveal and collapse below.
 */
function onUploadToggle(event: Event): void {
  const next = (event as CustomEvent<MndwAccordionToggleDetail>).detail.open;

  rememberedOpen = next;
  open = next;

  writePluginUploadOpen(next);
}
</script>

<div class="mndw-upload">
  <mndw-accordion>
    <mndw-accordion-item
      bind:this={uploadItem}
      open={open}
      heading-level={3}
      onmndwaccordiontoggle={onUploadToggle}
    >
      <span slot="title">
        <mndw-icon name="upload"></mndw-icon>
        {hostT('settings.plugin-manager.upload-open')}
      </span>

      <div class="mndw-upload__panel">
        <mndw-dropzone
          id="mndw-plugin-upload"
          bind:this={dropzone}
          accept=".zip"
          heading={hostT('settings.plugin-manager.upload-title')}
          hint={hostT('settings.plugin-manager.upload-hint')}
          browse={hostT('settings.plugin-manager.upload-browse')}
          disabled={status === 'uploading' || status === 'busy'}
          onchange={onFiles}
        ></mndw-dropzone>
      </div>
    </mndw-accordion-item>
  </mndw-accordion>

  {#if status === 'uploading'}
    {#if !callerOwnsStatus}
      <mndw-spinner
        class="mndw-upload__status"
        label={hostT('settings.plugin-manager.uploading')}
      ></mndw-spinner>
    {/if}
  {:else if status === 'busy' && !callerOwnsStatus}
    <p
      class="mndw-upload__status"
      role="status"
    >
      {hostT('settings.plugin-manager.waiting-approval')}
    </p>
  {:else if status === 'success'}
    {#if installedEntry}
      <InstallVersionWarnings lock={installedEntry.lock} />
    {/if}
  {:else if status === 'error'}
    <div
      class="mndw-alert mndw-alert--danger"
      role="alert"
    >
      {error}
    </div>
  {/if}
</div>

<style>
.mndw-upload {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-2);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.mndw-upload__panel {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-2);
}

.mndw-upload__status {
  margin: 0;
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

/* Error text can carry a plugin or file name, which has no break opportunity. */
.mndw-upload > .mndw-alert {
  overflow-wrap: anywhere;
}
</style>
