<script lang="ts">
import {PERSISTENT_RCI_CAPABILITIES, type PluginCapability, isPersistentRciCapability} from '@mndw/sdk-internal';
import type {MndwAccordionItem, MndwAccordionToggleDetail, MndwBeforeChangeEvent, MndwCheckbox} from '@mndw/ui';
import {normalizeFormatterLocale} from '@mndw/sdk-internal/i18n-format';
import {tick} from 'svelte';
import {appState} from '../../../state/app.svelte.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import type {PluginActivationBlocker} from '../../../runtime/mgmt-list-schema.js';
import {isDeviceConditionBlocker} from '../../../runtime/device-condition.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {HOST_PATHS} from '../../../router/host-routes.js';
import {
  type PluginRowModel,
  backendStopDetails,
  declaresHistory,
  declaresRemoveScript,
  isQuietStatus,
  serviceBackendNotRunning,
} from './plugin-row-model.js';
import RowNotice from './RowNotice.svelte';
import {formatSize} from './format-size.js';
import {runtimeStateLabel} from './runtime-state-label.js';
import {reasonsText, reviewReasons} from './update-all.js';

interface Props {
  model: PluginRowModel;
  expanded: boolean;
  confirming: boolean;
  deletePackageNames?: string[];
  deletePackagesLoading?: boolean;
  deletePackagesLoadFailed?: boolean;
  /** True for a moment after the plugin's update landed, so the operator sees which row changed. */
  highlighted?: boolean;
  /** The phone layout: the update button stands in the line that names the version, not in the header. */
  compact?: boolean;
  /** The blue button: nothing else on the page updates plugins, so this one is the page's main action. */
  updateIsPrimary?: boolean;
  capabilityVisible: boolean;
  capabilityAvailable: boolean;
  onExpandedChange: (open: boolean) => void;
  onEnable: (name: string) => void;
  onDisable: (name: string) => void;
  onCapabilityChange: (name: string, capability: PluginCapability, enabled: boolean) => void;
  onRestart: (name: string) => void;
  onDelete: (
    name: string,
    deleteData: boolean,
    deletePackages: boolean,
    packages: string[],
    deleteHistory: boolean,
  ) => void;
  onRequestConfirm: (name: string) => void;
  onCancelConfirm: () => void;
  onRefresh: () => void;
  onKeepNotice: (name: string) => void;
  onRetry: (name: string) => void;
  /** Stages the repository's version and runs the update dialog; resolves when it is over. */
  onUpdate: (name: string, version: string) => Promise<{error?: string}>;
  /** True while an upload or another install runs. */
  installBusy?: boolean;
  /** Opens the approval dialog for the plugin's first install or its staged update. */
  onReview?: (name: string) => void;
}

const SOURCE_TAG_KEYS: Record<PluginListEntry['source'], string> = {
  builtin: 'settings.plugin-manager.builtin',
  registry: 'settings.plugin-manager.from-repository',
  upload: 'settings.plugin-manager.uploaded',
};

function capabilityLabel(capability: PluginCapability): string {
  return capability.endsWith(':write')
    ? hostT('settings.plugin-manager.persistent-rci-write')
    : hostT('settings.plugin-manager.persistent-rci-read');
}

function blockerText(blocker: PluginActivationBlocker): string {
  if (blocker.reason === 'not-granted') {
    return hostT(
      'settings.plugin-manager.blocker-not-granted',
      {
        capability: isPersistentRciCapability(blocker.capability)
          ? capabilityLabel(blocker.capability)
          : blocker.capability,
      },
    );
  }

  switch (blocker.prerequisite) {
    case 'router-mode':
      return hostT('settings.plugin-manager.blocker-router-mode');
    case 'mws-component':
      return hostT('settings.plugin-manager.blocker-mws-component');
    case 'device-mode':
      return hostT('settings.plugin-manager.blocker-device-mode');
    default:
      return hostT('settings.plugin-manager.blocker-controller-token');
  }
}

let {
  model,
  expanded,
  confirming,
  highlighted = false,
  compact = false,
  updateIsPrimary = false,
  deletePackageNames = [],
  deletePackagesLoading = false,
  deletePackagesLoadFailed = false,
  capabilityVisible,
  capabilityAvailable,
  onExpandedChange,
  onEnable,
  onDisable,
  onCapabilityChange,
  onRestart,
  onDelete,
  onRequestConfirm,
  onCancelConfirm,
  onRefresh,
  onKeepNotice,
  onRetry,
  onUpdate,
  installBusy = false,
  onReview = () => {},
}: Props = $props();

const item = $derived(model.item);
const row = $derived(model.row);
// A plugin that waits for its first approval has no switch, no update and no delete: its decision is the whole row.
const waitingFirst = $derived(item.approval === 'pending');
const serviceBackend = $derived(item.review?.kind === 'service');
const backendNotRunning = $derived(serviceBackendNotRunning(item));
const stopDetails = $derived(backendStopDetails(item, model.statusKind === 'error' ? model.statusReason : undefined));
const nextAttemptTime = $derived.by(() => {
  const at = stopDetails?.nextAttemptAt;

  if (at === undefined) {
    return undefined;
  }

  return new Intl.DateTimeFormat(
    normalizeFormatterLocale(appState.locale),
    {
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    },
  ).format(at);
});
const canManage = $derived(item.source !== 'builtin' && !waitingFirst);
const canRestart = $derived(
  canManage && item.review?.kind === 'service'
    && (item.runtime?.state === 'ready' || item.runtime?.state === 'starting' || item.runtime?.state === 'unavailable'),
);

// The host's own view of the token (rejected / missing) replaces the daemon's generic "unavailable", so it is said once.
const waitingFor = $derived.by(() => {
  const reasons = model.blockers
    .filter((blocker) => !isDeviceConditionBlocker(blocker))
    .filter((blocker) => model.tokenIssue === undefined || blocker.reason !== 'prerequisite-unavailable')
    .map(blockerText);

  if (model.tokenIssue !== undefined) {
    reasons.push(hostT(`settings.plugin-manager.blocker-controller-token-${model.tokenIssue}`));
  }

  return reasons.join('; ');
});
// What the device lacks, said once: the daemon reports each part it knows to be missing.
const unavailableFor = $derived(
  model.blockers.filter(isDeviceConditionBlocker).map(blockerText)
    .join('; '),
);
const statusLabel = $derived.by(() => {
  switch (model.statusKind) {
    case 'disabled':
      return item.runtime?.state === 'disabled'
        ? runtimeStateLabel('disabled')
        : hostT('settings.plugin-manager.status-disabled');
    case 'unavailable':
      return hostT('settings.plugin-manager.status-unavailable', {reasons: unavailableFor});
    case 'running':
      return hostT('settings.plugin-manager.status-running');
    case 'enabled':
      return hostT('settings.plugin-manager.status-enabled');
    case 'starting':
      return hostT('settings.plugin-manager.status-starting');
    case 'waiting':
      return hostT('settings.plugin-manager.waiting-for', {reasons: waitingFor});
    case 'maintenance':
      return runtimeStateLabel('maintenance');
    case 'blocked':
      return runtimeStateLabel('blocked');
    case 'not-approved':
      return runtimeStateLabel('not-approved');
    case 'capacity':
      return runtimeStateLabel('unavailable', 'capacity');
    case 'restarting':
      return runtimeStateLabel('unavailable', 'backoff');
    case 'incompatible':
      return runtimeStateLabel('incompatible');
    case 'error':
      return model.statusReason === undefined
        ? hostT('settings.plugin-manager.status-failed')
        : hostT('settings.plugin-manager.status-error', {reason: model.statusReason});
    case 'stopped':
      return hostT('settings.plugin-manager.status-stopped');
  }
});
// The closed row tells its state only when something is wrong or unusual; an ordinary "on" or "off" is the switch.
const showStatusLine = $derived(!isQuietStatus(model.statusKind));
// The offered version is the button's; the staged one is the decision's. The same version needs only the decision.
const showUpdateButton = $derived(
  model.updateVersion !== undefined && model.updateVersion !== item.pendingUpdate?.version,
);
// A staged update waits for the operator's decision, and the repository may offer another version, which is the one
// the row's button installs. When the two differ the row says both.
const updateLines = $derived.by((): string[] => {
  const lines: string[] = [];
  const staged = item.pendingUpdate?.version;
  const offered = item.repositoryUpdate?.version;

  if (staged !== undefined) {
    lines.push(hostT('settings.plugin-manager.update-waiting', {to: staged}));
  }

  if (offered === undefined || offered === staged) {
    return lines;
  }

  const reasons = reviewReasons(item);

  lines.push(
    reasons.length === 0
      ? hostT('settings.plugin-manager.update-available', {version: offered})
      : hostT(
        'settings.plugin-manager.update-available-reasons',
        {version: offered, reasons: reasonsText(reasons, hostT, appState.locale)},
      ),
  );

  return lines;
});
const statusDotState = $derived(
  model.status === 'running'
    ? 'success'
    : model.status === 'warning'
    ? 'warning'
    : model.status === 'failed'
    ? 'danger'
    : 'neutral',
);

function capabilityGranted(capability: PluginCapability): boolean {
  return item.capabilityGrants?.[capability] ?? false;
}

const waitingOnPrerequisite = $derived(
  model.blockers.some((blocker) => blocker.reason === 'prerequisite-unavailable' && !isDeviceConditionBlocker(blocker)),
);
// The daemon refuses to enable a plugin the device cannot run; turning an enabled one off stays possible.
const enableLocked = $derived(!item.enabled && model.statusKind === 'unavailable');
// "Grant" targets the first missing grant, and only when the row can show that capability's switch.
const grantTarget = $derived.by(() => {
  const blocker = model.blockers.find((entry) => entry.reason === 'not-granted');

  // Grant leads to a switch the daemon will not turn on without a usable token: link to the token instead.
  return capabilityVisible && capabilityAvailable && blocker !== undefined
      && isPersistentRciCapability(blocker.capability)
      && item.capabilities?.includes(blocker.capability)
    ? blocker.capability
    : undefined;
});

const grantBlockedByToken = $derived(
  !capabilityAvailable && model.blockers.some((blocker) => blocker.reason === 'not-granted'),
);
const showSettingsLink = $derived(waitingOnPrerequisite || model.tokenIssue !== undefined || grantBlockedByToken);

type Focusable = HTMLElement & {updateComplete?: Promise<unknown>};

let rowElement: MndwAccordionItem | undefined = $state();
let retryButton: Focusable | undefined = $state();
let deleteButton: Focusable | undefined = $state();
let cancelButton: Focusable | undefined = $state();
let grantButton: Focusable | undefined = $state();
let disableButton: Focusable | undefined = $state();
// Set by a Retry the operator clicked, so an automatic retry never moves focus.
let retryClicked = false;
// Set by this row's Delete, Cancel or Confirm, so a confirmation opened or closed elsewhere never moves focus.
let confirmClicked = false;
// Both deletion choices start checked on every confirmation.
let deleteData = $state(true);
let deletePackages = $state(true);
let deleteHistory = $state(true);
const hasRemoveScript = $derived(declaresRemoveScript(item));
const hasDeleteHint = $derived(serviceBackend || hasRemoveScript);
// The script runs only when the data is deleted too, and it runs whether or not the backend is: so the text follows
// the box, and "not running" never stands beside a script.
const deleteHintKey = $derived.by(() => {
  if (!hasDeleteHint) {
    return undefined;
  }

  if (!deleteData) {
    return 'settings.plugin-manager.delete-keeps-device-settings';
  }

  if (hasRemoveScript) {
    return 'settings.plugin-manager.delete-runs-script';
  }

  return backendNotRunning ? 'settings.plugin-manager.delete-backend-not-running' : undefined;
});
// Set by this row's Grant, so only a Grant the operator clicked moves focus.
let grantRequested = false;
let grantHadFocus = false;
// The same for the withdrawn row's Disable: only a click on this button moves focus.
let disableRequested = false;
let disableHadFocus = false;

function retry(): void {
  retryClicked = true;

  onRetry(item.name);
}

// This row's own update: the button shows it is working, and a failure stays under the row while the row still
// offers that update for the same installed version.
let updating = $state(false);
const identityId = $derived(`mndw-plugin-name-${item.name}`);
const updateButtonId = $derived(`mndw-plugin-update-${item.name}`);
const reviewButtonId = $derived(`mndw-plugin-review-${item.name}`);
let updateError = $state<{message: string; version: string; installed: string} | null>(null);
const visibleUpdateError = $derived(
  updateError !== null && updateError.version === model.updateVersion && updateError.installed === item.version
    ? updateError.message
    : '',
);
// Every block of the status slot below that no other reason here implies: a load failure is a status, an update error
// belongs to an update line.
const hasNotes = $derived(
  showStatusLine
    || updateLines.length > 0
    || model.withdrawn !== undefined
    || model.versionWarnings.length > 0
    || model.sdkMajorWarning !== undefined
    || (canManage && confirming)
    || (model.row !== undefined && model.row.message !== ''),
);

async function updateToRepositoryVersion(version: string): Promise<void> {
  if (updating || installBusy || model.busy) {
    return;
  }

  const installed = item.version;

  updating = true;
  updateError = null;

  try {
    const outcome = await onUpdate(item.name, version);

    updateError = outcome.error === undefined || outcome.error === ''
      ? null
      : {message: outcome.error, version, installed};
  } finally {
    updating = false;
  }
}

function requestDelete(): void {
  confirmClicked = true;
  deleteData = true;
  deletePackages = true;
  deleteHistory = true;

  onRequestConfirm(item.name);
}

function cancelDelete(): void {
  confirmClicked = true;

  onCancelConfirm();
}

/** A failed delete closes the confirmation but keeps the row: focus then goes back to Delete, as after Cancel. */
function confirmDelete(): void {
  confirmClicked = true;

  onDelete(item.name, deleteData, deletePackages, deletePackageNames, deleteHistory);
}

/** A freshly rendered custom element becomes focusable (tabindex) only after its first update. */
function focusAfterUpdate(target: Focusable | undefined): void {
  void (target?.updateComplete ?? Promise.resolve()).then(() => target?.focus({preventScroll: true}));
}

// Retry disables itself while it runs and disappears when the plugin loads. Once it settles, keep the operator in
// the row: its trigger after a success (it only opens the details), Retry itself after a failure.
$effect(() => {
  // Read before the early return, so the effect keeps tracking the model while no Retry is pending.
  const retrying = model.loadRetrying;

  if (!retryClicked || retrying) {
    return;
  }

  retryClicked = false;

  if (!model.showLoadFailure) {
    rowElement?.focus({preventScroll: true});

    return;
  }

  // The button is enabled again only after its own update.
  focusAfterUpdate(retryButton);
});

// Delete leaves the details while the confirmation is open, so focus moves to Cancel and comes back to Delete when it
// closes. A successful delete removes the row, and this effect with it.
$effect(() => {
  const open = confirming;

  if (!confirmClicked) {
    return;
  }

  confirmClicked = false;
  // The buttons are bound once the confirmation block has rendered. A collapsed row has no Delete: its trigger.
  void tick().then(() => focusAfterUpdate(open ? cancelButton : deleteButton ?? rowElement));
});

function onItemToggle(event: Event): void {
  if (event.target === event.currentTarget) {
    onExpandedChange((event as CustomEvent<MndwAccordionToggleDetail>).detail.open);
  }
}

function grant(capability: PluginCapability): void {
  grantRequested = true;
  grantHadFocus = document.activeElement === grantButton;

  onCapabilityChange(item.name, capability, true);
}

function disableWithdrawn(): void {
  disableRequested = true;
  disableHadFocus = document.activeElement === disableButton;

  onDisable(item.name);
}

// Grant disables itself while it runs and disappears once the list drops the blocker. Keep focus in the row: its
// trigger after acceptance, Grant itself after a refusal or failure. An accepted request clears the row before the
// refreshed list lands, so a still-present Grant waits until the list either removes it or the row reports an error.
$effect(() => {
  const target = grantTarget;
  const busy = model.busy;
  const currentRow = row;

  if (!grantRequested || busy) {
    return;
  }

  if (target === undefined) {
    grantRequested = false;
    const restore = grantHadFocus;

    grantHadFocus = false;

    if (restore) {
      rowElement?.focus({preventScroll: true});
    }

    return;
  }

  if (currentRow === undefined) {
    return;
  }

  grantRequested = false;
  const restore = grantHadFocus;

  grantHadFocus = false;

  if (restore) {
    // The button is enabled again only after its own update.
    focusAfterUpdate(grantButton);
  }
});

// Disable disappears from the withdrawn row once the plugin is off, so focus moves to the row trigger after success
// and back to the button after a failure, but only when a click on that button had the focus.
$effect(() => {
  const offered = model.withdrawn !== undefined && item.enabled;
  const busy = model.busy;
  const currentRow = row;

  if (!disableRequested || busy) {
    return;
  }

  if (!offered) {
    disableRequested = false;
    const restore = disableHadFocus;

    disableHadFocus = false;

    if (restore) {
      rowElement?.focus({preventScroll: true});
    }

    return;
  }

  if (currentRow === undefined) {
    return;
  }

  disableRequested = false;
  const restore = disableHadFocus;

  disableHadFocus = false;

  if (restore) {
    // The button is enabled again only after its own update.
    focusAfterUpdate(disableButton);
  }
});
// A grant switch that cannot be turned on says why: the daemon has no usable controller token.

const capabilityNeedsToken = $derived(
  !capabilityAvailable
    && PERSISTENT_RCI_CAPABILITIES.some((capability) =>
      item.capabilities?.includes(capability) && !capabilityGranted(capability)
    ),
);

// The daemon decides, so a switch never flips on its own: the change is cancelled here and only requested, and
// `checked` follows the list once the daemon has answered. A failed or rejected change leaves the switch where it was,
// so there is nothing to put back. A row with a pending change is busy, which disables its switches.
function onToggle(event: Event): void {
  event.preventDefault();

  if ((event as MndwBeforeChangeEvent).checked) {
    onEnable(item.name);
  } else {
    onDisable(item.name);
  }
}

function onCapabilityToggle(capability: PluginCapability, event: Event): void {
  event.preventDefault();
  onCapabilityChange(item.name, capability, (event as MndwBeforeChangeEvent).checked);
}
</script>

{#snippet updateButton()}
  {#if showUpdateButton && model.updateVersion !== undefined}
    {@const version = model.updateVersion}
    <!-- The same button stays through the update, so focus stays on it: it is only marked busy, never disabled, even
         while the row itself is busy with the update's approval. Its name is its own text and the plugin's. -->
    <mndw-button
      id={updateButtonId}
      class="mndw-installed__update"
      class:mndw-installed__update--running={updating}
      variant={updating ? 'ghost' : updateIsPrimary ? 'primary' : 'secondary'}
      disabled={!updating && (model.busy || installBusy)}
      aria-disabled={updating ? 'true' : undefined}
      aria-busy={updating}
      aria-labelledby="{updateButtonId} {identityId}"
      onclick={() => void updateToRepositoryVersion(version)}
    >
      {#if updating}
        <mndw-spinner label={hostT('settings.plugin-manager.update-running')}></mndw-spinner>
      {:else}
        {hostT('settings.plugin-manager.update')}
      {/if}
    </mndw-button>
  {/if}
{/snippet}

{#snippet statusText()}
  <span class="mndw-installed__status mndw-installed__status--{model.status}">
    {statusLabel}
    {#if grantTarget !== undefined}
      <mndw-button
        bind:this={grantButton}
        class="mndw-installed__grant"
        variant="secondary"
        disabled={model.busy}
        aria-busy={model.busy}
        onclick={() => grant(grantTarget)}
      >
        {hostT('settings.plugin-manager.grant')}
      </mndw-button>
    {/if}
    {#if model.statusKind === 'waiting' && showSettingsLink}
      <a
        class="mndw-link"
        href={HOST_PATHS.settingsTab.general}
      >{hostT('settings.plugin-manager.open-general-settings')}</a>
    {/if}
  </span>
{/snippet}

{#snippet reviewButton()}
  <!-- Opens the approval dialog: what the plugin asks for or what changed, and approve or deny. Named like the update
       button, so a list of them is not a list of the same word. -->
  <mndw-button
    id={reviewButtonId}
    class="mndw-installed__review"
    variant="secondary"
    aria-labelledby="{reviewButtonId} {identityId}"
    disabled={model.busy}
    onclick={() => onReview(item.name)}
  >
    {hostT('settings.plugin-manager.review')}
  </mndw-button>
{/snippet}

<!-- The trigger is a button, so the title slot holds the plugin name only; the lines under it (a failure, an update,
     a warning) sit in the always-visible status slot. What is not worth a line (version, kind, source, an ordinary
     "works") is in the details. -->
<mndw-accordion-item
  bind:this={rowElement}
  class="mndw-installed__item"
  class:mndw-installed__item--updated={highlighted}
  role="listitem"
  data-plugin={item.name}
  heading-level={4}
  open={expanded}
  onmndwaccordiontoggle={onItemToggle}
>
  <span
    slot="title"
    class="mndw-installed__lead"
  >
    <strong
      id={identityId}
      class="mndw-installed__identity"
    >{model.label}</strong>
  </span>

  <!-- A locked switch gets no hint: the status line below already says why, and a disabled switch takes no focus. -->
  <div
    slot="actions"
    class="mndw-installed__header-actions"
  >
    <!-- Both buttons stand in the same place, before the switch; on a phone they are at the end of the line under the
         name. When a row has both, they stand side by side. -->
    {#if !compact}
      {#if waitingFirst || item.pendingUpdate !== undefined}
        {@render reviewButton()}
      {/if}
      {@render updateButton()}
    {/if}
    {#if !waitingFirst}
      <mndw-tooltip
        text={enableLocked
        ? ''
        : item.enabled
        ? hostT('settings.plugin-manager.disable')
        : hostT('settings.plugin-manager.enable')}
      >
        <mndw-switch
          class="mndw-installed__toggle"
          checked={item.enabled}
          disabled={model.busy || enableLocked || updating}
          aria-label={model.label}
          onmndwbeforechange={onToggle}
        >
        </mndw-switch>
      </mndw-tooltip>
    {/if}
  </div>

  <!-- No wrapper while there is nothing to say: the accordion keeps the room of its status part for any wrapper, which
       left more space under a bare name than above it. -->
  {#if hasNotes}
    <div
      slot="status"
      class="mndw-installed__notes"
    >
      {#if showStatusLine}
        {#if waitingFirst && compact}
          <div class="mndw-installed__update-line">
            {@render statusText()}
            <div class="mndw-installed__update-actions-line">
              {@render reviewButton()}
            </div>
          </div>
        {:else}
          {@render statusText()}
        {/if}
      {/if}

      {#if model.showLoadFailure}
        <div class="mndw-installed__problem">
          <mndw-button
            bind:this={retryButton}
            class="mndw-installed__load-retry"
            variant="secondary"
            disabled={model.loadRetrying}
            aria-busy={model.loadRetrying}
            onclick={retry}
          >
            {hostT('settings.plugin-manager.retry')}
          </mndw-button>
        </div>
      {/if}

      {#if updateLines.length > 0}
        <div class="mndw-installed__update-line">
          <div class="mndw-installed__update-texts">
            {#each updateLines as line (line)}
              <p>{line}</p>
            {/each}
          </div>
          {#if compact && (item.pendingUpdate !== undefined || showUpdateButton)}
            <div class="mndw-installed__update-actions-line">
              {#if item.pendingUpdate !== undefined}
                {@render reviewButton()}
              {/if}
              {@render updateButton()}
            </div>
          {/if}
        </div>
      {/if}

      {#if visibleUpdateError !== ''}
        <div
          class="mndw-alert mndw-alert--danger mndw-installed__update-error"
          role="alert"
        >
          {visibleUpdateError}
        </div>
      {/if}

      {#if model.withdrawn !== undefined}
        {@const withdrawn = model.withdrawn}
        <div
          class="mndw-alert mndw-alert--warning mndw-installed__withdrawn"
          role="status"
        >
          <p class="mndw-installed__withdrawn-reason">
            {
              hostT(
                withdrawn.security
                  ? 'settings.plugin-manager.withdrawn-security'
                  : 'settings.plugin-manager.withdrawn',
                {version: withdrawn.version, reason: withdrawn.reason},
              )
            }
          </p>
          <p class="mndw-installed__withdrawn-hint">
            {
              withdrawn.newerVersion === undefined
              ? hostT('settings.plugin-manager.withdrawn-hint-none')
              : hostT('settings.plugin-manager.withdrawn-hint-newer')
            }
          </p>
        </div>
      {/if}

      {#if model.withdrawn !== undefined && item.enabled}
        <div class="mndw-installed__update-actions">
          <mndw-button
            bind:this={disableButton}
            class="mndw-installed__withdrawn-disable"
            variant="secondary"
            disabled={model.busy}
            onclick={disableWithdrawn}
          >
            {hostT('settings.plugin-manager.withdrawn-disable')}
          </mndw-button>
        </div>
      {/if}

      {#if model.versionWarnings.length > 0}
        <p class="mndw-installed__version-warning">
          {
            hostT(
              'settings.plugin-manager.load-version-warning',
              {
                versions: model.versionWarnings
                  .map((mismatch) => hostT('settings.plugin-manager.load-version-mismatch', {...mismatch}))
                  .join('; '),
              },
            )
          }
        </p>
      {/if}

      {#if model.sdkMajorWarning !== undefined}
        <p class="mndw-installed__version-warning">{model.sdkMajorWarning}</p>
      {/if}

      <RowNotice
        {row}
        name={item.name}
        {onRefresh}
        {onKeepNotice}
      />

      <!-- Always visible: a pending delete stays on screen when the operator collapses the row. -->
      {#if canManage && confirming}
        <div
          class="mndw-installed__confirmation"
          role="group"
          aria-labelledby={`mndw-installed-delete-question-${item.name}`}
          aria-describedby={hasDeleteHint
          ? `mndw-installed-delete-settings-${item.name} mndw-installed-delete-hint-${item.name}`
          : `mndw-installed-delete-settings-${item.name}`}
        >
          <p id={`mndw-installed-delete-question-${item.name}`}>
            {hostT('settings.plugin-manager.delete-confirmation', {label: model.label})}
          </p>
          {#if model.removalNote !== undefined}
            <div class="mndw-installed__removal-note">
              <p
                id={`mndw-installed-removal-note-label-${item.name}`}
                class="mndw-installed__removal-note-label"
              >
                {hostT('settings.plugin-manager.delete-from-plugin')}
              </p>
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <p
                class="mndw-installed__removal-note-text"
                role="group"
                aria-labelledby={`mndw-installed-removal-note-label-${item.name}`}
                tabindex="0"
              >
                {model.removalNote}
              </p>
            </div>
          {/if}
          <p
            id={`mndw-installed-delete-settings-${item.name}`}
            class="mndw-installed__delete-settings"
          >
            {hostT('settings.plugin-manager.delete-device-settings')}
          </p>
          <mndw-checkbox
            class="mndw-installed__delete-data"
            checked={deleteData}
            disabled={model.busy}
            onchange={(event: Event) => {
              const checkbox = event.currentTarget as MndwCheckbox | null;

              if (checkbox !== null) {
                deleteData = checkbox.checked;
              }
            }}
          >
            {hostT('settings.plugin-manager.delete-data')}
          </mndw-checkbox>
          {#if hasDeleteHint}
            <p
              id={`mndw-installed-delete-hint-${item.name}`}
              class="mndw-installed__delete-hint"
              class:mndw-installed__delete-backend-not-running={deleteHintKey
              === 'settings.plugin-manager.delete-backend-not-running'}
              class:mndw-visually-hidden={deleteHintKey === undefined}
              role="status"
            >
              {#if deleteHintKey !== undefined}
                {hostT(deleteHintKey)}
              {/if}
            </p>
          {/if}
          {#if declaresHistory(item)}
            <mndw-checkbox
              class="mndw-installed__delete-history"
              checked={deleteHistory}
              disabled={model.busy}
              onchange={(event: Event) => {
                const checkbox = event.currentTarget as MndwCheckbox | null;

                if (checkbox !== null) {
                  deleteHistory = checkbox.checked;
                }
              }}
            >
              {hostT('settings.plugin-manager.delete-history')}
            </mndw-checkbox>
          {/if}
          {#if deletePackagesLoading}
            <mndw-spinner
              class="mndw-installed__delete-package-loading"
              label={hostT('app.loading')}
            ></mndw-spinner>
          {/if}
          {#if deletePackageNames.length > 0}
            <mndw-checkbox
              class="mndw-installed__delete-packages"
              checked={deletePackages}
              disabled={model.busy || deletePackagesLoading}
              onchange={(event: Event) => {
                const checkbox = event.currentTarget as MndwCheckbox | null;

                if (checkbox !== null) {
                  deletePackages = checkbox.checked;
                }
              }}
            >
              {hostT('settings.plugin-manager.delete-packages')}
              <span class="mndw-installed__delete-package-names">{deletePackageNames.join(', ')}</span>
            </mndw-checkbox>
          {/if}
          {#if deletePackagesLoadFailed}
            <p class="mndw-installed__delete-package-error">
              {hostT('settings.plugin-manager.delete-packages-check-failed')}
            </p>
          {/if}
          <div class="mndw-installed__confirmation-actions">
            <mndw-button
              bind:this={cancelButton}
              class="mndw-installed__cancel"
              variant="secondary"
              disabled={model.busy}
              onclick={cancelDelete}
            >
              {hostT('settings.plugin-manager.cancel')}
            </mndw-button>
            <mndw-button
              class="mndw-installed__confirm"
              variant="danger"
              disabled={model.busy || deletePackagesLoading}
              onclick={confirmDelete}
            >
              {hostT('settings.plugin-manager.delete-plugin')}
            </mndw-button>
          </div>
        </div>
      {/if}
    </div>
  {/if}

  <!-- Rendered only while open, as before: a closed row builds none of its details. -->
  {#if expanded}
    <div class="mndw-installed__details">
      <div class="mndw-installed__facts">
        <!-- An ordinary state is told here; any other is already a line under the name. -->
        {#if !showStatusLine}
          <span class="mndw-installed__state">
            <mndw-status-dot
              class="mndw-installed__dot"
              aria-hidden="true"
              state={statusDotState}
              label={statusLabel}
            ></mndw-status-dot>
            <span class="mndw-installed__status">{statusLabel}</span>
          </span>
        {/if}
        <span class="mndw-installed__version">v{item.version}</span>
        <span class="mndw-installed__tags">
          <span class="mndw-installed__tag mndw-installed__type">
            <mndw-icon name={item.type === 'widget' ? 'layout-dashboard' : 'app-window'}></mndw-icon>
            {
              hostT(
                item.type === 'widget'
                  ? 'settings.plugin-manager.type-widget'
                  : item.widget !== undefined
                  ? 'settings.plugin-manager.type-page-widget'
                  : 'settings.plugin-manager.type-page',
              )
            }
          </span>
          <span class="mndw-installed__tag mndw-installed__source">
            {hostT(SOURCE_TAG_KEYS[item.source])}
          </span>
          {#if model.versionWarnings.length > 0}
            <span class="mndw-installed__tag mndw-installed__version-badge">
              {hostT('settings.plugin-manager.version-mismatch')}
            </span>
          {/if}
          {#if model.sdkMajorWarning !== undefined}
            <span class="mndw-installed__tag mndw-installed__version-badge">
              {hostT('settings.plugin-manager.sdk-major-badge')}
            </span>
          {/if}
        </span>
      </div>

      {#if model.description !== undefined}
        <p class="mndw-installed__description">{model.description}</p>
      {/if}

      <p class="mndw-installed__id">
        {hostT('settings.plugin-manager.plugin-id')}: {item.name}
      </p>

      {#if item.pendingUpdate !== undefined}
        <p class="mndw-installed__staged">
          {hostT('settings.plugin-manager.update-versions', {from: item.version, to: item.pendingUpdate.version})}
          · {formatSize(item.pendingUpdate.size, appState.locale)}
        </p>
      {/if}

      {#if model.backendSummary.length > 0}
        <p class="mndw-installed__backend">{model.backendSummary.join(', ')}</p>
      {/if}

      {#if item.runtime}
        <p class="mndw-installed__runtime">
          {hostT('settings.plugin-manager.backend')}: {runtimeStateLabel(item.runtime.state, item.runtime.reason)}
        </p>
      {/if}

      {#if stopDetails !== undefined}
        <div class="mndw-installed__stop">
          {#if stopDetails.exit !== undefined}
            <p class="mndw-installed__runtime">
              {hostT('settings.plugin-manager.backend-last-exit', {exit: stopDetails.exit})}
            </p>
          {/if}
          {#if stopDetails.error !== undefined}
            <p class="mndw-installed__runtime">
              {hostT('settings.plugin-manager.last-error')}: {stopDetails.error}
            </p>
          {/if}
          {#if nextAttemptTime !== undefined}
            <p class="mndw-installed__runtime">
              {hostT('settings.plugin-manager.backend-next-attempt', {time: nextAttemptTime})}
            </p>
          {/if}
          {#if stopDetails.stderr !== undefined}
            <mndw-accordion
              class="mndw-installed__stderr"
              size="sm"
            >
              <mndw-accordion-item heading-level={5}>
                <span slot="title">{hostT('settings.plugin-manager.backend-recent-stderr')}</span>
                <pre>{stopDetails.stderr.join('\n')}</pre>
              </mndw-accordion-item>
            </mndw-accordion>
          {/if}
        </div>
      {/if}

      {#if capabilityVisible && !waitingFirst}
        {#each PERSISTENT_RCI_CAPABILITIES as capability (capability)}
          {#if item.capabilities?.includes(capability)}
            <mndw-field
              class="mndw-installed__capability-switch"
              label={capabilityLabel(capability)}
            >
              <mndw-switch
                data-capability={capability}
                checked={capabilityGranted(capability)}
                disabled={model.busy || (!capabilityGranted(capability) && !capabilityAvailable)}
                onmndwbeforechange={(event: Event) => onCapabilityToggle(capability, event)}
              >
              </mndw-switch>
            </mndw-field>
          {/if}
        {/each}
        {#if capabilityNeedsToken}
          <p class="mndw-installed__capability-note">
            {hostT('settings.plugin-manager.capability-needs-token')}
            <a
              class="mndw-link"
              href={HOST_PATHS.settingsTab.general}
            >{hostT('settings.plugin-manager.open-general-settings')}</a>
          </p>
        {/if}
      {/if}

      {#if canRestart || (canManage && !confirming)}
        <div class="mndw-installed__actions">
          {#if canRestart}
            <mndw-button
              class="mndw-installed__restart"
              variant="secondary"
              disabled={model.busy}
              onclick={() => onRestart(item.name)}
            >
              {hostT('settings.plugin-manager.restart-backend')}
            </mndw-button>
          {/if}
          {#if canManage && !confirming}
            <mndw-button
              bind:this={deleteButton}
              class="mndw-installed__delete"
              variant="danger"
              disabled={model.busy}
              onclick={requestDelete}
            >
              {hostT('settings.plugin-manager.delete')}
            </mndw-button>
          {/if}
        </div>
      {/if}
    </div>
  {/if}
</mndw-accordion-item>

<style>
.mndw-installed__item p {
  margin: 0;
}

/* The ring is an outline inside the row, so it paints over the row's own background and never changes its size.
   Same accent and duration as a freshly added dashboard tile. */
.mndw-installed__item--updated {
  outline: 2px solid var(--mndw-accent);
  outline-offset: -2px;
  animation: mndw-installed-updated 1.6s ease-out;
}

@keyframes mndw-installed-updated {
  0%,
  45% {
    outline-color: var(--mndw-accent);
  }

  100% {
    outline-color: transparent;
  }
}

/* No motion: the ring stays until the list takes the class away, which is the same 1.6 seconds. */
@media (prefers-reduced-motion: reduce) {
  .mndw-installed__item--updated {
    animation: none;
  }
}

/* The block padding keeps a name that wraps on a narrow screen off the row's borders. */
.mndw-installed__lead {
  display: block;
  min-width: 0;
  padding-block: var(--mndw-space-1);
}

/* The button (on a computer) and the switch, side by side at the end of the header. */
.mndw-installed__header-actions {
  display: flex;
  align-items: center;
  gap: var(--mndw-space-3);
}

.mndw-installed__identity {
  display: block;
  overflow-wrap: anywhere;
  font: var(--mndw-type-body);
  font-weight: var(--mndw-weight-semibold);

  /* A name is mostly lowercase: the line box leaves more room under the letters than above, so a name centered by its
     box sits low next to the switch and the button. Trimmed to the x-height, its letters are what is centered. A
     browser without `text-box` keeps the line box. */
  text-box: trim-both ex alphabetic;
}

.mndw-installed__facts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-1) var(--mndw-space-3);
}

.mndw-installed__state {
  display: inline-flex;
  align-items: center;
  gap: var(--mndw-space-2);
}

.mndw-installed__dot {
  flex: none;
  width: 0.625rem;
  height: 0.625rem;
}

.mndw-installed__dot::part(dot) {
  width: 0.625rem;
  height: 0.625rem;
}

.mndw-installed__dot::part(label) {
  display: none;
}

.mndw-installed__version {
  overflow-wrap: anywhere;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
}

.mndw-installed__tags {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-1) var(--mndw-space-2);
}

.mndw-installed__tag {
  padding: 0 var(--mndw-space-2);
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-sm);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

/* Both type tags stay quiet, muted outlined tags; only the icon in front of the text tells them apart. The icon box
   is sized so the glyph is about the caption's cap height. */
.mndw-installed__type {
  display: inline-flex;
  align-items: center;
  gap: var(--mndw-space-1);
}

.mndw-installed__type mndw-icon {
  font-size: 0.875em; /* type-exception: icon */
}

.mndw-installed__source {
  border-color: transparent;
  background: var(--mndw-info-bg);
  color: var(--mndw-info);
  font-weight: var(--mndw-weight-semibold);
}

.mndw-installed__version-badge {
  border-color: var(--mndw-warning);
  color: var(--mndw-warning);
  font-weight: var(--mndw-weight-semibold);
}

/* The slot's own wrapper in the accordion sets muted caption text; the notes read as body text, like the rest of the
   row. Blocks that set their own color and font keep them. */
.mndw-installed__notes {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-2);
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.mndw-installed__problem {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2);
}

.mndw-installed__version-warning {
  color: var(--mndw-warning);
  font: var(--mndw-type-body);
}

.mndw-installed__details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-2);
}

.mndw-installed__description {
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.mndw-installed__backend {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}

.mndw-installed__status {
  overflow-wrap: anywhere;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}

/* The line about the offered update. On a phone the button stands at its end, so the text takes what is left and
   wraps, and the button keeps its size. */
.mndw-installed__update-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--mndw-space-3);
}

.mndw-installed__update-line > .mndw-installed__status {
  min-width: 0;
}

.mndw-installed__update-texts {
  display: grid;
  gap: var(--mndw-space-1);
  min-width: 0;
  overflow-wrap: anywhere;
}

.mndw-installed__update-actions-line {
  display: flex;
  flex: none;
  align-items: center;
  gap: var(--mndw-space-2);
}

.mndw-installed__update,
.mndw-installed__review {
  flex: none;
  white-space: nowrap;
}

/* While the update runs the button is a plain "Updating…" (a ring and a word): no fill, no border, no hover, no pointer.
   It keeps focus. The parts reach inside the button, whose own hover rule would otherwise fill it. */
.mndw-installed__update--running {
  pointer-events: none;
}

.mndw-installed__update--running::part(button),
.mndw-installed__update--running::part(button):hover {
  border-color: transparent;
  background: transparent;
  color: var(--mndw-text);
}

.mndw-installed__status--warning {
  color: var(--mndw-warning);
}

.mndw-installed__status--failed {
  color: var(--mndw-danger);
}

.mndw-installed__capability-note {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-installed__id,
.mndw-installed__staged {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
  overflow-wrap: anywhere;
}

.mndw-installed__runtime {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
}

.mndw-installed__stop {
  display: grid;
  gap: var(--mndw-space-1);
  overflow-wrap: anywhere;
}

.mndw-installed__stderr {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

/* The grids above the row take their automatic minimum from the longest content line, so a long stderr line would
   widen the whole settings page. Inline-size containment hides the line from them; the block fills the row and
   scrolls sideways. */
.mndw-installed__stderr pre {
  contain: inline-size;
  overflow: auto;
  max-block-size: 12rem;
  margin: var(--mndw-space-1) 0 0;
  padding: var(--mndw-space-2);
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-sm);
  background: var(--mndw-surface);
  font-family: var(--mndw-font-mono);
  white-space: pre;
}

.mndw-installed__update-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
}

.mndw-installed__withdrawn-reason {
  overflow-wrap: anywhere;
}

.mndw-installed__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
}

.mndw-installed__confirmation-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--mndw-space-2);
}

.mndw-installed__confirmation {
  display: grid;
  gap: var(--mndw-space-2);
  padding: var(--mndw-space-2);
  border: 1px solid var(--mndw-warning);
  border-radius: var(--mndw-radius-sm);
  font: var(--mndw-type-body);
}

.mndw-installed__removal-note {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-1);
  padding-inline-start: var(--mndw-space-2);
  border-inline-start: 2px solid var(--mndw-border);
}

.mndw-installed__removal-note-label {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

/* Only the author text scrolls and takes keyboard focus; both deletion boxes and the buttons stay outside. */
.mndw-installed__removal-note-text {
  overflow-y: auto;
  max-block-size: 10rem;
  overscroll-behavior: contain;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.mndw-installed__delete-settings,
.mndw-installed__delete-hint {
  color: var(--mndw-text-muted);
}

.mndw-installed__delete-backend-not-running {
  color: var(--mndw-warning);
}

.mndw-installed__delete-package-names {
  display: block;
  margin-block-start: var(--mndw-space-1);
  font-family: var(--mndw-font-mono);
  overflow-wrap: anywhere;
}

.mndw-installed__delete-package-error {
  margin: 0;
  color: var(--mndw-warning);
}

.mndw-installed__delete-package-loading {
  margin: 0;
}
</style>
