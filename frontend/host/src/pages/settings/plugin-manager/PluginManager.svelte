<script lang="ts">
import {onDestroy, onMount, untrack} from 'svelte';
import type {OverlaySession} from '@mndw/sdk';
import {SvelteMap} from 'svelte/reactivity';

import {appState} from '../../../state/app.svelte.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import type {RefusedPlugin} from '../../../runtime/mgmt-list-schema.js';
import {assetRevision} from '../../../runtime/plugin-stylesheets.js';
import {syncPlugins} from '../../../runtime/plugin-loader.js';
import {getPluginListRevision, getPluginListSnapshot} from '../../../runtime/plugin-load-state.svelte.js';
import {createHostServicesContext, getHostServices} from '../../../host-services-context.js';
import type {PersistentSupport} from '../../../services/persistent-rci-session.service.js';
import {clearPluginStorage} from '../../../services/storage.service.js';
import {getUploadLimitLabel} from '../../../services/upload-limit.js';
import {
  type DeleteCleanupStatus,
  type MgmtClient,
  MgmtError,
  type PackageDeleteResult,
  type RuntimeLimits,
  type UploadResult,
  classifyMutationFailure,
  messageForError,
} from '../../../services/mgmt-client.js';
import {openHostModal} from '../../../services/overlay/host-overlay.js';
import {getPluginListPresentation} from '../../../services/plugin-catalog.service.js';
import type {RepositoryCatalogPlugin} from '../../../services/repository-schema.js';
import AddPluginDialog from './AddPluginDialog.svelte';
import {openApprovalModal} from './approval-modal.js';
import {type CatalogDetails, catalogDetails, catalogLabel} from './catalog-model.js';
import {CatalogState} from './catalog-state.svelte.js';
import {decisionArgs} from './decision-args.js';
import InstalledPluginList from './InstalledPluginList.svelte';
import PluginUpload from './PluginUpload.svelte';
import UpdateAllDialog from './UpdateAllDialog.svelte';
import {declaresHistory} from './plugin-row-model.js';
import {backendStatusStateLabel} from './runtime-state-label.js';
import {
  type LifecycleOp,
  type PluginRowState,
  expectedStateReached,
  reconcile,
  reconcileRefusedDelete,
} from './reconcile.js';
import {
  type UpdateAllApproval,
  type UpdateAllDeps,
  type UpdateAllPlan,
  type UpdateAllRow,
  type UpdateAllSummary,
  runUpdateAll,
  summaryMessages,
} from './update-all.js';

interface Props {
  client?: MgmtClient;
  capabilityVisible?: boolean;
  capabilityAvailable?: boolean;
  controllerSupport?: PersistentSupport | undefined;
  /** False while another tab of the settings is shown: the catalog is checked when this tab is opened, not before. */
  active?: boolean;
}

let {
  client: providedClient,
  capabilityVisible = false,
  capabilityAvailable = false,
  controllerSupport = undefined,
  active = true,
}: Props = $props();
const services = getHostServices();
const client = $derived(providedClient ?? services.mgmtClient);
const pluginRegistry = services.registry;
const hostT = services.locale.hostT;
const toast = services.toast;

function formatError(error: unknown): string {
  return messageForError(error, hostT, () => getUploadLimitLabel(hostT));
}

function cleanupNeedsWarning(status: DeleteCleanupStatus): boolean {
  return status === 'failed' || status === 'timeout';
}

let plugins = $state<PluginListEntry[]>([]);
// Installed plugins the daemon refuses: they have no list entry and can only be deleted.
let refused = $state<RefusedPlugin[]>([]);
let runtimeLimits = $state<RuntimeLimits | null>(null);
let runtimeError = $state('');
let loading = $state(true);
let loadError = $state('');
let refreshError = $state('');
let confirmingName = $state<string | null>(null);
let deleteDataNotice = $state('');
let deleteHistoryNotice = $state('');
let deleteCleanupNotice = $state('');
let deletePackagesNotice = $state('');
let deletePackagesNoticeTone = $state<'success' | 'warning'>('success');
let deletePackagesByName = $state<Record<string, string[]>>({});
let deletePackagesLoadingName = $state<string | null>(null);
let deletePackagesErrorName = $state<string | null>(null);
let reloadPrompt = $state(false);
let areaDragging = $state(false);
let uploader: {
  submit: (file: File) => void;
  isBusy: () => boolean;
  isOpen: () => boolean;
  reveal: () => Promise<void>;
  install: (start: () => Promise<UploadResult>) => Promise<{error?: string}>;
} | undefined = $state();
let uploadBusy = $state(false);
// The "Update all" dialog is open, from its first look to its last: the install buttons and the catalog are off
// meanwhile. The upload block is not: a file dropped there is its own install, and the daemon locks each plugin.
let updateAllOpen = $state(false);
// Set when the dialog is closed mid-run or the page is left: the run ends after the plugin it is on.
let updateAllStop = false;
// Closes the open dialog while it only waits for the confirm; unset once the run has started.
let updateAllDiscard: (() => void) | undefined;
let list: {
  reveal: (name: string, options?: {highlight?: boolean}) => void;
  retakeOrder: () => Promise<void>;
  keepFocus: (name?: string) => Promise<void>;
} | undefined = $state();
let latestRequest = 0;
// The approval dialog of the list, from its first look to the end of the request its decision starts. One at a time.
let reviewing: {entry: PluginListEntry; controller: AbortController} | null = $state.raw(null);
// True only while the dialog itself is open: the list changing under a decision that is already sent is not its business.
let reviewDialogOpen = false;
// The dialog "Add plugin", while it is open. One at a time.
let addSession: OverlaySession<undefined> | null = null;
let addButton: HTMLElement | undefined = $state();
// The catalog plugin whose install runs now: its facts go to the approval dialog that install opens.
let installingFrom: RepositoryCatalogPlugin | null = null;
let deletePackagesRequest = 0;
let observedPluginListRevision = getPluginListRevision();
const UPDATE_ALL_TOAST_KEY = 'settings.plugin-manager.update-all';
const REVIEW_TOAST_KEY = 'settings.plugin-manager.review';
const rowStates = new SvelteMap<string, PluginRowState>();
const RECONCILE_OPTIONS = {polls: 3, intervalMs: 1000};
const catalogState = new CatalogState({
  client: () => client,
  describe: formatError,
  onChecked: (opening) => void readAfterCheck(opening),
  busy: () => uploadBusy || updateAllOpen,
  waiting: () => waitingForApproval,
});
let installed = $derived.by(() => {
  return plugins.filter((plugin) => plugin.approval === 'approved');
});
// The catalog row of a plugin in this set does not say "Installed": the plugin has not been approved, so it does not run.
let waitingForApproval = $derived.by(() => {
  return new Set(plugins.filter((plugin) => plugin.approval === 'pending').map((plugin) => plugin.name));
});

// The tab opens the catalog: the stored copy and the check that finds new releases start with the first look at it.
let catalogOpened = false;

$effect(() => {
  if (active && !catalogOpened) {
    catalogOpened = true;

    untrack(() => catalogState.open());
  }

  if (!active) {
    addSession?.close(undefined);
  }
});

interface BackendRow {
  name: string;
  label: string;
  lines: string[];
}

// One row per installed plugin that reports a runtime: its label, then only the facts it has.
function backendLines(item: PluginListEntry): string[] {
  const runtime = item.runtime;

  if (runtime === undefined) {
    return [];
  }

  const lines: string[] = [];

  if (runtime.compatible === false) {
    const details = (runtime.missing ?? []).map((gap) =>
      hostT(
        gap.supported === 0
          ? 'settings.plugin-manager.missing-service-none'
          : 'settings.plugin-manager.missing-service',
        {name: gap.name, required: gap.required, supported: gap.supported},
      )
    );

    if (details.length === 0 && runtime.supportedProtocols !== undefined) {
      const supported = runtime.supportedProtocols.join(', ');

      details.push(
        runtime.requiredProtocol === undefined
          ? hostT('settings.plugin-manager.supported-protocols', {supported})
          : hostT('settings.plugin-manager.needs-protocol', {required: runtime.requiredProtocol, supported}),
      );
    }

    lines.push([backendStatusStateLabel('incompatible'), details.join('; ')].filter(Boolean).join(': '));
  } else {
    const status = [backendStatusStateLabel(runtime.state, runtime.reason)];

    if (runtime.requiredProtocol !== undefined) {
      status.push(hostT('settings.plugin-manager.protocol', {version: runtime.requiredProtocol}));
    }

    lines.push(status.join(' · '));
  }

  if (runtime.lastExit) {
    lines.push(hostT('settings.plugin-manager.backend-last-exit', {exit: runtime.lastExit}));
  }

  if (runtime.lastError) {
    lines.push(`${hostT('settings.plugin-manager.last-error')}: ${runtime.lastError}`);
  }

  return lines;
}

const backendRows = $derived.by((): BackendRow[] => {
  return installed
    .filter((item) => item.runtime !== undefined)
    .map((item) => ({
      name: item.name,
      label: getPluginListPresentation(item, appState.locale).label,
      lines: backendLines(item),
    }));
});

function rowStateFor(name: string): PluginRowState | undefined {
  return rowStates.get(name);
}

function hasRuntimeVersionMismatch(list: PluginListEntry[]): boolean {
  return list.some((entry) => {
    if (!entry.enabled || entry.approval !== 'approved') {
      return false;
    }

    const runtimePlugin = pluginRegistry.get(entry.name);

    return runtimePlugin !== undefined
      && runtimePlugin.entry.version !== entry.version;
  });
}

function clearSatisfiedNotices(list: PluginListEntry[]): void {
  for (const [name, row] of rowStates) {
    // A refused plugin never has a list entry, so "gone from the list" proves nothing about its delete.
    const stillRefused = row.operation?.kind === 'delete' && refused.some((item) => item.name === name);

    if (
      row.state === 'notice-finishing' && row.operation !== undefined && !stillRefused
      && expectedStateReached(row.operation, name, list)
    ) {
      rowStates.delete(name);
    }
  }
}

$effect(() => {
  const revision = getPluginListRevision();
  const snapshot = getPluginListSnapshot();

  if (revision === observedPluginListRevision || snapshot === null) {
    return;
  }

  observedPluginListRevision = revision;
  latestRequest += 1;
  plugins = [...snapshot];
  loading = false;
  loadError = '';
  refreshError = '';

  // A name that came back healthy is no longer refused, at once: its row must not offer to delete the new plugin.
  // The shared list does not carry the refused part, so while there is one it is read again: a plugin deleted in
  // another tab leaves the section. A read that this list cut short still delivers its refused part (acceptRefused).
  untrack(() => {
    const listedNames = new Set(snapshot.map((entry) => entry.name));

    setRefused(refused.filter((item) => !listedNames.has(item.name)));

    if (refused.length > 0) {
      void reloadRefused();
    }
  });

  clearSatisfiedNotices(plugins);

  if (hasRuntimeVersionMismatch(plugins)) {
    // This page shows its own prompt; the host-wide hint would be a second one for the same build.
    untrack(() => services.runtimeEvents.markReloadPrompted(plugins));

    reloadPrompt = true;
  }
});

// Each read of the list takes a number; only the newest read may set the refused part. The shared list from another
// tab does not take one, so a read it cut short still delivers the refused part, and a read newer than it wins.
let refusedRequest = 0;

/** Takes the refused part as the daemon last said it; a delete confirmation of a name that left it is closed. */
function setRefused(next: RefusedPlugin[]): void {
  const left = refused.filter((item) => !next.some((kept) => kept.name === item.name)).map((item) => item.name);

  refused = next;

  if (confirmingName !== null && left.includes(confirmingName)) {
    cancelDeleteConfirm();
  }
}

/** The refused part of a finished read, against the plugins the page holds now: a name in both is the healthy one. */
function acceptRefused(token: number, listed: RefusedPlugin[]): void {
  if (token !== refusedRequest) {
    return;
  }

  const names = new Set(plugins.map((entry) => entry.name));

  setRefused(listed.filter((item) => !names.has(item.name)));
  clearSatisfiedNotices(plugins);
}

async function reloadRefused(): Promise<void> {
  const token = ++refusedRequest;

  try {
    const listed = await client.listPluginsWithRefused();

    acceptRefused(token, listed.refused);
  } catch {
    // The page keeps what it had; the next read of the list says more.
  }
}

async function load(): Promise<void> {
  const request = ++latestRequest;
  const refusedToken = ++refusedRequest;
  loading = true;
  loadError = '';

  try {
    const {plugins: listed, refused: listedRefused} = await client.listPluginsWithRefused();
    if (request === latestRequest) {
      plugins = listed;
      reloadPrompt = reloadPrompt || hasRuntimeVersionMismatch(listed);
      refreshError = '';
    }

    acceptRefused(refusedToken, listedRefused);

    if (request === latestRequest) {
      clearSatisfiedNotices(listed);
    }
  } catch (caught) {
    if (request === latestRequest) {
      loadError = formatError(caught);
    }
  } finally {
    if (request === latestRequest) {
      loading = false;
    }
  }
}

/**
 * A finished check reads the list again. When it is the one that opening the page starts, the list also takes its order
 * once more: that check is where a new release is found, after the list was first drawn.
 */
async function readAfterCheck(opening: boolean): Promise<void> {
  await refresh({reloadCatalog: false});

  if (opening) {
    await list?.retakeOrder();
  }
}

/** `reloadCatalog: false` is for a caller that has just read the stored catalog itself. */
async function refresh(options: {reloadCatalog?: boolean} = {}): Promise<boolean> {
  const request = ++latestRequest;
  const refusedToken = ++refusedRequest;
  let reloadRequired = false;

  try {
    const {plugins: listed, refused: listedRefused} = await client.listPluginsWithRefused();

    if (request === latestRequest) {
      plugins = listed;
    }

    acceptRefused(refusedToken, listedRefused);

    if (request === latestRequest) {
      loadError = '';
      refreshError = '';
      loading = false;

      clearSatisfiedNotices(listed);
      // Installing, updating or deleting changes what the catalog row offers; this reads the stored copy only.
      if (options.reloadCatalog !== false) {
        void catalogState.reload();
      }

      reloadRequired = await syncPlugins(listed);

      if (reloadRequired) {
        services.runtimeEvents.markReloadPrompted(listed);
      }

      reloadPrompt = reloadPrompt || reloadRequired
        || hasRuntimeVersionMismatch(listed);
    }
  } catch (caught) {
    if (request === latestRequest) {
      refreshError = formatError(caught);
      loading = false;
    }
  }

  void loadRuntime();
  return reloadRequired;
}

async function refreshAfterMutation(): Promise<void> {
  if (await refresh()) {
    reloadPrompt = true;
  }
}

async function loadRuntime(): Promise<void> {
  try {
    runtimeLimits = await client.getRuntime();
    runtimeError = '';
  } catch (caught) {
    runtimeError = formatError(caught);
  }
}

async function mutate(
  name: string,
  operation: LifecycleOp,
  run: () => Promise<unknown>,
): Promise<boolean> {
  const existing = rowStates.get(name);

  if (existing?.state === 'working' || existing?.state === 'reconciling') {
    return false;
  }

  rowStates.set(name, {state: 'working', message: '', operation});

  let succeeded = false;

  try {
    await run();

    succeeded = true;

    rowStates.delete(name);
    await refreshAfterMutation();
  } catch (caught) {
    const outcome = classifyMutationFailure(caught);

    if (outcome === 'rejected-maintenance') {
      rowStates.set(
        name,
        {
          state: 'notice-rejected',
          message: hostT('settings.plugin-manager.maintenance-busy'),
          operation,
        },
      );
    } else if (outcome === 'ambiguous') {
      rowStates.set(
        name,
        {
          state: 'reconciling',
          message: hostT('settings.plugin-manager.confirming-state'),
          operation,
        },
      );

      try {
        const result = operation.kind === 'delete' && refused.some((item) => item.name === name)
          ? await reconcileRefusedDelete(
            name,
            async () => (await client.listPluginsWithRefused()).refused,
            RECONCILE_OPTIONS,
          )
          : await reconcile(
            operation,
            name,
            () => client.listPlugins(),
            RECONCILE_OPTIONS,
          );

        if (result === 'ok') {
          rowStates.delete(name);

          succeeded = true;

          await refreshAfterMutation();
        } else if (result === 'notice-finishing') {
          rowStates.set(
            name,
            {
              state: 'notice-finishing',
              message: hostT('settings.plugin-manager.operation-finishing'),
              operation,
            },
          );
        } else {
          rowStates.set(
            name,
            {
              state: 'outcome-unknown',
              message: hostT('settings.plugin-manager.outcome-unknown'),
              operation,
            },
          );
        }
      } catch (reconcileError) {
        rowStates.set(
          name,
          {
            state: 'outcome-unknown',
            message: formatError(reconcileError),
            operation,
          },
        );
      }
    } else {
      // The staged archive is no longer the one the operator was shown: the reloaded list shows the current one.
      const decisionRefused = (operation.kind === 'approve' || operation.kind === 'deny')
        && caught instanceof MgmtError
        && (caught.status === 409 && caught.code === 'CONFLICT'
          || caught.status === 404 && caught.code === 'NOT_FOUND');

      rowStates.set(
        name,
        {
          state: 'error',
          message: updateFailureMessage(operation, caught) ?? formatError(caught),
          operation,
        },
      );
      await refresh();

      const current = plugins.find((plugin) => plugin.name === name);
      const decisionOperation = operation.kind === 'approve' || operation.kind === 'deny' ? operation : undefined;
      let staleMessage: string | undefined;

      if (decisionRefused && decisionOperation?.update !== undefined) {
        staleMessage = current?.pendingUpdate === undefined
          ? 'settings.plugin-manager.update-already-decided'
          : current.pendingUpdate.digest !== decisionOperation.update
          ? 'settings.plugin-manager.update-changed'
          : undefined;
      } else if (decisionRefused && decisionOperation !== undefined) {
        staleMessage = current?.approval !== 'pending'
          ? 'settings.plugin-manager.install-already-decided'
          : current.installDigest !== decisionOperation.install
          ? 'settings.plugin-manager.install-changed'
          : undefined;
      }

      if (staleMessage !== undefined) {
        const message = hostT(staleMessage);

        if (current === undefined) {
          rowStates.delete(name);
          toast.warning(message, {key: REVIEW_TOAST_KEY});
        } else {
          rowStates.set(
            name,
            {
              state: 'error',
              message,
              operation,
            },
          );
        }
      }
    }
  } finally {
    confirmingName = null;
  }

  return succeeded;
}

// The daemon drops a failed update and answers 502 (the previous version is back) or 500 (it could not be restored).
function updateFailureMessage(operation: LifecycleOp, error: unknown): string | undefined {
  if (operation.kind !== 'approve' || operation.update === undefined || !(error instanceof MgmtError)) {
    return undefined;
  }

  if (error.status === 502 && error.code === 'BACKEND_UNAVAILABLE') {
    return hostT('settings.plugin-manager.update-failed-restored');
  }

  if (error.status === 500 && error.code === 'INTERNAL') {
    return hostT('settings.plugin-manager.update-failed-unrestored');
  }

  return undefined;
}

async function approve(
  name: string,
  update?: string,
  install?: string,
  options: {reveal?: boolean} = {},
): Promise<boolean> {
  const installedAt = update === undefined ? undefined : plugins.find((plugin) => plugin.name === name)?.installedAt;
  const approved = await mutate(
    name,
    {kind: 'approve', update, install, installedAt},
    () => client.approvePlugin(...decisionArgs(name, update, install)),
  );

  // An update that landed: show which row changed. A first install is revealed by the upload flow, a rejected update
  // is never revealed, so the page stays where the operator left it.
  if (approved && update !== undefined && options.reveal !== false) {
    list?.reveal(name, {highlight: true});
  }

  return approved;
}

/** The single update's approve, for a run that has no row to reveal. The row says why it failed, as for a click. */
async function approveStaged(name: string, digest: string): Promise<UpdateAllApproval> {
  if (await approve(name, digest, undefined, {reveal: false})) {
    return {ok: true};
  }

  const row = rowStateFor(name);

  return {
    ok: false,
    message: row?.message || hostT('settings.plugin-manager.maintenance-busy'),
    // A lost answer is not a failure of this plugin alone: the next one waits until the state is known.
    stop: row?.state !== 'error' && row?.state !== 'notice-rejected',
  };
}

function updateAllDeps(): UpdateAllDeps {
  return {
    current: (name) => plugins.find((plugin) => plugin.name === name),
    isBusy: (name) => {
      const state = rowStates.get(name)?.state;

      return state === 'working' || state === 'reconciling';
    },
    stage: (name, version) => client.installFromRepository(name, version),
    approve: approveStaged,
    discard: (name, digest) => deny(name, digest),
    describe: formatError,
    refusal: (reason) => {
      switch (reason) {
        case 'gone':
          return hostT('errors.not-found');
        case 'not-offered':
          return hostT('errors.repository-version-not-found');
        case 'busy':
          return hostT('settings.plugin-manager.maintenance-busy');
      }
    },
    refresh: () => refresh(),
    shouldStop: () => updateAllStop,
  };
}

/** The summary of a run whose dialog was closed: the notice is the only place the person can learn it. */
function announceUpdateAll(summary: UpdateAllSummary): void {
  const {headline, review, failures, notStarted} = summaryMessages(summary, hostT);
  const message = [headline, ...review, ...failures, ...(notStarted === undefined ? [] : [notStarted])].join(' ');

  if (review.length === 0 && failures.length === 0) {
    toast.success(message, {key: UPDATE_ALL_TOAST_KEY});
  } else {
    toast.warning(message, {key: UPDATE_ALL_TOAST_KEY});
  }
}

async function openUpdateAll(plan: UpdateAllPlan): Promise<void> {
  if (updateAllOpen || plan.plain.length === 0) {
    return;
  }

  updateAllOpen = true;
  updateAllStop = false;

  let run: Promise<UpdateAllSummary> | undefined;
  let summaryShown = false;
  const session = openHostModal<'close', {
    plan: UpdateAllPlan;
    start: (onProgress: (row: UpdateAllRow) => void) => Promise<UpdateAllSummary>;
    onSummaryShown: () => void;
    close: (result: 'close') => void;
  }>(
    services.hostOverlay,
    UpdateAllDialog,
    {
      title: hostT('settings.plugin-manager.update-all-title'),
      props: {
        plan,
        start: (onProgress) => {
          run = runUpdateAll(plan.plain, updateAllDeps(), onProgress);

          return run;
        },
        onSummaryShown: () => {
          summaryShown = true;
        },
      },
    },
  );

  updateAllDiscard = () => {
    if (run === undefined) {
      session.close(undefined);
    }
  };

  try {
    await session.closed;

    // Closed while a plugin is being updated: that one is finished, then the run stops.
    updateAllStop = true;

    if (run !== undefined) {
      const summary = await run;

      if (!summaryShown) {
        announceUpdateAll(summary);
      }
    }
  } finally {
    updateAllDiscard = undefined;
    updateAllOpen = false;
  }
}

function deny(name: string, update?: string, install?: string): Promise<boolean> {
  return mutate(name, {kind: 'deny', update, install}, () => client.denyPlugin(...decisionArgs(name, update, install)));
}

function waitsForDecision(entry: PluginListEntry): boolean {
  return entry.approval === 'pending' || entry.pendingUpdate !== undefined;
}

/**
 * What became of the archive a dialog shows, as the list says it now: still the same one (undefined), another one
 * under the name (changed), or nothing waits under the name any more (decided).
 */
function reviewStaleness(shown: PluginListEntry, now: PluginListEntry | undefined): 'changed' | 'decided' | undefined {
  if (now === undefined || !waitsForDecision(now)) {
    return 'decided';
  }

  const same = assetRevision(now) === assetRevision(shown)
    && now.pendingUpdate?.digest === shown.pendingUpdate?.digest
    && now.installDigest === shown.installDigest;

  return same ? undefined : 'changed';
}

function tellReviewStale(shown: PluginListEntry, staleness: 'changed' | 'decided'): void {
  const update = shown.pendingUpdate !== undefined;

  toast.warning(
    hostT(
      staleness === 'changed'
        ? update ? 'settings.plugin-manager.update-changed' : 'settings.plugin-manager.install-changed'
        : update
        ? 'settings.plugin-manager.update-already-decided'
        : 'settings.plugin-manager.install-already-decided',
    ),
    {key: REVIEW_TOAST_KEY},
  );
}

// The dialog shows one archive. Once the list says that archive is gone, decided or replaced, the dialog closes and a
// toast says why: a decision made on what the person saw must never reach another one.
$effect(() => {
  const current = reviewing;
  const now = current === null ? undefined : plugins.find((plugin) => plugin.name === current.entry.name);

  if (current === null) {
    return;
  }

  untrack(() => {
    const staleness = reviewDialogOpen && !current.controller.signal.aborted
      ? reviewStaleness(current.entry, now)
      : undefined;

    if (staleness !== undefined) {
      tellReviewStale(current.entry, staleness);
      current.controller.abort();
    }
  });
});

/** Old pending records have no digest, so re-read the list before sending their name-only approval. */
async function firstInstallStillWaits(shown: PluginListEntry): Promise<boolean> {
  let fresh: Awaited<ReturnType<MgmtClient['listPluginsWithRefused']>>;

  try {
    fresh = await client.listPluginsWithRefused();
  } catch (caught) {
    rowStates.set(shown.name, {state: 'error', message: formatError(caught), operation: {kind: 'approve'}});

    return false;
  }

  latestRequest += 1;
  plugins = fresh.plugins;

  acceptRefused(++refusedRequest, fresh.refused);

  const staleness = reviewStaleness(shown, plugins.find((plugin) => plugin.name === shown.name));

  if (staleness === undefined) {
    return true;
  }

  tellReviewStale(shown, staleness);

  return false;
}

/**
 * The approval dialog of a plugin that waits in the list: the same one an upload or the catalog opens, so a first
 * install is never approved without its full review and the warning in it.
 */
async function review(name: string): Promise<void> {
  const entry = plugins.find((plugin) => plugin.name === name);

  // A row busy with its own decision cannot be pressed (its button is disabled), and `reviewing` holds until the
  // request ends, so a second dialog never opens meanwhile.
  if (reviewing !== null || entry === undefined || !waitsForDecision(entry)) {
    return;
  }

  const controller = new AbortController();

  reviewing = {entry, controller};
  reviewDialogOpen = true;

  try {
    const decision = await openApprovalModal(services, entry, controller.signal);

    reviewDialogOpen = false;

    // Back on the row at once: the dialog gives focus to the page, and a request may take a while.
    await list?.keepFocus(name);

    if (decision === undefined) {
      return;
    }

    const digest = entry.pendingUpdate?.digest;
    const installDigest = entry.pendingUpdate === undefined ? entry.installDigest : undefined;

    if (
      decision === 'approve' && digest === undefined && installDigest === undefined
      && !(await firstInstallStillWaits(entry))
    ) {
      return;
    }

    await (decision === 'approve'
      ? approve(name, digest, installDigest)
      : deny(name, digest, installDigest));

    void list?.keepFocus(name);
  } finally {
    reviewDialogOpen = false;
    reviewing = null;
  }
}

async function openApprovalWithDetails(
  entry: PluginListEntry,
  signal?: AbortSignal,
): Promise<'approve' | 'deny' | undefined> {
  // One approval on the screen: an upload that ends while "Add plugin" is open closes it, as a catalog install does.
  await closeAddDialog();

  const details: CatalogDetails | undefined = installingFrom?.name === entry.name
    ? catalogDetails(installingFrom)
    : undefined;

  return openApprovalModal(services, entry, signal, details);
}

/**
 * `onStaged` runs once the download and the check have succeeded, right before the approval dialog opens or the plugin
 * is installed without one: the last moment the person's attention can leave the place the install started from.
 */
async function installFromCatalog(
  name: string,
  version: string,
  onStaged?: () => Promise<void>,
): Promise<{error?: string}> {
  // The facts are those of the version that is installed: a list newer than the catalog page holds shows none.
  const source = catalogState.catalog?.plugins.find((plugin) => plugin.name === name && plugin.version === version)
    ?? null;

  installingFrom = source;

  try {
    return await uploader?.install(async () => {
      const staged = await client.installFromRepository(name, version);

      await onStaged?.();

      return staged;
    }) ?? {};
  } finally {
    if (installingFrom === source) {
      installingFrom = null;
    }
  }
}

async function closeAddDialog(): Promise<void> {
  const session = addSession;

  if (session === null) {
    return;
  }

  session.close(undefined);

  await session.closed;

  // The approval dialog remembers where focus is when it opens and gives it back there: that is this button, not
  // whatever the layer left behind when it went away.
  addButton?.focus({preventScroll: true});
}

/**
 * The install a row of the dialog "Add plugin" starts. The dialog closes when the download and the check succeed: the
 * approval dialog is then the only thing on the screen, and an installed plugin shows in the list. When they fail the
 * dialog stays open and the reason stands under the plugin's row; if the person closed the dialog meanwhile, a toast
 * carries it.
 */
async function installFromDialog(plugin: RepositoryCatalogPlugin): Promise<void> {
  catalogState.rowErrors = {...catalogState.rowErrors, [plugin.name]: ''};
  catalogState.installing = plugin.name;

  try {
    const outcome = await installFromCatalog(plugin.name, plugin.version, closeAddDialog);

    if (outcome.error !== undefined) {
      tellInstallError(plugin, outcome.error);
    }
  } finally {
    catalogState.installing = null;
  }
}

/**
 * The one place that tells the person why an install from the dialog did not happen: under the plugin's row while the
 * dialog is open, as a toast when it was closed meanwhile. A refusal of the install must come here as an error text
 * and nowhere else.
 */
function tellInstallError(plugin: RepositoryCatalogPlugin, message: string): void {
  if (addSession === null) {
    toast.error(`${catalogLabel(plugin, services.locale.getLocale())}: ${message}`);
  } else {
    catalogState.rowErrors = {...catalogState.rowErrors, [plugin.name]: message};
  }
}

function openAddPlugin(): void {
  if (addSession !== null) {
    return;
  }

  const session = openHostModal<undefined, {
    model: CatalogState;
    client: MgmtClient;
    onInstall: (plugin: RepositoryCatalogPlugin) => void;
    close: (result: undefined) => void;
  }>(
    services.hostOverlay,
    AddPluginDialog,
    {
      title: hostT('settings.plugin-manager.add-plugin'),
      props: {model: catalogState, client, onInstall: (plugin) => void installFromDialog(plugin)},
      context: createHostServicesContext(services),
    },
  );

  addSession = session;

  void session.closed.then(() => {
    if (addSession === session) {
      addSession = null;
    }
  });
}

function onInstalled(): void {
  void refreshAfterMutation();
}

function onUploaded(name: string): void {
  list?.reveal(name);
}

function carriesFiles(event: DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}

// The open dropzone handles its own drops; the area only takes what lands next to it.
function insideDropzone(event: Event): boolean {
  return event.target instanceof Element && event.target.closest('mndw-dropzone') !== null;
}

function onAreaDragOver(event: DragEvent): void {
  if (!carriesFiles(event)) {
    return;
  }

  if (insideDropzone(event)) {
    areaDragging = false;

    return;
  }

  event.preventDefault();

  // Like the disabled dropzone: no highlight and a "not allowed" cursor while an upload is running.
  if (uploader?.isBusy() === true) {
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'none';
    }

    areaDragging = false;

    return;
  }

  // An open dropzone is the one visible target; the list area still takes a drop but adds no frame of its own.
  areaDragging = uploader?.isOpen() !== true;
}

function onAreaDragLeave(event: DragEvent): void {
  const area = event.currentTarget as HTMLElement;

  if (event.relatedTarget instanceof Node && area.contains(event.relatedTarget)) {
    return;
  }

  areaDragging = false;
}

function onAreaDrop(event: DragEvent): void {
  areaDragging = false;

  if (insideDropzone(event)) {
    return;
  }

  const file = event.dataTransfer?.files?.[0];

  if (file === undefined) {
    return;
  }

  event.preventDefault();

  if (uploader?.isBusy() !== true && !updateAllOpen) {
    uploader?.submit(file);
  }
}

function dismissed(): void {
  void refreshAfterMutation();
}

function keepNotice(name: string): void {
  rowStates.delete(name);
}

async function requestDeleteConfirm(name: string): Promise<void> {
  confirmingName = name;

  // A refused plugin is not loaded, so there are no packages of its own to offer for removal.
  if (refused.some((item) => item.name === name)) {
    return;
  }

  deletePackagesByName = {...deletePackagesByName, [name]: []};
  deletePackagesErrorName = null;
  deletePackagesLoadingName = name;
  const request = ++deletePackagesRequest;

  try {
    const packages = await client.getDeletePackages(name);

    if (request === deletePackagesRequest && confirmingName === name) {
      deletePackagesByName = {...deletePackagesByName, [name]: packages};
    }
  } catch {
    if (request === deletePackagesRequest && confirmingName === name) {
      deletePackagesErrorName = name;
    }
  } finally {
    if (request === deletePackagesRequest) {
      deletePackagesLoadingName = null;
    }
  }
}

function cancelDeleteConfirm(): void {
  deletePackagesRequest += 1;
  confirmingName = null;
  deletePackagesLoadingName = null;
}

// The refused row was drawn from an older read. Just before the request goes out the daemon is asked again, so a name
// that came back healthy meanwhile (another tab installed a good version) is never deleted from a stale row. What
// stays open is the time between this read and the request, and a second tab acting inside it.
async function removeRefused(name: string, deleteData: boolean): Promise<void> {
  let fresh: Awaited<ReturnType<MgmtClient['listPluginsWithRefused']>>;

  try {
    fresh = await client.listPluginsWithRefused();
  } catch (caught) {
    rowStates.set(name, {state: 'error', message: formatError(caught), operation: {kind: 'delete'}});

    confirmingName = null;

    return;
  }

  latestRequest += 1;
  plugins = fresh.plugins;

  acceptRefused(++refusedRequest, fresh.refused);

  if (!refused.some((item) => item.name === name)) {
    cancelDeleteConfirm();

    return;
  }

  await remove(name, deleteData, false, [], true);
}

// The daemon deletes the plugin even when its data folder cannot be removed; the 200 answer then
// says the data stayed. The row is gone by then, so the warning lives at page level.
async function remove(
  name: string,
  deleteData: boolean,
  deletePackages: boolean,
  packages: string[],
  deleteHistory: boolean,
): Promise<boolean> {
  let dataKept = false;
  let historyKept = false;
  let cleanup: DeleteCleanupStatus = 'none';
  let packageResults: PackageDeleteResult[] = [];
  let browserStorageCleared = false;
  deleteDataNotice = '';
  deleteHistoryNotice = '';
  deleteCleanupNotice = '';
  deletePackagesNotice = '';
  deletePackagesNoticeTone = 'success';
  const removed = plugins.find((plugin) => plugin.name === name);
  const label = removed?.label ?? refused.find((plugin) => plugin.name === name)?.label ?? name;
  const clearStorageIfRemoved = (): void => {
    if (deleteData && !browserStorageCleared) {
      clearPluginStorage(name);

      browserStorageCleared = true;
    }
  };
  const succeeded = await mutate(
    name,
    {kind: 'delete'},
    async () => {
      // A browser's old values must reach the device before the data goes, or the next fill could bring them back.
      if (deleteData) {
        await services.sharedStorage.fill();
      }

      const result = await client.deletePlugin(
        name,
        {
          deleteData,
          deletePackages: deletePackages && packages.length > 0,
          packages,
          // The choice exists only for a plugin that declares history; for any other the device's default applies.
          deleteHistory: removed !== undefined && declaresHistory(removed) ? deleteHistory : undefined,
        },
      );
      dataKept = result.dataKept;
      historyKept = result.historyKept;
      cleanup = result.cleanup;
      packageResults = result.packages;

      clearStorageIfRemoved();
    },
  );

  // An ambiguous request can throw inside mutate and still reconcile to a deleted plugin.
  if (succeeded) {
    clearStorageIfRemoved();
  }

  if (succeeded && dataKept && deleteData) {
    deleteDataNotice = hostT('settings.plugin-manager.delete-data-kept', {label});
  }

  if (succeeded && historyKept) {
    deleteHistoryNotice = hostT('settings.plugin-manager.delete-history-kept', {label});
  }

  if (succeeded && cleanupNeedsWarning(cleanup)) {
    deleteCleanupNotice = hostT('settings.plugin-manager.delete-cleanup-warning', {label});
  }

  if (succeeded && !deletePackages && packages.length > 0) {
    deletePackagesNoticeTone = 'warning';
    deletePackagesNotice = hostT(
      'settings.plugin-manager.delete-packages-kept-by-choice',
      {packages: packages.join(', ')},
    );
  } else if (succeeded && packageResults.length > 0) {
    const removed = packageResults.filter((result) => result.status === 'removed').map((result) => result.name);
    const refused = packageResults.filter((result) => result.status === 'refused').map((result) => result.name);
    const failed = packageResults.filter((result) => result.status === 'failed').map((result) => result.name);
    const notices: string[] = [];

    if (removed.length > 0) {
      notices.push(hostT('settings.plugin-manager.delete-packages-removed', {packages: removed.join(', ')}));
    }

    if (refused.length > 0) {
      notices.push(hostT('settings.plugin-manager.delete-packages-kept', {packages: refused.join(', ')}));
    }

    if (failed.length > 0) {
      notices.push(hostT('settings.plugin-manager.delete-packages-failed', {packages: failed.join(', ')}));
    }

    deletePackagesNoticeTone = refused.length > 0 || failed.length > 0 ? 'warning' : 'success';
    deletePackagesNotice = notices.join(' ');
  }

  if (succeeded) {
    void list?.keepFocus();
  }

  return succeeded;
}

onDestroy(() => {
  updateAllStop = true;

  // A dialog that has not started anything must not outlive the page: a confirm after it would do nothing.
  updateAllDiscard?.();
  reviewing?.controller.abort();
  addSession?.close(undefined);
  catalogState.dispose();
});

onMount(() => {
  void load();
  void loadRuntime();
});
</script>

<section class="mndw-plugin-manager">
  <!-- For assistive technology only: the tab already says "Plugins". -->
  <h2 class="mndw-visually-hidden">{hostT('settings.plugin-manager.title')}</h2>

  <mndw-button
    bind:this={addButton}
    class="mndw-plugin-manager__add"
    variant="secondary"
    onclick={openAddPlugin}
  >
    <mndw-icon
      name="plus"
      aria-hidden="true"
    ></mndw-icon>
    {hostT('settings.plugin-manager.add-plugin')}
  </mndw-button>

  {#if reloadPrompt}
    <div
      class="mndw-reload"
      role="status"
    >
      <span>{hostT('settings.plugin-manager.plugin-updated-notice')}</span>
      <mndw-button
        variant="primary"
        onclick={() => window.location.reload()}
      >
        {hostT('settings.plugin-manager.reload-now')}
      </mndw-button>
      <mndw-button
        variant="ghost"
        onclick={() => (reloadPrompt = false)}
      >
        {hostT('settings.plugin-manager.later')}
      </mndw-button>
    </div>
  {/if}

  <!-- A file dropped anywhere on the plugin list area uploads, like a drop on the dropzone. The area is framed
       only while the dropzone is collapsed and so cannot show the target itself. -->
  <div
    class="mndw-plugin-list-area"
    class:mndw-plugin-list-area--dragging={areaDragging}
    role="presentation"
    ondragenter={onAreaDragOver}
    ondragover={onAreaDragOver}
    ondragleave={onAreaDragLeave}
    ondrop={onAreaDrop}
  >
    <PluginUpload
      bind:this={uploader}
      {onUploaded}
      backendTarget={runtimeLimits?.backendTarget}
      uploadFile={(file) => client.uploadPlugin(file)}
      {onInstalled}
      onApprove={approve}
      onDeny={deny}
      onDismiss={dismissed}
      onBusyChange={(busy) => (uploadBusy = busy)}
      openApproval={openApprovalWithDetails}
    />

    {#if loading}
      <mndw-spinner
        class="mndw-plugin-manager__loading"
        label={hostT('settings.plugin-manager.loading')}
      ></mndw-spinner>
    {:else if loadError}
      <div
        class="mndw-alert mndw-alert--danger mndw-plugin-manager__notice"
        role="alert"
      >
        <p>{loadError}</p>
        <mndw-button
          variant="secondary"
          onclick={() => void load()}
        >
          {hostT('settings.plugin-manager.retry')}
        </mndw-button>
      </div>
    {:else}
      {#if refreshError}
        <div
          class="mndw-alert mndw-alert--danger mndw-plugin-manager__notice"
          role="alert"
        >
          <span>{refreshError}</span>
          <mndw-button
            variant="secondary"
            onclick={() => void refresh()}
          >
            {hostT('settings.plugin-manager.retry')}
          </mndw-button>
          <mndw-button
            variant="ghost"
            onclick={() => (refreshError = '')}
          >
            {hostT('settings.plugin-manager.dismiss')}
          </mndw-button>
        </div>
      {/if}

      {#if deleteDataNotice !== ''}
        <div
          class="mndw-alert mndw-alert--warning mndw-plugin-manager__notice"
          role="alert"
        >
          <span>{deleteDataNotice}</span>
          <mndw-button
            variant="ghost"
            onclick={() => (deleteDataNotice = '')}
          >
            {hostT('settings.plugin-manager.dismiss')}
          </mndw-button>
        </div>
      {/if}

      {#if deleteHistoryNotice !== ''}
        <div
          class="mndw-alert mndw-alert--info mndw-plugin-manager__notice"
          role="status"
        >
          <span>{deleteHistoryNotice}</span>
          <mndw-button
            variant="ghost"
            onclick={() => (deleteHistoryNotice = '')}
          >
            {hostT('settings.plugin-manager.dismiss')}
          </mndw-button>
        </div>
      {/if}

      {#if deleteCleanupNotice !== ''}
        <div
          class="mndw-alert mndw-alert--warning mndw-plugin-manager__notice"
          role="alert"
        >
          <span>{deleteCleanupNotice}</span>
          <mndw-button
            variant="ghost"
            onclick={() => (deleteCleanupNotice = '')}
          >
            {hostT('settings.plugin-manager.dismiss')}
          </mndw-button>
        </div>
      {/if}

      {#if deletePackagesNotice !== ''}
        <div
          class={`mndw-alert mndw-alert--${deletePackagesNoticeTone} mndw-plugin-manager__notice`}
          role="status"
        >
          <span>{deletePackagesNotice}</span>
          <mndw-button
            variant="ghost"
            onclick={() => (deletePackagesNotice = '')}
          >
            {hostT('settings.plugin-manager.dismiss')}
          </mndw-button>
        </div>
      {/if}

      <mndw-accordion class="mndw-plugin-diagnostics">
        <mndw-accordion-item heading-level={3}>
          <span slot="title">{hostT('settings.plugin-manager.backend-status')}</span>
          <div class="mndw-plugin-diagnostics__panel">
            {#if runtimeLimits || backendRows.length > 0}
              <dl class="mndw-backend-status">
                {#if runtimeLimits}
                  <dt>{hostT('settings.plugin-manager.one-off-runs')}</dt>
                  <dd>
                    {
                      hostT(
                        'settings.plugin-manager.one-off-runs-value',
                        {
                          current: runtimeLimits.currentExec,
                          total: runtimeLimits.maxConcurrentExecTotal,
                          perPlugin: runtimeLimits.maxConcurrentExecPerPlugin,
                        },
                      )
                    }
                  </dd>
                  <dt>{hostT('settings.plugin-manager.long-running')}</dt>
                  <dd>
                    {
                      hostT(
                        'settings.plugin-manager.long-running-value',
                        {
                          current: runtimeLimits.reservedServices,
                          total: runtimeLimits.maxSupervisedServices,
                        },
                      )
                    }
                  </dd>
                  <dt>{hostT('settings.plugin-manager.protocol-versions')}</dt>
                  <dd>{runtimeLimits.supportedServiceProtocols.join(', ')}</dd>
                {/if}
                {#each backendRows as row, index (row.name)}
                  <dt class:mndw-backend-status__group-start={index === 0 && runtimeLimits !== null}>{row.label}</dt>
                  <dd class:mndw-backend-status__group-start={index === 0 && runtimeLimits !== null}>
                    {#each row.lines as line, lineIndex (lineIndex)}
                      <span class="mndw-backend-status__line">{line}</span>
                    {/each}
                  </dd>
                {/each}
              </dl>
            {/if}
            {#if !runtimeLimits && runtimeError}
              <p>
                {
                  hostT(
                    'settings.plugin-manager.runtime-status-unavailable',
                    {
                      error: runtimeError,
                    },
                  )
                }
              </p>
            {/if}
          </div>
        </mndw-accordion-item>
      </mndw-accordion>

      <InstalledPluginList
        bind:this={list}
        items={plugins}
        {refused}
        {confirmingName}
        {deletePackagesByName}
        {deletePackagesLoadingName}
        {deletePackagesErrorName}
        {rowStateFor}
        {capabilityVisible}
        {capabilityAvailable}
        {controllerSupport}
        onEnable={(name) => mutate(name, {kind: 'enable'}, () => client.enablePlugin(name))}
        onDisable={(name) =>
        mutate(
          name,
          {kind: 'disable'},
          () => client.disablePlugin(name),
        )}
        onCapabilityChange={(name, capability, enabled) =>
        mutate(
          name,
          {kind: 'capability', capability, enabled},
          () => client.setPluginCapability(name, capability, enabled),
        )}
        onRestart={(name) => mutate(name, {kind: 'restart'}, () => client.restartPlugin(name))}
        onDelete={remove}
        onRequestConfirm={requestDeleteConfirm}
        onCancelConfirm={cancelDeleteConfirm}
        onRequestUpload={() => void uploader?.reveal()}
        onRefresh={() => void refresh()}
        onKeepNotice={keepNotice}
        onReview={(name) => void review(name)}
        onDeleteRefused={(name, deleteData) => void removeRefused(name, deleteData)}
        onUpdate={(name, version) => installFromCatalog(name, version)}
        installBusy={uploadBusy || updateAllOpen}
        onUpdateAll={openUpdateAll}
      />
    {/if}
  </div>
</section>

<style>
.mndw-plugin-manager {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-4);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.mndw-plugin-manager h2,
.mndw-plugin-manager p {
  margin: 0;
}

.mndw-plugin-manager__add {
  justify-self: start;
}

.mndw-plugin-list-area {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-4);
  border-radius: var(--mndw-radius-md);
}

.mndw-plugin-list-area--dragging {
  outline: 2px dashed var(--mndw-accent);
  outline-offset: var(--mndw-space-2);
  background: var(--mndw-info-bg);
}

.mndw-reload {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2);
  padding: var(--mndw-space-3);
  border: 1px solid var(--mndw-accent);
  border-radius: var(--mndw-radius-sm);
  font: var(--mndw-type-body);
}

.mndw-plugin-diagnostics {
  margin-block: var(--mndw-space-2);
}

.mndw-plugin-diagnostics__panel {
  overflow-wrap: anywhere;
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.mndw-plugin-diagnostics__panel p {
  margin: 0;
  color: var(--mndw-text-muted);
}

/* One name/value grid for the host limits and the plugins, so the values share a column and every row has the
   same inset. */
.mndw-backend-status {
  display: grid;
  grid-template-columns: minmax(8rem, max-content) minmax(0, 1fr);
  gap: var(--mndw-space-2) var(--mndw-space-4);
  margin: 0;
  padding-inline-start: var(--mndw-space-3);
}

.mndw-backend-status dt {
  color: var(--mndw-text-muted);
}

.mndw-backend-status dd {
  display: grid;
  min-width: 0;
  margin: 0;
  gap: var(--mndw-space-1);
}

/* A gap between the host limits and the plugin list. */
.mndw-backend-status__group-start {
  margin-block-start: var(--mndw-space-3);
}

@media (max-width: 40rem) {
  .mndw-backend-status {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
  }

  .mndw-backend-status dd {
    margin-block-end: var(--mndw-space-2);
  }
}

/* Layout only. `.mndw-alert--danger` owns the box and the severity colors. */
.mndw-plugin-manager__notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2);
  font: var(--mndw-type-body);
}
</style>
