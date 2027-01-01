<script lang="ts">
import {
  type MndwButton,
  type MndwButtonVariant,
  type MndwIconName,
  type MndwInput,
  type MndwRowExpandDetail,
  type MndwSelectionChangeDetail,
  type MndwSortChangeDetail,
  type MndwTabChangeDetail,
  type MndwTable,
  type SortState,
  column,
} from '@mndw/ui';
import {svelteCell} from '@mndw/ui-svelte';
import {onDestroy, onMount, tick} from 'svelte';
import {untrack} from 'svelte';
import {SvelteMap, SvelteSet} from 'svelte/reactivity';
import {OpkgError, dependencyConflictDetail} from '../../services/opkg-client.js';
import type {PackageEntry} from '../../services/opkg-client.js';
import {confirmHost} from '../../services/overlay/host-overlay.js';
import {getHostServices} from '../../host-services-context.js';
import {appState} from '../../state/app.svelte.js';
import {HOST_PATHS} from '../../router/host-routes.js';
import PackageNameCell from './PackageNameCell.svelte';
import PackageVersionCell from './PackageVersionCell.svelte';
import PackageStatusCell from './PackageStatusCell.svelte';
import {packageActionsRenderer} from './package-actions-renderer.svelte.js';
import {isProtectedPackage} from './package-protection.js';
import type {PackageCellRow, PackageRowAction} from './package-actions-renderer.svelte.js';
import {packageDetailRenderer} from './package-detail-renderer.svelte.js';
import type {PackageDetailCache, PackageDetailState} from './PackageDetailCell.svelte';
import {compareVersions} from './compare-versions.js';
import {observeCompactPanelWidth} from './panel-width.js';

interface Props {
  now?: () => Date;
}

interface ActionFocusTarget {
  packageName: string;
  source: 'primary' | 'detail';
}

type PackageAction = 'install' | 'remove' | 'upgrade';

interface PackageRow extends PackageEntry {
  busyAction?: PackageAction;
  actionsDisabled: boolean;
  compact: boolean;
}

const PACKAGE_LIST_TOAST_KEY = 'packages.list';
const PACKAGE_REFRESH_TOAST_KEY = 'packages.refresh';

function packageActionToastKey(
  action: 'install' | 'remove' | 'upgrade',
): string {
  return `packages.${action}`;
}

let {now = () => new Date()}: Props = $props();
let panelElement: HTMLElement;
let compactLayout = $state(false);
const hostServices = getHostServices();
const toast = hostServices.toast;
const hostT = hostServices.locale.hostT;
const opkgClient = hostServices.opkgClient;
let packages = $state<PackageEntry[]>([]);
let metadataUpdatedAt = $state<string | null>(null);
let freshnessComputedAt = $state<Date | null>(null);
let checked = new SvelteSet<string>();
let filter = $state('');
let filterMode = $state<'all' | 'installed' | 'updates'>('installed');
let filterVersion = $state(0);
let listLoading = $state(true);
let checking = $state(false);
let checkFailed = $state(false);
let refreshButton: MndwButton | undefined = $state();
let busyAction = $state<PackageAction | null>(null);
let busyNames = new SvelteSet<string>();
let loadError = $state(false);
let loadErrorMessage = $state('');
let tableElement = $state<MndwTable<unknown> | null>(null);
let searchInput: HTMLElement | undefined;
let selectionRow: HTMLElement | undefined;
let filterSequence = 0;
let destroyed = false;

onDestroy(() => {
  destroyed = true;
});

// @dprint-ignore
const detailCache: PackageDetailCache = new SvelteMap<string, PackageDetailState>();

let detailGeneration = 0;

const opkgBusy = $derived(checking || busyNames.size > 0);
const rows = $derived.by(() =>
  packages.map((pkg): PackageRow => ({
    ...pkg,
    ...(busyNames.has(pkg.name) && busyAction !== null ? {busyAction} : {}),
    actionsDisabled: opkgBusy,
    compact: compactLayout,
  }))
);
const filtered = $derived.by(() =>
  rows.filter((p) => {
    if (
      filterMode === 'installed' && p.status === 'available'
    ) { return false; }
    if (filterMode === 'updates' && p.status !== 'update_available') {
      return false;
    }
    const query = filter.toLowerCase();
    return p.name.toLowerCase().includes(query)
      || p.description.toLowerCase().includes(query);
  })
);
const selectedCount = $derived(checked.size);
const updateCount = $derived(
  packages.filter((p) => p.status === 'update_available').length,
);
const selected = $derived([...checked]);
const selectedPackages = $derived(
  packages.filter((pkg) => checked.has(pkg.name)),
);
const selectedInstallCount = $derived(
  selectedPackages.filter((pkg) => pkg.status === 'available').length,
);
const selectedRemoveCount = $derived(
  selectedPackages.filter((pkg) => pkg.status !== 'available' && !isProtectedPackage(pkg.name)).length,
);
const selectedUpdateCount = $derived(
  selectedPackages.filter((pkg) => pkg.status === 'update_available' && !isProtectedPackage(pkg.name)).length,
);
const freshnessLabel = $derived.by(() => {
  if (metadataUpdatedAt === null) { return hostT('packages.never-refreshed'); }
  if (freshnessComputedAt === null) { return ''; }
  const ageMs = Math.max(
    0,
    freshnessComputedAt.getTime() - Date.parse(metadataUpdatedAt),
  );

  if (ageMs < 60_000) {
    return hostT('packages.just-now');
  }

  const relativeTime = new Intl.RelativeTimeFormat(
    appState.locale,
    {
      numeric: 'auto',
    },
  );
  const ageMinutes = Math.floor(ageMs / 60_000);

  if (ageMinutes < 60) {
    return hostT(
      'packages.refreshed-ago',
      {
        age: relativeTime.format(-ageMinutes, 'minute'),
      },
    );
  }

  const ageHours = Math.floor(ageMs / 3_600_000);

  if (ageHours < 24) {
    return hostT(
      'packages.refreshed-ago',
      {
        age: relativeTime.format(-ageHours, 'hour'),
      },
    );
  }

  const ageDays = Math.floor(ageMs / 86_400_000);
  return hostT(
    'packages.refreshed-ago',
    {
      age: relativeTime.format(-ageDays, 'day'),
    },
  );
});
const freshnessStale = $derived.by(() => {
  if (metadataUpdatedAt === null || freshnessComputedAt === null) {
    return false;
  }
  return freshnessComputedAt.getTime() - Date.parse(metadataUpdatedAt)
    > 60 * 60 * 1000;
});
type RowState = 'never' | 'old' | 'fresh' | 'checking' | 'failed';

const rowState = $derived.by((): RowState => {
  if (checking) { return 'checking'; }
  if (checkFailed) { return 'failed'; }
  if (metadataUpdatedAt === null) { return 'never'; }

  return freshnessStale ? 'old' : 'fresh';
});
const ROW_ICONS: Record<RowState, MndwIconName> = {
  never: 'circle-alert',
  old: 'circle-alert',
  fresh: 'info',
  checking: 'info',
  failed: 'circle-x',
};
const rowText = $derived.by(() => {
  if (rowState === 'checking') { return hostT('packages.checking'); }
  if (rowState === 'failed') { return hostT('packages.check-failed'); }

  return freshnessLabel;
});
// Every text the row can show, laid over the visible one in a single grid cell: the row is as high as the longest of
// them wraps, so a state change moves nothing below it, whatever the width, language or text size.
const rowReserves = $derived([
  ...new Set([
    freshnessLabel,
    hostT('packages.never-refreshed'),
    hostT('packages.just-now'),
    hostT('packages.checking'),
    hostT('packages.check-failed'),
  ]),
]);

async function showAllPackages(): Promise<void> {
  if (filter !== '' || filterMode !== 'all') {
    filterVersion += 1;
  }
  filter = '';
  filterMode = 'all';

  await tick();
  searchInput?.focus();
}

function invalidateDetailCache(): void {
  detailGeneration += 1;

  detailCache.clear();
}

function loadDetail(name: string): void {
  if (detailCache.has(name)) {
    return;
  }

  const generation = detailGeneration;
  const promise = opkgClient.info(name);

  detailCache.set(name, {status: 'pending', promise});
  void promise.then((info) => {
    if (
      generation === detailGeneration
      && detailCache.get(name)?.status === 'pending'
    ) {
      detailCache.set(name, {status: 'success', info});
    }
  }).catch((reason: unknown) => {
    if (
      generation === detailGeneration
      && detailCache.get(name)?.status === 'pending'
    ) {
      detailCache.set(
        name,
        {
          status: 'failure',
          message: reason instanceof OpkgError
            ? reason.message
            : hostT('packages.detail-failed'),
        },
      );
    }
  });
}

function retryDetail(name: string): void {
  if (detailCache.get(name)?.status !== 'failure') {
    return;
  }

  detailCache.delete(name);
  loadDetail(name);
}

async function fetchPackages(
  showLoading = packages.length === 0,
): Promise<void> {
  if (showLoading) {
    listLoading = true;
  }

  try {
    const result = await opkgClient.list();
    if (destroyed) {
      return;
    }
    packages = result.packages;
    metadataUpdatedAt = result.metadataUpdatedAt;
    freshnessComputedAt = now();

    invalidateDetailCache();

    loadError = false;
    loadErrorMessage = '';

    checked.clear();
    toast.dismissKey(PACKAGE_LIST_TOAST_KEY);
  } catch (error) {
    if (destroyed) {
      return;
    }
    loadError = true;
    loadErrorMessage = error instanceof OpkgError
      ? error.message
      : hostT('packages.load-failed');
  } finally {
    if (!destroyed) {
      listLoading = false;
    }
  }
}

async function runAction(
  action: 'install' | 'remove' | 'upgrade',
  pkgFilter: (p: PackageEntry) => boolean,
): Promise<void> {
  const names = Array.from(checked).filter((name) => {
    const pkg = packages.find((p) => p.name === name);
    return pkg !== undefined && pkgFilter(pkg);
  });
  if (names.length === 0) { return; }
  if (opkgBusy) { return; }
  if (action === 'remove') {
    const confirmed = await confirmHost(
      hostServices.hostOverlay,
      {
        title: hostT('packages.confirm-remove-title'),
        message: hostT('packages.confirm-remove', {names: names.join(', ')}),
        confirmLabel: hostT('packages.remove'),
        danger: true,
      },
    );
    if (destroyed) {
      return;
    }
    if (confirmed) { await executeAction('remove', names, undefined, true); }
    return;
  }
  await executeAction(action, names, undefined, true);
}

const installable = (pkg: PackageEntry): boolean => pkg.status === 'available';
const updatable = (pkg: PackageEntry): boolean => pkg.status === 'update_available' && !isProtectedPackage(pkg.name);
const removable = (pkg: PackageEntry): boolean => pkg.status !== 'available' && !isProtectedPackage(pkg.name);

const installSelected = (): void => void runSelectionAction('install', installable);
const updateSelected = (): void => void runSelectionAction('upgrade', updatable);
const removeSelected = (): void => void runSelectionAction('remove', removable);

/**
 * Runs a bulk action. The button that started it is disabled while it runs and the ticks are gone when it ends, so
 * its keyboard user would be left on `body`; the search field is the nearest control that is always there.
 */
async function runSelectionAction(
  action: 'install' | 'remove' | 'upgrade',
  pkgFilter: (p: PackageEntry) => boolean,
): Promise<void> {
  const fromKeyboard = selectionRowHasKeyboardFocus();

  await runAction(action, pkgFilter);

  if (fromKeyboard && !destroyed && checked.size === 0) {
    await tick();
    searchInput?.focus();
  }
}

function selectionRowHasKeyboardFocus(): boolean {
  const active = document.activeElement;

  return active instanceof HTMLElement
    && selectionRow?.contains(active) === true
    && active.shadowRoot?.activeElement?.matches(':focus-visible') === true;
}

async function executeAction(
  action: 'install' | 'remove' | 'upgrade',
  names: string[],
  focusTarget?: ActionFocusTarget,
  clearSelectionOnFinish = false,
): Promise<void> {
  if (names.length === 0 || opkgBusy) { return; }
  busyAction = action;

  busyNames.clear();
  for (const name of names) { busyNames.add(name); }
  const actionKey = action === 'install'
    ? 'packages.installing'
    : action === 'remove'
    ? 'packages.removing'
    : 'packages.updating';
  const toastKey = packageActionToastKey(action);
  try {
    let successMessage: string | undefined;
    try {
      const result = action === 'install'
        ? await opkgClient.install(names)
        : action === 'remove'
        ? await opkgClient.remove(names)
        : await opkgClient.upgrade(names);
      successMessage = result.message;
    } catch (error) {
      if (destroyed) {
        return;
      }
      toast.error(actionErrorMessage(error, actionKey), {key: toastKey});
    }
    if (destroyed) {
      return;
    }
    await fetchPackages(false);
    if (destroyed) {
      return;
    }
    if (successMessage !== undefined) {
      toast.success(successMessage, {key: toastKey});
    }
  } finally {
    if (clearSelectionOnFinish) {
      checked.clear();
    }
    if (!destroyed) {
      busyNames.clear();

      busyAction = null;
    }
    if (!destroyed && focusTarget !== undefined) {
      await restoreActionFocus(focusTarget);
    }
  }
}

async function restoreActionFocus(target: ActionFocusTarget): Promise<void> {
  await tick();
  if (destroyed) {
    return;
  }

  const table = tableElement as MndwTable<PackageEntry> | null;

  if (table !== null) {
    await table.updateComplete;
  }

  await tick();

  const packageActions = [
    ...document.querySelectorAll<HTMLElement & {disabled: boolean}>(
      'mndw-button[data-package][data-package-action]',
    ),
  ].filter((button) => {
    return button.dataset.package === target.packageName && !button.disabled;
  });
  const targetAction = packageActions.find((button) => {
    return button.dataset.packageAction === target.source;
  });
  const action = targetAction
    ?? packageActions[0]
    ?? document.querySelector<HTMLElement>(
      '.packages-panel .status-row mndw-button',
    );

  action?.focus();
}

function actionErrorMessage(error: unknown, actionKey: string): string {
  if (!(error instanceof OpkgError)) {
    return hostT('packages.action-failed', {action: hostT(actionKey)});
  }

  const conflict = dependencyConflictDetail(error);

  if (conflict === undefined) {
    return error.message;
  }

  if (conflict.dependents.length > 0) {
    return hostT(
      'packages.dependency-conflict',
      {
        package: conflict.package,
        dependents: conflict.dependents.join(', '),
      },
    );
  }

  return hostT(
    'packages.dependency-conflict-generic',
    {
      package: conflict.package,
    },
  );
}

async function handleRefresh(): Promise<void> {
  if (opkgBusy) { return; }
  // A disabled button drops the focus in every browser; the keyboard user gets it back when the check is over. A tap
  // or a click does not get it back: the ring and the hint would stay on the button after the finger left.
  const hadFocus = refreshButton?.shadowRoot?.activeElement?.matches(':focus-visible') === true;

  checking = true;
  checkFailed = false;
  try {
    const result = await opkgClient.update();
    if (destroyed) {
      return;
    }
    await fetchPackages(false);
    if (destroyed) {
      return;
    }
    toast.success(result.message, {key: PACKAGE_REFRESH_TOAST_KEY});
  } catch (error) {
    if (destroyed) {
      return;
    }
    checkFailed = true;

    toast.error(
      error instanceof OpkgError ? error.message : hostT('app.error'),
      {key: PACKAGE_REFRESH_TOAST_KEY},
    );
  } finally {
    if (!destroyed) {
      checking = false;

      if (hadFocus) {
        await restoreRefreshFocus();
      }
    }
  }
}

async function restoreRefreshFocus(): Promise<void> {
  await tick();
  await refreshButton?.updateComplete;

  if (!destroyed && document.activeElement === document.body) {
    refreshButton?.focus();
  }
}

function handleFilterChange(event: CustomEvent<MndwTabChangeDetail>): void {
  const value = event.detail.value;
  if (
    (value === 'all' || value === 'installed' || value === 'updates')
    && value !== filterMode
  ) {
    filterMode = value;
    filterVersion += 1;
  }
}

function handleSearchChange(event: Event): void {
  const value = (event.currentTarget as MndwInput).value;

  if (filter !== value) {
    filter = value;
    filterVersion += 1;
  }
}

async function removeOne(
  name: string,
  source: ActionFocusTarget['source'] = 'primary',
): Promise<void> {
  const confirmed = await confirmHost(
    hostServices.hostOverlay,
    {
      title: hostT('packages.confirm-remove-title'),
      message: hostT('packages.confirm-remove', {names: name}),
      confirmLabel: hostT('packages.remove'),
      danger: true,
    },
  );
  if (destroyed) {
    return;
  }
  if (confirmed) {
    await executeAction('remove', [name], {packageName: name, source});
  }
}

const STATUS_ORDER: Record<PackageEntry['status'], number> = {
  installed: 0,
  update_available: 1,
  available: 2,
};
const nameRenderer = svelteCell<PackageCellRow, string>()(PackageNameCell);
const versionRenderer = svelteCell<PackageEntry, string>()(PackageVersionCell);
const statusRenderer = svelteCell<PackageEntry, PackageEntry['status']>()(
  PackageStatusCell,
);
const packageDetailCellRenderer = packageDetailRenderer({cache: detailCache, load: loadDetail, retry: retryDetail,
  onRemove: (name) => removeOne(name, 'detail')});
const packageActionsCellRenderer = packageActionsRenderer(
  (action: PackageRowAction, name: string) => {
    if (opkgBusy) { return; }

    if (action === 'remove') {
      void removeOne(name);
      return;
    }

    void executeAction(action, [name], {packageName: name, source: 'primary'});
  },
  () => {
    void hostServices.router.current?.navigate(
      HOST_PATHS.settingsTab['self-update'],
    );
  },
);
// The widest action label (6.5rem) and the space PackageActionsCell keeps before its action in a compact row.
const COMPACT_ACTIONS_WIDTH = 'calc(6.5rem + var(--mndw-space-2))';
const columns = $derived.by(() => [
  column<PackageCellRow>()({
    id: 'name',
    label: hostT('packages.package'),
    accessor: (row) => row.name,
    sortable: true,
    ...(compactLayout ? {} : {width: '11.25rem'}),
    renderer: nameRenderer,
  }),
  column<PackageCellRow>()({
    id: 'version',
    label: hostT('packages.version'),
    accessor: (row) => row.version,
    sortable: true,
    comparator: compareVersions,
    renderer: versionRenderer,
  }),
  column<PackageCellRow>()({
    id: 'status',
    label: hostT('packages.status'),
    accessor: (row) => row.status,
    sortable: true,
    comparator: (a, b) => STATUS_ORDER[a] - STATUS_ORDER[b],
    renderer: statusRenderer,
  }),
  column<PackageCellRow>()({
    id: 'actions',
    label: '',
    ...(compactLayout ? {width: COMPACT_ACTIONS_WIDTH} : {}),
    renderer: packageActionsCellRenderer,
  }),
]);
const hiddenColumns = $derived(compactLayout ? ['version', 'status'] : []);
let expanded = new SvelteSet<string>();
let sortState = $state<SortState | null>(null);
const tableLabels = $derived.by(() => ({
  expandRow: (name: string) => hostT('packages.expand', {name}),
  collapseRow: (name: string) => hostT('packages.collapse', {name}),
}));

function handleSelectionChange(
  event: CustomEvent<MndwSelectionChangeDetail>,
): void {
  checked.clear();
  for (const key of event.detail.selected) { checked.add(key); }
}

function handleSortChange(event: CustomEvent<MndwSortChangeDetail>): void {
  sortState = event.detail.sort;
}

function handleRowExpand(event: CustomEvent<MndwRowExpandDetail>): void {
  expanded.clear();
  for (const key of event.detail.expanded) { expanded.add(key); }
}

$effect(() => {
  const visible = new Set(filtered.map((pkg) => pkg.name));

  untrack(() => {
    const drop = [...expanded].filter((key) => !visible.has(key));

    for (const key of drop) { expanded.delete(key); }
  });
});

$effect(() => {
  const currentFilterVersion = filterVersion;
  const firstKey = untrack(() => filtered[0]?.name);
  const table = tableElement as MndwTable<PackageEntry> | null;
  const sequence = ++filterSequence;

  if (firstKey === undefined || table === null) {
    return;
  }

  void (async () => {
    await table.updateComplete;

    if (
      sequence !== filterSequence
      || currentFilterVersion !== filterVersion
      || untrack(() => filtered[0]?.name) !== firstKey
    ) {
      return;
    }

    table.scrollToRow(firstKey, {align: 'start'});
  })();
});

onMount(() => {
  void fetchPackages();
  return observeCompactPanelWidth(
    panelElement,
    (compact) => {
      compactLayout = compact;
    },
  );
});
</script>

<section
  bind:this={panelElement}
  class="packages-panel"
  class:compact={compactLayout}
  data-locale={appState.locale}
>
  <div
    class="status-row mndw-table-controls"
    data-state={rowState}
  >
    <mndw-icon
      class="status-icon"
      name={ROW_ICONS[rowState]}
      aria-hidden="true"
    ></mndw-icon>
    <span class="status-texts">
      <span
        class="status-text"
        aria-live="polite"
        aria-atomic="true"
      >{rowText}</span>
      {#each rowReserves as reserve (reserve)}
        <span
          class="status-text status-reserve"
          aria-hidden="true"
        >{reserve}</span>
      {/each}
    </span>
    <!-- One button in both layouts, so a resize keeps its focus. The icon alone needs a name and a hint. -->
    <mndw-tooltip text={compactLayout ? hostT('packages.refresh') : ''}>
      <mndw-button
        bind:this={refreshButton}
        class="check-button"
        variant="secondary"
        aria-label={compactLayout ? hostT('packages.refresh') : undefined}
        disabled={opkgBusy}
        onclick={() => void handleRefresh()}
      >
        <mndw-icon
          class="check-icon"
          class:spinning={checking}
          name="refresh-cw"
        ></mndw-icon>
        {#if !compactLayout}{hostT('packages.refresh')}{/if}
      </mndw-button>
    </mndw-tooltip>
  </div>
  <div class="filter-row mndw-table-controls">
    <mndw-tabs
      value={filterMode}
      onmndwtabchange={handleFilterChange}
    >
      <mndw-tab id="all">{hostT('packages.all')}</mndw-tab>
      <mndw-tab id="installed">{hostT('packages.installed')}</mndw-tab>
      <mndw-tab id="updates">{hostT('packages.updates', {count: updateCount})}</mndw-tab>
    </mndw-tabs>
    <mndw-field
      class="search-field"
      label={hostT('packages.search-label')}
    >
      <mndw-input
        bind:this={searchInput}
        type="search"
        value={filter}
        aria-label={hostT('packages.search-label')}
        placeholder={hostT('packages.search')}
        oninput={handleSearchChange}
      ></mndw-input>
    </mndw-field>
  </div>
  {#snippet iconAction(icon: MndwIconName, key: string, count: number, variant: MndwButtonVariant, run: () => void)}
    <mndw-tooltip text={hostT('packages.action-count', {action: hostT(key), count})}>
      <mndw-button
        class="selection-icon-button"
        {variant}
        aria-label={hostT('packages.action-count', {action: hostT(key), count})}
        disabled={opkgBusy || count === 0}
        onclick={run}
      >
        <mndw-icon name={icon}></mndw-icon>
        <span class="selection-icon-count">{count}</span>
      </mndw-button>
    </mndw-tooltip>
  {/snippet}
  <div
    bind:this={selectionRow}
    class="selection-row mndw-table-controls"
    class:selection-grid={compactLayout}
  >
    {#if compactLayout}
      <!-- Both cells stand in one grid cell, so the row is as high as the taller of them and the list below it does not
           move when the first package is ticked. The one not shown is hidden and inert: no tab stop, no reading. -->
      <div
        class="selection-cell"
        class:selection-cell-off={selectedCount > 0}
        inert={selectedCount > 0}
      >
        <span class="selection-hint">{hostT('packages.selection-hint')}</span>
      </div>
      <div
        class="selection-cell selection-actions"
        class:selection-cell-off={selectedCount === 0}
        inert={selectedCount === 0}
      >
        <span
          class="selected-count selection-count-text"
          aria-hidden="true"
        >{hostT('packages.selection-count', {count: selectedCount})}</span>
        {@render iconAction('download', 'packages.install', selectedInstallCount, 'secondary', installSelected)}
        {@render iconAction('circle-arrow-up', 'packages.update', selectedUpdateCount, 'secondary', updateSelected)}
        {@render iconAction('trash', 'packages.remove', selectedRemoveCount, 'danger', removeSelected)}
      </div>
    {:else if selectedCount === 0}
      <span class="selection-hint">{hostT('packages.selection-hint')}</span>
    {:else}
      <span
        class="selected-count"
        aria-hidden="true"
      >{hostT('packages.selection-count', {count: selectedCount})}</span>
      {#if selectedInstallCount > 0}
        <mndw-button
          variant="primary"
          disabled={opkgBusy}
          onclick={installSelected}
        >{
          hostT(
            'packages.action-count',
            {
              action: hostT('packages.install'),
              count: selectedInstallCount,
            },
          )
        }</mndw-button>
      {/if}
      {#if selectedUpdateCount > 0}
        <mndw-button
          variant="primary"
          disabled={opkgBusy}
          onclick={updateSelected}
        >{
          hostT(
            'packages.action-count',
            {
              action: hostT('packages.update'),
              count: selectedUpdateCount,
            },
          )
        }</mndw-button>
      {/if}
      {#if selectedRemoveCount > 0}
        <mndw-button
          variant="danger"
          disabled={opkgBusy}
          onclick={removeSelected}
        >{
          hostT(
            'packages.action-count',
            {
              action: hostT('packages.remove'),
              count: selectedRemoveCount,
            },
          )
        }</mndw-button>
      {/if}
      <mndw-button
        variant="secondary"
        disabled={opkgBusy}
        onclick={() => checked.clear()}
      >{hostT('packages.clear-selection')}</mndw-button>
    {/if}
    <!-- The one place that says the count; the visible copies are hidden from a reader, so a change is said once. -->
    <span
      class="mndw-visually-hidden"
      role="status"
    >{selectedCount > 0 ? hostT('packages.selection-count', {count: selectedCount}) : ''}</span>
  </div>
  <div class="table-wrap">
    {#if loadError}
      <div
        class="mndw-alert mndw-alert--danger package-load-error"
        role="alert"
      >
        <p>{loadErrorMessage}</p>
        <mndw-button
          variant="secondary"
          disabled={opkgBusy || listLoading}
          onclick={() => void fetchPackages()}
        >{hostT('common.retry')}</mndw-button>
      </div>
    {/if}
    {#if listLoading && packages.length === 0}
      <div class="msg-cell">
        <mndw-spinner label={hostT('packages.loading')}></mndw-spinner>
      </div>
    {:else if !(loadError && packages.length === 0)}
      {#if filtered.length === 0}
        <mndw-empty-state
          compact
          icon={packages.length === 0 ? 'app-window' : 'search'}
          heading={hostT(
            packages.length === 0 ? 'packages.empty' : 'packages.no-match',
          )}
          text={hostT(
            packages.length === 0
              ? 'packages.empty-next'
              : 'packages.no-match-next',
          )}
        >
          {#if packages.length === 0}
            <mndw-button
              slot="action"
              variant="secondary"
              onclick={() => void fetchPackages()}
            >
              {hostT('packages.refresh')}
            </mndw-button>
          {:else}
            <mndw-button
              slot="action"
              variant="secondary"
              onclick={showAllPackages}
            >
              {hostT('packages.show-all')}
            </mndw-button>
          {/if}
        </mndw-empty-state>
      {:else}
        <mndw-table
          bind:this={tableElement}
          columns={columns}
          rows={filtered}
          hiddenColumns={hiddenColumns}
          rowKey="name"
          virtual
          rowLabel={(row: PackageEntry) => row.name}
          selectable
          selected={selected}
          expandable
          toggleAfterColumn="name"
          expandOn="row"
          expanded={[...expanded]}
          expandedRenderer={packageDetailCellRenderer}
          columnMenu={false}
          sortMode="client"
          sort={sortState}
          labels={tableLabels}
          onmndwselectionchange={handleSelectionChange}
          onmndwsortchange={handleSortChange}
          onmndwrowexpand={handleRowExpand}
        ></mndw-table>
      {/if}
    {/if}
  </div>
</section>

<style>
.packages-panel {
  min-width: 0;
  max-width: 75rem;
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}
.status-row, .filter-row, .selection-row { display: flex; align-items: center; gap: 0.5rem; }
.status-row {
  box-sizing: border-box;
  width: 100%;
  min-width: 0;
  margin-bottom: 0.5rem;
  color: var(--mndw-text-subtle);
  font: var(--mndw-type-caption);
}
.status-row[data-state='never'], .status-row[data-state='old'] { color: var(--mndw-warning); }
.status-row[data-state='failed'] { color: var(--mndw-danger); }
.status-icon { flex: 0 0 auto; font-size: .875rem; /* type-exception: icon */ }
.status-texts { display: grid; flex: 1 1 auto; min-width: 0; }
.status-text { grid-area: 1 / 1; align-self: center; }
.status-reserve { visibility: hidden; }
.status-row > mndw-tooltip { flex: 0 0 auto; margin-inline-start: auto; }
.check-icon { display: inline-block; }
@media (prefers-reduced-motion: no-preference) {
  .check-icon.spinning { animation: check-spin 900ms linear infinite; }
}
@keyframes check-spin { to { transform: rotate(360deg); } }
.filter-row { min-width: 0; margin-bottom: 0.5rem; flex-wrap: wrap; }
.filter-row > mndw-tabs { flex: 0 1 auto; min-width: 0; }
.search-field { flex: 1 1 14rem; min-width: min(100%, 14rem); max-width: 32rem; }
.selection-row { min-height: var(--mndw-control-h); margin-bottom: 0.5rem; flex-wrap: wrap; }
.selection-hint, .selected-count { color: var(--mndw-text-subtle); }
.selection-row.selection-grid { display: grid; }
.selection-cell { grid-area: 1 / 1; display: flex; align-items: center; gap: 0.5rem; min-width: 0; min-height: var(--mndw-control-h); }
.selection-cell-off { visibility: hidden; }
.selection-actions { flex-wrap: wrap; }
.selection-count-text { flex: 1 1 0; min-width: min-content; }
.selection-cell mndw-tooltip { flex: 0 0 auto; }
.selection-icon-button::part(button) { gap: var(--mndw-space-1); padding-inline: var(--mndw-space-2); }
.selection-icon-count { min-width: 2ch; font-variant-numeric: tabular-nums; }
.table-wrap { min-width: 0; border: 1px solid var(--mndw-border); border-radius: 0.375rem; overflow: hidden; }
mndw-table { display: block; min-width: 0; }
.packages-panel.compact mndw-table::part(cell), .packages-panel.compact mndw-table::part(header-cell) { padding-inline: var(--mndw-space-1); }
.packages-panel.compact mndw-table::part(select-cell) { width: 1.75rem; }
.packages-panel.compact mndw-table::part(expand-cell) { width: 2rem; }
mndw-table::part(select-cell cell) { line-height: 0; }

mndw-table::part(viewport) {
  overflow: auto;
  max-height: calc(100vh - 218px);
}

mndw-table::part(header-cell) { position: sticky; top: 0; z-index: 1; background: var(--mndw-surface); }
.msg-cell { text-align: center; padding: 2rem 0.625rem; color: var(--mndw-text-subtle); font-style: italic; }
.package-load-error { display: grid; justify-items: center; gap: 0.5rem; margin: 0.5rem; }
.package-load-error p { margin: 0; }
</style>
