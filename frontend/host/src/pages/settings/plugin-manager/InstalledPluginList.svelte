<script lang="ts">
import type {PluginCapability} from '@mndw/sdk-internal';
import type {MndwAccordionItem, MndwInput, MndwSegmented} from '@mndw/ui';
import {onDestroy, onMount, tick, untrack} from 'svelte';
import {SvelteSet} from 'svelte/reactivity';
import {getInstallVersionWarnings} from '../../../runtime/plugin-lock.js';
import {PLUGIN_LOAD_TIMEOUT_MS, retryPluginLoad} from '../../../runtime/plugin-loader.js';
import {type PluginLoadFailureKind, getPluginLoadState} from '../../../runtime/plugin-load-state.svelte.js';
import type {PluginBackendDescriptor, PluginListEntry} from '../../../runtime/plugin-types.js';
import {getPluginVersionWarnings} from '../../../runtime/plugin-version-warnings.svelte.js';
import {appState} from '../../../state/app.svelte.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {mobileMediaQuery} from '../../../layout/breakpoint.js';
import type {PersistentSupport} from '../../../services/persistent-rci-session.service.js';
import {getPluginListPresentation} from '../../../services/plugin-catalog.service.js';
import PluginRow from './PluginRow.svelte';
import {
  type PluginFilterRow,
  type PluginStateFilter,
  compareRows,
  countByState,
  matchesQuery,
  matchesState,
} from './plugin-filter.js';
import {type PluginRowModel, controllerTokenIssue, deriveRowStatus, withdrawnView} from './plugin-row-model.js';
import type {PluginRowState} from './reconcile.js';
import {type UpdateAllPlan, planUpdateAll} from './update-all.js';

interface Props {
  items: PluginListEntry[];
  confirmingName: string | null;
  deletePackagesByName?: Record<string, string[]>;
  deletePackagesLoadingName?: string | null;
  deletePackagesErrorName?: string | null;
  rowStateFor: (name: string) => PluginRowState | undefined;
  capabilityVisible: boolean;
  capabilityAvailable: boolean;
  controllerSupport?: PersistentSupport | undefined;
  onEnable: (name: string) => void;
  onDisable: (name: string) => void;
  onCapabilityChange: (
    name: string,
    capability: PluginCapability,
    enabled: boolean,
  ) => void;
  onRestart?: (name: string) => void;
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
  /** Installs the repository's version of an installed plugin; resolves when the update dialog is over. */
  onUpdate?: (name: string, version: string) => Promise<{error?: string}>;
  /** True while an upload or another install runs: only one goes at a time. */
  installBusy?: boolean;
  /** Opens the "Update all" dialog for the plan; resolves when the dialog and its run are over. */
  onUpdateAll?: (plan: UpdateAllPlan) => Promise<void>;
  /** Reveals the upload block; the empty state's action asks for it instead of navigating to an anchor. */
  onRequestUpload?: () => void;
}

const STATE_FILTERS: PluginStateFilter[] = ['all', 'enabled', 'disabled', 'attention'];

function backendSummary(backend: PluginBackendDescriptor): string[] {
  const parts: string[] = [];
  const routeEntries = Object.values(backend.routes ?? {});
  const endpointCount = routeEntries.filter((route) => route.transport === 'http').length;
  const websocketCount = routeEntries.filter((route) => route.transport === 'websocket').length;

  if (endpointCount > 0) {
    parts.push(
      hostT('settings.plugin-manager.endpoint', {count: endpointCount}),
    );
  }

  if (websocketCount > 0) {
    parts.push(
      hostT('settings.plugin-manager.websocket', {count: websocketCount}),
    );
  }

  return parts;
}

function pluginLoadFailureText(
  kind: PluginLoadFailureKind,
): string | undefined {
  switch (kind) {
    case 'timeout':
      return hostT(
        'settings.plugin-manager.plugin-load-timeout',
        {
          seconds: PLUGIN_LOAD_TIMEOUT_MS / 1_000,
        },
      );
    case 'error':
      return hostT('settings.plugin-manager.plugin-load-error');
    case 'blocked':
      return hostT('plugin-load.blocked');
  }
}

function sdkMajorWarningText(
  lock: PluginListEntry['lock'],
): string | undefined {
  if (lock === undefined) {
    return undefined;
  }

  const warning = getInstallVersionWarnings(lock).find((entry) => entry.kind === 'sdk-major');

  if (warning === undefined) {
    return undefined;
  }

  return hostT(
    'settings.plugin-manager.version-warning.sdk-major',
    {
      pluginVersion: warning.pluginVersion,
      hostVersion: warning.hostVersion,
    },
  );
}

let {
  items,
  confirmingName,
  deletePackagesByName = {},
  deletePackagesLoadingName = null,
  deletePackagesErrorName = null,
  rowStateFor = () => undefined,
  capabilityVisible = false,
  capabilityAvailable = false,
  controllerSupport = undefined,
  onEnable,
  onDisable,
  onCapabilityChange,
  onRestart = () => {},
  onDelete,
  onRequestConfirm,
  onCancelConfirm,
  onRefresh = () => {},
  onKeepNotice = () => {},
  onUpdate = () => Promise.resolve({}),
  installBusy = false,
  onUpdateAll = () => Promise.resolve(),
  onRequestUpload,
}: Props = $props();

let retryingPlugins = $state<Record<string, PluginLoadFailureKind>>({});
// The filter lives in component state: the settings router only carries the tab path, not a query.
let query = $state('');
let stateFilter = $state<PluginStateFilter>('all');
let isMobile = $state(false);
let revealName = $state<string | null>(null);
// The row that shows the update ring, and the row that gets it once it is in view.
let highlightName = $state<string | null>(null);
let pendingHighlight: string | null = null;
let highlightTimer: ReturnType<typeof setTimeout> | undefined;
// The rows the operator acted on. A pin keeps a row a member of the state filter it was visible under, so the
// action's own effect (restarted, disabled, retried) does not drop the row and its focused control from the list.
// Like a mail client keeping a read message in "Unread". Order does not need a pin: every row sorts by its displayed
// name, and attention is only a filter and a row marker.
// Cleared on a search or filter change and on `reveal`; a remount starts empty.
let pinnedRows = $state<Record<string, true>>({});
let searchInput: MndwInput | undefined = $state();
let listElement: HTMLElement | undefined = $state();
let titleElement: HTMLElement | undefined = $state();
let updatesElement: HTMLElement | undefined = $state();
const expanded = new SvelteSet<string>();

onMount(() => {
  const mobileQuery = mobileMediaQuery();
  const handleBreakpointChange = (event: MediaQueryListEvent): void => {
    isMobile = event.matches;
  };

  isMobile = mobileQuery.matches;

  mobileQuery.addEventListener('change', handleBreakpointChange);

  return () => {
    mobileQuery.removeEventListener('change', handleBreakpointChange);
  };
});

function retryPlugin(name: string): void {
  pin(name);

  const failureKind = getPluginLoadState(name)?.failureKind;

  if (failureKind === undefined || retryingPlugins[name] !== undefined) {
    return;
  }

  retryingPlugins[name] = failureKind;

  void retryPluginLoad(name)
    .catch(() => {
      return false;
    })
    .finally(() => {
      delete retryingPlugins[name];
    });
}

/** Keep the row under the active state filter once the operator has acted on it. */
function pin(name: string | null): void {
  const model = models.find((candidate) => candidate.item.name === name);

  if (model !== undefined) {
    pinnedRows[model.item.name] = true;
  }
}

function buildModel(item: PluginListEntry): PluginRowModel {
  const versionWarnings = getPluginVersionWarnings(item.name);
  const sdkMajorWarning = sdkMajorWarningText(item.lock);
  const row = rowStateFor(item.name);
  const loadState = getPluginLoadState(item.name);
  // The list's translated names, not the running plugin's catalog cell: every row, running or not, has them from
  // the same snapshot, so enabling, approving or a catalog load never changes a row's label or place.
  const presentation = getPluginListPresentation(item, appState.locale);
  const loadRunnable = item.enabled && item.approval === 'approved' && loadState?.runnable === true;
  const loadFailed = loadRunnable && loadState?.status === 'failed';
  const loadRetrying = retryingPlugins[item.name] !== undefined;
  const showLoadFailure = loadRunnable && (loadFailed || loadRetrying);
  const loadFailureKind = loadFailed ? loadState?.failureKind : retryingPlugins[item.name];
  // A disabled entry carries only device conditions, so its row can say why it cannot be enabled.
  const blockers = item.approval === 'approved' ? item.activationBlockers ?? [] : [];
  const loadFailureReason = loadFailureKind === undefined ? undefined : pluginLoadFailureText(loadFailureKind);
  const tokenIssue = controllerTokenIssue(item, controllerSupport);
  const restarting = row?.operation?.kind === 'restart'
    && (row.state === 'working' || row.state === 'reconciling' || row.state === 'outcome-unknown');
  const status = deriveRowStatus(item, blockers, {showLoadFailure, loadFailureReason, restarting, tokenIssue});
  const withdrawn = withdrawnView(item);
  // Attention is the filter and the row marker. The order never looks at it: enabling a plugin or a problem
  // appearing must not move any row.
  const attention = showLoadFailure
    || versionWarnings.length > 0
    || sdkMajorWarning !== undefined
    || status.tone === 'warning'
    || status.tone === 'failed'
    || withdrawn !== undefined
    || item.approval !== 'approved'
    || row?.state === 'error';

  return {
    item,
    label: presentation.label,
    description: presentation.description,
    removalNote: presentation.removalNote,
    backendSummary: backendSummary(item.backend),
    versionWarnings,
    sdkMajorWarning,
    updateVersion: item.repositoryUpdate?.version,
    withdrawn,
    row,
    busy: row?.state === 'working' || row?.state === 'reconciling',
    showLoadFailure,
    loadRetrying,
    loadFailureReason,
    blockers,
    tokenIssue,
    attention,
    status: status.tone,
    statusKind: status.kind,
    statusReason: status.reason,
  };
}

function filterRow(model: PluginRowModel): PluginFilterRow {
  return {
    id: model.item.name,
    label: model.label,
    description: model.description,
    enabled: model.item.enabled,
    attention: model.attention,
  };
}

const models = $derived.by(() => items.map(buildModel));
const counts = $derived.by(() => countByState(models.map(filterRow), query));
const updateCount = $derived(models.filter((model) => model.updateVersion !== undefined).length);
// Every row in list order, whatever the search and filter show: the dialog names what one confirmation covers.
const updatePlan = $derived.by(() => {
  const ordered = [...models].sort((left, right) => compareRows(filterRow(left), filterRow(right), appState.locale));

  return planUpdateAll(ordered);
});
// One confirmation saves clicks only when it covers two updates; with one, the row's own button does the same.
const canUpdateAll = $derived(updatePlan.plain.length >= 2);
const visible = $derived.by(() => {
  return models
    .filter((model) => {
      const row = filterRow(model);

      // The filter counts follow the real state, so a pinned row can be listed under a filter whose count does not
      // include it (or reads 0). The "shown of total" line counts the listed rows, so no extra hint is needed.
      return matchesQuery(row, query)
        && (pinnedRows[model.item.name] === true || matchesState(row, stateFilter));
    })
    .sort((left, right) => compareRows(filterRow(left), filterRow(right), appState.locale));
});

// A pin must not outlive its row: the same name coming back later (an approval, another tab's install) starts clean.
$effect(() => {
  const names = new Set(items.map((item) => item.name));
  const stale = Object.keys(untrack(() => pinnedRows)).filter((name) => !names.has(name));

  if (stale.length > 0) {
    for (const name of stale) {
      delete pinnedRows[name];
    }
  }
});

const filtered = $derived(query.trim() !== '' || stateFilter !== 'all');

function stateLabel(state: PluginStateFilter): string {
  return hostT(`settings.plugin-manager.filter-${state}`);
}

function onSearch(event: Event): void {
  pinnedRows = {};
  query = (event.currentTarget as MndwInput).value;
}

function onStateChange(event: Event): void {
  const value = (event.currentTarget as MndwSegmented).value;
  const next = STATE_FILTERS.find((state) => state === value);

  if (next !== undefined) {
    pinnedRows = {};
    stateFilter = next;
  }
}

function clearFilters(): void {
  pinnedRows = {};
  query = '';
  stateFilter = 'all';

  if (searchInput !== undefined) {
    searchInput.value = '';
  }
}

/** Wrap a row handler so the row stays under the active state filter once the operator has used it. */
function pinned(handler: (name: string) => void): (name: string) => void {
  return (name) => {
    pin(name);
    handler(name);
  };
}

/** A pinned row stays in the list through the update dialog, whatever the filter says about its new state. */
function updatePlugin(name: string, version: string): Promise<{error?: string}> {
  pin(name);

  return onUpdate(name, version);
}

/** One dialog for the plain updates. The rows stay listed under the filter while it runs, like after a single update. */
async function updateAll(): Promise<void> {
  const plan = updatePlan;

  if (installBusy || plan.plain.length < 2) {
    return;
  }

  for (const row of plan.plain) {
    pin(row.name);
  }

  await onUpdateAll(plan);
  await tick();

  // The dialog gives focus back to the button; when the updates are done the button is gone, and the count (or the
  // title, with no update left) takes the focus so it does not fall to the page.
  if (document.activeElement === null || document.activeElement === document.body) {
    (updatesElement ?? titleElement)?.focus({preventScroll: true});
  }
}

function changeCapability(name: string, capability: PluginCapability, enabled: boolean): void {
  pin(name);
  onCapabilityChange(name, capability, enabled);
}

/** Wrap the delete handler so the row stays under the active state filter once the operator has used it. */
function deletePlugin(
  name: string,
  deleteData: boolean,
  deletePackages: boolean,
  packages: string[],
  deleteHistory: boolean,
): void {
  pin(name);
  onDelete(name, deleteData, deletePackages, packages, deleteHistory);
}

function cancelConfirm(): void {
  pin(confirmingName);
  onCancelConfirm();
}

function setExpanded(name: string, open: boolean): void {
  if (open) {
    expanded.add(name);
  } else {
    expanded.delete(name);
  }
}

/** How long the ring stays on an updated row; the same as the CSS animation. */
const HIGHLIGHT_MS = 1600;

onDestroy(() => {
  clearTimeout(highlightTimer);
});

function startHighlight(name: string): void {
  clearTimeout(highlightTimer);

  highlightName = name;
  highlightTimer = setTimeout(
    () => {
      highlightName = null;
    },
    HIGHLIGHT_MS,
  );
}

/**
 * Clear the filters, open the plugin's row and scroll it into view once it is in the list. `highlight` also rings the
 * row for a moment, for a plugin whose update just landed.
 */
export function reveal(name: string, options: {highlight?: boolean} = {}): void {
  clearFilters();
  expanded.add(name);

  revealName = name;

  if (options.highlight === true) {
    pendingHighlight = name;
  }
}

$effect(() => {
  // The row only exists after the refreshed list lands, so run again whenever the visible rows change.
  void visible;

  if (revealName === null || listElement === undefined) {
    return;
  }

  const wanted = revealName;
  const target = Array.from(listElement.querySelectorAll<MndwAccordionItem>('[data-plugin]'))
    .find((element) => element.dataset.plugin === wanted);

  if (target !== undefined) {
    revealName = null;

    if (pendingHighlight === wanted) {
      pendingHighlight = null;

      startHighlight(wanted);
    }

    target.scrollIntoView?.({block: 'nearest'});
    // The upload zone that had focus is gone by now: continue from the plugin's trigger, once a new row has rendered.
    void target.updateComplete.then(() => target.focus({preventScroll: true}));
  }
});
</script>

<section
  class="mndw-installed"
  aria-labelledby="mndw-installed-title"
>
  <h3
    id="mndw-installed-title"
    tabindex="-1"
    bind:this={titleElement}
  >
    {hostT('settings.plugin-manager.installed-title')}
  </h3>

  {#if items.length === 0}
    <mndw-empty-state
      compact
      heading-level={4}
      icon="app-window"
      heading={hostT('settings.plugin-manager.no-installed')}
      text={hostT('settings.plugin-manager.no-installed-next')}
    >
      <mndw-button
        slot="action"
        variant="primary"
        onclick={() => onRequestUpload?.()}
      >
        {hostT('settings.upload-plugin-zip')}
      </mndw-button>
    </mndw-empty-state>
  {:else}
    {#if updateCount > 0}
      <div class="mndw-installed__updates-bar">
        <p
          class="mndw-installed__updates"
          role="status"
          tabindex="-1"
          bind:this={updatesElement}
        >
          {hostT('settings.plugin-manager.updates-available', {count: updateCount})}
        </p>
        {#if canUpdateAll}
          <mndw-button
            class="mndw-installed__update-all"
            variant="secondary"
            disabled={installBusy}
            onclick={() => void updateAll()}
          >
            {hostT('settings.plugin-manager.update-all')}
          </mndw-button>
        {/if}
      </div>
    {/if}

    <div class="mndw-installed__toolbar">
      <mndw-input
        class="mndw-installed__search"
        bind:this={searchInput}
        type="search"
        value={query}
        aria-label={hostT('settings.plugin-manager.search-label')}
        placeholder={hostT('settings.plugin-manager.search-placeholder')}
        oninput={onSearch}
      ></mndw-input>
      <mndw-segmented
        class="mndw-installed__filter"
        layout={isMobile ? 'grid' : 'row'}
        label={hostT('settings.plugin-manager.filter-label')}
        value={stateFilter}
        onchange={onStateChange}
      >
        {#each STATE_FILTERS as state (state)}
          <mndw-segment value={state}>
            {stateLabel(state)}
            <span class="mndw-installed__filter-count">{counts[state]}</span>
          </mndw-segment>
        {/each}
      </mndw-segmented>
    </div>

    <p
      class="mndw-installed__results"
      role="status"
    >
      {hostT('settings.plugin-manager.results-count', {shown: visible.length, total: items.length})}
    </p>

    {#if visible.length === 0}
      <div class="mndw-installed__no-matches">
        <p>{hostT('settings.plugin-manager.no-matches')}</p>
        {#if filtered}
          <mndw-button
            class="mndw-installed__clear-filters"
            variant="secondary"
            onclick={clearFilters}
          >
            {hostT('settings.plugin-manager.clear-filters')}
          </mndw-button>
        {/if}
      </div>
    {:else}
      <mndw-accordion
        bind:this={listElement}
        class="mndw-installed__list"
        role="list"
        chevron={isMobile ? 'start' : 'end'}
        multiple
      >
        {#each visible as model (model.item.name)}
          <PluginRow
            {model}
            expanded={expanded.has(model.item.name)}
            confirming={confirmingName === model.item.name}
            highlighted={highlightName === model.item.name}
            deletePackageNames={deletePackagesByName[model.item.name] ?? []}
            deletePackagesLoading={deletePackagesLoadingName === model.item.name}
            deletePackagesLoadFailed={deletePackagesErrorName === model.item.name}
            {capabilityVisible}
            {capabilityAvailable}
            onExpandedChange={(open) => setExpanded(model.item.name, open)}
            onEnable={pinned(onEnable)}
            onDisable={pinned(onDisable)}
            onCapabilityChange={changeCapability}
            onRestart={pinned(onRestart)}
            onDelete={deletePlugin}
            onRequestConfirm={pinned(onRequestConfirm)}
            onCancelConfirm={cancelConfirm}
            {onRefresh}
            onKeepNotice={pinned(onKeepNotice)}
            onUpdate={updatePlugin}
            {installBusy}
            onRetry={retryPlugin}
          />
        {/each}
      </mndw-accordion>
    {/if}
  {/if}
</section>

<style>
.mndw-installed {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.mndw-installed h3,
.mndw-installed p {
  margin: 0;
}

.mndw-installed__toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2) var(--mndw-space-3);
}

.mndw-installed__search {
  flex: 1 1 14rem;
  min-width: 0;
}

.mndw-installed__filter-count {
  margin-inline-start: var(--mndw-space-1);
  opacity: 0.75;
  font-variant-numeric: tabular-nums;
}

.mndw-installed__updates-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2) var(--mndw-space-3);
}

.mndw-installed__updates {
  font: var(--mndw-type-body);
}

.mndw-installed__results {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-installed__no-matches {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-3);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}
</style>
