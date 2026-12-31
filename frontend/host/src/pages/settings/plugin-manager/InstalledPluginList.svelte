<script lang="ts">
import type {PluginCapability} from '@mndw/sdk-internal';
import type {MndwAccordionItem, MndwInput} from '@mndw/ui';
import {onDestroy, onMount, tick, untrack} from 'svelte';
import {SvelteMap, SvelteSet} from 'svelte/reactivity';
import {getInstallVersionWarnings} from '../../../runtime/plugin-lock.js';
import type {RefusedPlugin} from '../../../runtime/mgmt-list-schema.js';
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
import RefusedRow from './RefusedRow.svelte';
import {type PluginFilterRow, compareRows, matchesQuery} from './plugin-filter.js';
import {
  type PluginRowModel,
  type PluginStatus,
  controllerTokenIssue,
  deriveRowStatus,
  isFailedRow,
  withdrawnView,
} from './plugin-row-model.js';
import type {PluginRowState} from './reconcile.js';
import {runtimeStateLabel} from './runtime-state-label.js';
import {type UpdateAllPlan, planUpdateAll} from './update-all.js';

interface Props {
  /** The installed plugins and the ones that wait for their first approval. */
  items: PluginListEntry[];
  /** Installed plugins the daemon refuses: they have no list entry and can only be deleted. */
  refused?: RefusedPlugin[];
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
  /** Opens the approval dialog of a plugin that waits for its first approval or has a staged update. */
  onReview?: (name: string) => void;
  onDeleteRefused?: (name: string, deleteData: boolean) => void;
  /** Installs the repository's version of an installed plugin; resolves when the update dialog is over. */
  onUpdate?: (name: string, version: string) => Promise<{error?: string}>;
  /** True while an upload or another install runs: only one goes at a time. */
  installBusy?: boolean;
  /** Opens the "Update all" dialog for the plan; resolves when the dialog and its run are over. */
  onUpdateAll?: (plan: UpdateAllPlan) => Promise<void>;
  /** Opens "Add plugin"; the empty state's action asks for it. */
  onAddPlugin?: () => void;
  /** True when the last check for new versions failed: a quiet line says so, in the place of the strip of updates. */
  checkFailed?: boolean;
  /** Opens "Add plugin", where the reason of the failed check stands. */
  onShowCheckDetails?: () => void;
}

const TOUCH_EVENTS = ['focusin', 'pointerdown', 'keydown'];

/** Search is for a long list: with up to this many plugins every row is in view, and a search box would only be noise. */
const SEARCH_FROM_COUNT = 20;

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
  refused = [],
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
  onReview = () => {},
  onDeleteRefused = () => {},
  onUpdate = () => Promise.resolve({}),
  installBusy = false,
  onUpdateAll = () => Promise.resolve(),
  onAddPlugin,
  checkFailed = false,
  onShowCheckDetails = () => {},
}: Props = $props();

let retryingPlugins = $state<Record<string, PluginLoadFailureKind>>({});
// The search lives in component state: the settings router only carries the tab path, not a query.
let query = $state('');
let isMobile = $state(false);
let revealName = $state<string | null>(null);
// The row that shows the update ring, and the row that gets it once it is in view.
let highlightName = $state<string | null>(null);
let pendingHighlight: string | null = null;
let highlightTimer: ReturnType<typeof setTimeout> | undefined;
let searchInput: MndwInput | undefined = $state();
let listElement: HTMLElement | undefined = $state();
let titleElement: HTMLElement | undefined = $state();
let sectionElement: HTMLElement | undefined = $state();
let updatesElement: HTMLElement | undefined = $state();
const expanded = new SvelteSet<string>();

onMount(() => {
  const mobileQuery = mobileMediaQuery();
  const handleBreakpointChange = (event: MediaQueryListEvent): void => {
    isMobile = event.matches;
  };

  const markTouched = (): void => {
    touched = true;
  };

  isMobile = mobileQuery.matches;

  mobileQuery.addEventListener('change', handleBreakpointChange);

  for (const type of TOUCH_EVENTS) {
    sectionElement?.addEventListener(type, markTouched, true);
  }

  return () => {
    mobileQuery.removeEventListener('change', handleBreakpointChange);

    for (const type of TOUCH_EVENTS) {
      sectionElement?.removeEventListener(type, markTouched, true);
    }
  };
});

function retryPlugin(name: string): void {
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
  // A plugin that waits for its first approval does not run: whatever its runtime says, it is waiting for the person.
  const status: PluginStatus = item.approval === 'pending'
    ? {kind: 'not-approved', tone: 'warning'}
    : deriveRowStatus(item, blockers, {showLoadFailure, loadFailureReason, restarting, tokenIssue});
  const withdrawn = withdrawnView(item);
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
  };
}

const models = $derived.by(() => items.map(buildModel));

/** One row of the list: an installed or waiting plugin, or one the daemon refuses. */
type ListEntry =
  | {kind: 'plugin'; name: string; filter: PluginFilterRow; model: PluginRowModel}
  | {kind: 'refused'; name: string; filter: PluginFilterRow; refused: RefusedPlugin};

const entries = $derived.by((): ListEntry[] => {
  return [
    ...models.map((model): ListEntry => ({kind: 'plugin', name: model.item.name, filter: filterRow(model), model})),
    ...refused.map((item): ListEntry => ({
      kind: 'refused',
      name: item.name,
      filter: {id: item.name, label: item.label ?? item.name, description: undefined},
      refused: item,
    })),
  ];
});

/**
 * What waits for the person comes first: a decision to make, a plugin the daemon refuses, a plugin that does not work.
 * Then the updates on offer, then the rest.
 */
function openRank(entry: ListEntry): number {
  if (entry.kind === 'refused') {
    return 0;
  }

  const model = entry.model;

  if (model.item.approval === 'pending' || model.item.pendingUpdate !== undefined || isFailedRow(model)) {
    return 0;
  }

  return model.updateVersion !== undefined ? 1 : 2;
}

// What needs a look comes first, judged when the page is opened. A row that is fixed, updated or that fails while the
// page is open keeps its place, so a row never moves under a finger that is about to press it. A plugin that arrives
// while the page is open takes its place at once only while nobody has touched the list (see `placeArrivals`);
// otherwise it sorts with the rest by name and the announcement and the notice tell the person it is there.
const openRanks = new SvelteMap<string, number>(
  untrack(() => entries.map((entry) => [entry.name, openRank(entry)])),
);
// Set by the first focus, press or key inside the list; from then on the order is the person's to read.
let touched = false;

/** True while no one has pressed, focused or opened anything, so a row may move without anyone noticing. */
function listIsUntouched(): boolean {
  return !touched && expanded.size === 0 && confirmingName === null;
}

/**
 * Takes the order once more, for the check that opening the page starts: it finds a new release only after the list is
 * drawn, and an update the person has to scroll to find is no use. Does nothing once the list was touched or a row is
 * open or being deleted, so nothing moves under a finger or a reading eye.
 */
export async function retakeOrder(): Promise<void> {
  await tick();

  if (!listIsUntouched()) {
    return;
  }

  openRanks.clear();

  for (const entry of entries) {
    openRanks.set(entry.name, openRank(entry));
  }
}

interface Arrival {
  key: string;
  name: string;
  text: string;
  /** An update on offer: the only kind that is spoken as a count when there are several. */
  offered?: boolean;
}

/**
 * What a person must hear about when it appears while the page is open: a plugin that waits for its first approval, a
 * staged update that waits for a decision, an update on offer. The key says which one, so the same thing is told once.
 */
const arrivals = $derived.by((): Arrival[] => {
  return models.flatMap((model): Arrival[] => {
    const {item, label} = model;

    if (item.approval === 'pending') {
      return [{
        key: `${item.name}:waiting`,
        name: item.name,
        text: `${label}: ${runtimeStateLabel('not-approved')}`,
      }];
    }

    const found: Arrival[] = [];

    if (item.pendingUpdate !== undefined) {
      found.push({
        key: `${item.name}:staged:${item.pendingUpdate.digest}`,
        name: item.name,
        text: `${label}: ${hostT('settings.plugin-manager.update-waiting', {to: item.pendingUpdate.version})}`,
      });
    }

    if (model.updateVersion !== undefined && model.updateVersion !== item.pendingUpdate?.version) {
      found.push({
        key: `${item.name}:offered:${model.updateVersion}`,
        name: item.name,
        offered: true,
        text: `${label}: ${hostT('settings.plugin-manager.update-available', {version: model.updateVersion})}`,
      });
    }

    return found;
  });
});
// The words of the live region. The region itself is always in the page, so a text put into it is spoken.
let announcement = $state('');
// The line about a failed check has its own always-present region: it is spoken once, when the line appears.
let checkAnnouncement = $state('');
const knownArrivals = new SvelteSet<string>(untrack(() => arrivals.map((arrival) => arrival.key)));

// A row the page has not seen yet gets its place at once, but only while the list is untouched; a touched list keeps
// its order and the new row sorts with the rest by name. What arrives and waits for a decision is spoken by the live
// region, by name; offers are spoken by name for one and as the count the strip shows for more. A name that left is
// forgotten, and a thing that comes back is told again.
$effect(() => {
  const present = entries;
  const current = arrivals;

  untrack(() => {
    const untouched = listIsUntouched();

    for (const name of [...openRanks.keys()]) {
      if (!present.some((entry) => entry.name === name)) {
        openRanks.delete(name);
      }
    }

    for (const entry of present) {
      if (untouched && !openRanks.has(entry.name)) {
        openRanks.set(entry.name, openRank(entry));
      }
    }

    const fresh = current.filter((arrival) => !knownArrivals.has(arrival.key));

    knownArrivals.clear();

    for (const arrival of current) {
      knownArrivals.add(arrival.key);
    }

    if (fresh.length === 0) {
      return;
    }

    // Emptied first, so the same words said twice in a row are spoken twice.
    announcement = '';

    const offers = fresh.filter((arrival) => arrival.offered);
    const named = offers.length >= 2 ? fresh.filter((arrival) => !arrival.offered) : fresh;
    // Twelve offers read out by name would be a wall of words; the row of each says its own.
    const spoken = [
      ...named.map((arrival) => arrival.text),
      ...(offers.length >= 2 ? [hostT('settings.plugin-manager.updates-count', {count: updateCount})] : []),
    ].join('. ');

    void tick().then(() => {
      announcement = spoken;
    });
  });
});

/** Focus that fell to the page (its element is gone) goes to `target`; focus that is anywhere else stays. */
function refocusIfLost(target: HTMLElement | undefined): void {
  if (document.activeElement === null || document.activeElement === document.body) {
    target?.focus({preventScroll: true});
  }
}

/**
 * Focus that fell to the page goes back into the list: to the Review button of the named row, else to the row, else to
 * the list's heading, so a keyboard user continues from the list and not from the top of the page.
 */
export async function keepFocus(name?: string): Promise<void> {
  await tick();

  const row = name === undefined
    ? null
    : listElement?.querySelector<MndwAccordionItem>(`[data-plugin="${CSS.escape(name)}"]`);

  refocusIfLost(
    row?.querySelector<HTMLElement>('.mndw-installed__review')
      ?? row?.shadowRoot?.querySelector<HTMLElement>('[part="trigger"]')
      ?? titleElement,
  );
}

const sorted = $derived.by(() => {
  return [...entries].sort((left, right) => {
    const byRank = (openRanks.get(left.name) ?? 2) - (openRanks.get(right.name) ?? 2);

    return byRank || compareRows(left.filter, right.filter, appState.locale);
  });
});
const updateCount = $derived(models.filter((model) => model.updateVersion !== undefined).length);
// Every plugin row in list order, whatever the search shows: the dialog names what one confirmation covers.
const updatePlan = $derived(
  planUpdateAll(sorted.flatMap((entry) => entry.kind === 'plugin' ? [entry.model] : [])),
);
// One confirmation saves clicks only when it covers two updates; with one, the row's own button does the same.
const canUpdateAll = $derived(updatePlan.plain.length >= 2);
const rowCount = $derived(items.length + refused.length);

// With no plugin installed there is nothing to update, so the line stays out of the empty list.
const checkLineShown = $derived(checkFailed && rowCount > 0);

// Runs when the line appears or goes away, not on every render: the text is put into the region once per appearance.
$effect(() => {
  const shown = checkLineShown;

  untrack(() => {
    checkAnnouncement = '';

    if (shown) {
      void tick().then(() => {
        checkAnnouncement = hostT('settings.plugin-manager.updates-check-failed');
      });
    }
  });
});

const searchShown = $derived(rowCount > SEARCH_FROM_COUNT);
const visible = $derived.by(() => {
  const needle = searchShown ? query : '';

  return sorted.filter((entry) => matchesQuery(entry.filter, needle));
});

function onSearch(event: Event): void {
  query = (event.currentTarget as MndwInput).value;
}

function clearSearch(): void {
  query = '';

  if (searchInput !== undefined) {
    searchInput.value = '';
  }
}

/** One dialog for the plain updates. */
async function updateAll(): Promise<void> {
  const plan = updatePlan;

  if (installBusy || plan.plain.length < 2) {
    return;
  }

  await onUpdateAll(plan);
  await tick();

  // The dialog gives focus back to the button; when the updates are done the button is gone, and the count (or the
  // title, with no update left) takes the focus so it does not fall to the page.
  refocusIfLost(updatesElement ?? titleElement);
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
 * Clear the search, open the plugin's row and scroll it into view once it is in the list. `highlight` also rings the
 * row for a moment, for a plugin whose update just landed.
 */
export function reveal(name: string, options: {highlight?: boolean} = {}): void {
  clearSearch();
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
  bind:this={sectionElement}
>
  <!-- The heading is for assistive technology: the tab's own h2 "Plugins" is above, and the rows are level 4 under it. -->
  <h3
    id="mndw-installed-title"
    class="mndw-visually-hidden"
    tabindex="-1"
    bind:this={titleElement}
  >
    {hostT('settings.plugin-manager.installed-title')}
  </h3>

  <!-- Always in the page, so a text put into it is spoken: a region that appears together with its text is not. -->
  <div
    class="mndw-visually-hidden mndw-installed__announcer"
    role="status"
  >
    {announcement}
  </div>
  <div
    class="mndw-visually-hidden"
    role="status"
  >
    {checkAnnouncement}
  </div>

  {#if rowCount === 0}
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
        onclick={() => onAddPlugin?.()}
      >
        {hostT('settings.plugin-manager.add-plugin')}
      </mndw-button>
    </mndw-empty-state>
  {:else}
    {#if canUpdateAll}
      <div class="mndw-installed__updates-bar">
        <p
          class="mndw-installed__updates"
          tabindex="-1"
          bind:this={updatesElement}
        >
          {hostT('settings.plugin-manager.updates-count', {count: updateCount})}
        </p>
        <mndw-button
          class="mndw-installed__update-all"
          variant="primary"
          disabled={installBusy}
          onclick={() => void updateAll()}
        >
          {hostT('settings.plugin-manager.update-all')}
        </mndw-button>
      </div>
    {/if}

    {#if checkLineShown}
      <!-- Quiet on purpose: the reason is in "Add plugin". The sentence is not a live region; its twin above is. -->
      <p class="mndw-installed__check-failed">
        <span id="mndw-installed-check-failed">{hostT('settings.plugin-manager.updates-check-failed')}</span>
        <button
          type="button"
          class="mndw-link mndw-installed__check-details"
          aria-describedby="mndw-installed-check-failed"
          onclick={() => onShowCheckDetails()}
        >
          {hostT('settings.plugin-manager.updates-check-details')}
        </button>
      </p>
    {/if}

    {#if searchShown}
      <mndw-input
        class="mndw-installed__search"
        bind:this={searchInput}
        type="search"
        value={query}
        aria-label={hostT('settings.plugin-manager.search-label')}
        placeholder={hostT('settings.plugin-manager.search-placeholder')}
        oninput={onSearch}
      ></mndw-input>
    {/if}

    {#if visible.length === 0}
      <p
        class="mndw-installed__no-matches"
        role="status"
      >
        {hostT('settings.plugin-manager.no-matches')}
      </p>
    {:else}
      <mndw-accordion
        bind:this={listElement}
        class="mndw-installed__list"
        role="list"
        chevron={isMobile ? 'start' : 'end'}
        multiple
      >
        {#each visible as entry (entry.name)}
          {#if entry.kind === 'refused'}
            <RefusedRow
              item={entry.refused}
              label={entry.filter.label}
              expanded={expanded.has(entry.name)}
              confirming={confirmingName === entry.name}
              row={rowStateFor(entry.name)}
              onExpandedChange={(open) => setExpanded(entry.name, open)}
              onDelete={onDeleteRefused}
              {onRequestConfirm}
              {onCancelConfirm}
              {onRefresh}
              {onKeepNotice}
            />
          {:else}
            {@const model = entry.model}
            <PluginRow
              {model}
              expanded={expanded.has(model.item.name)}
              confirming={confirmingName === model.item.name}
              highlighted={highlightName === model.item.name}
              compact={isMobile}
              updateIsPrimary={!canUpdateAll}
              deletePackageNames={deletePackagesByName[model.item.name] ?? []}
              deletePackagesLoading={deletePackagesLoadingName === model.item.name}
              deletePackagesLoadFailed={deletePackagesErrorName === model.item.name}
              {capabilityVisible}
              {capabilityAvailable}
              onExpandedChange={(open) => setExpanded(model.item.name, open)}
              {onEnable}
              {onDisable}
              {onCapabilityChange}
              {onRestart}
              {onDelete}
              {onRequestConfirm}
              {onCancelConfirm}
              {onRefresh}
              {onKeepNotice}
              {onUpdate}
              {onReview}
              {installBusy}
              onRetry={retryPlugin}
            />
          {/if}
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

/* Air above and below the row head: on touch the chevron and the switch each keep their 44px tap area and at least
   8px stand between those of neighboring rows. A mouse gets a little less. */
.mndw-installed :global(.mndw-installed__item)::part(header) {
  padding-block: 0.125rem;
}

@media (pointer: coarse) {
  .mndw-installed :global(.mndw-installed__item)::part(header) {
    padding-block: var(--mndw-space-1);
  }
}

/* The strip is only there when one confirmation updates two plugins or more. One line at every width: the count and
   the button do not wrap. */
.mndw-installed__updates-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--mndw-space-3);
  padding: var(--mndw-space-2) var(--mndw-space-3);
  border: var(--mndw-border-w) solid var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  background: var(--mndw-surface-raised);
}

.mndw-installed__updates {
  font: var(--mndw-type-body);
}

.mndw-installed__update-all {
  flex: none;
  white-space: nowrap;
}

.mndw-installed__check-failed {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}

/* The action reads as a link, in the size and weight of the sentence around it, and keeps a touch-sized target. */
.mndw-installed__check-details {
  min-height: var(--mndw-target-min);
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
}

.mndw-installed__no-matches {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}
</style>
