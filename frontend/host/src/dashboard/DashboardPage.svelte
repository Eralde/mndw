<script lang="ts">
import type {OverlaySession} from '@mndw/sdk';
import {onDestroy, onMount, tick} from 'svelte';
import {mobileMediaQuery} from '../layout/breakpoint.js';
import DashboardGrid from './DashboardGrid.svelte';
import FloatingAddPanel from './FloatingAddPanel.svelte';
import MobileDashboard from './MobileDashboard.svelte';
import MobileOrderOverlay from './MobileOrderOverlay.svelte';
import {createDesktopGrid} from './desktop-grid.svelte.js';
import {resizeWidgetTile} from './grid-dashboard-setup.js';
import {parseWidgetTileId} from './grid-layout-persistence.js';
import {createLayoutState} from './layout-state.svelte.js';
import {type RemovalHoverGuard, createRemovalHoverGuard} from './removal-hover-guard.js';
import {
  clearWidgetTileGridSize,
  destroyAllTiles,
  getTileController,
  refreshPluginLoadPlaceholders,
} from './tile-controller.js';
import {createWidgetRemoval} from './widget-removal.svelte.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {openHostModal} from '../services/overlay/host-overlay.js';
import {getPluginManifestPresentation} from '../services/plugin-catalog.service.js';
import {appState} from '../state/app.svelte.js';
import {createHostServicesContext, getHostServices} from '../host-services-context.js';
import {createPluginContextServices} from '../runtime/plugin-context.js';
import {HOST_PATHS} from '../router/host-routes.js';
import {
  getPluginListRevision,
  getPluginLoadListOutcome,
  getPluginLoadStates,
} from '../runtime/plugin-load-state.svelte.js';

const services = getHostServices();
const toast = services.toast;
const hostModalContext = createHostServicesContext(services);
const registry = services.registry;
const pluginContextServices = createPluginContextServices(services);
const mobileQuery = mobileMediaQuery();

let dashboardRoot: HTMLDivElement | undefined;
let addedTileHighlightTimer: ReturnType<typeof setTimeout> | undefined;
let highlightedAddedTile: HTMLElement | undefined;
let removalHoverGuard: RemovalHoverGuard | undefined;
let orderOverlayOpen = $state(false);
let addPanelSession: OverlaySession<undefined> | null = null;
let orderOverlaySession: OverlaySession<undefined> | null = null;

type AddPanelProps = {
  onAddWidget: (pluginName: string) => string | null;
  close: (result: undefined) => void;
};

type OrderOverlayProps = {
  cards: Array<{id: string; label: string}>;
  onCommit: (order: string[]) => void;
  close: (result: undefined) => void;
};
let isMobile = $state(mobileQuery.matches);

// Created before either renderer mounts: children mount before this page's onMount,
// and the grid restores its tiles from the layout as soon as it is ready.
const layout = createLayoutState(registry, toast);
const removal = createWidgetRemoval({
  layout,
  registry,
  toast,
  onRestored: () => desktopGrid.sync(),
});
const desktopGrid = createDesktopGrid({
  layout,
  registry,
  pluginContextServices,
  pluginStylesheets: services.pluginStylesheets,
  isMobile: () => isMobile,
  onRemoveRequest: requestRemoveTile,
  onWidgetRemoved: removal.remove,
});

function requestRemoveTile(tileId: string): void {
  if (getPluginLoadListOutcome() !== 'ok') {
    return;
  }

  removalHoverGuard?.arm();

  // The grid's `removed` event owns teardown via removal.remove.
  if (!isMobile && desktopGrid.removeWidget(tileId)) {
    return;
  }

  removal.remove(tileId);
}

function handleAddWidget(pluginName: string): string | null {
  if (getPluginLoadListOutcome() !== 'ok') {
    return null;
  }

  if (isMobile) {
    return layout.addMobileTile(pluginName);
  }

  const id = desktopGrid.addTile(pluginName);

  if (id !== null) {
    layout.adoptGridTile(id);
  }

  return id;
}

async function revealAddedTile(tileId: string): Promise<void> {
  await tick();

  const tile = [
    ...(dashboardRoot?.querySelectorAll<HTMLElement>('.mndw-grid-tile') ?? []),
  ]
    .find((candidate) => candidate.dataset.widgetId === tileId);

  if (tile === undefined) {
    return;
  }

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (typeof tile.scrollIntoView === 'function') {
    tile.scrollIntoView({behavior: reducedMotion ? 'auto' : 'smooth', block: 'center'});
  }
  highlightedAddedTile?.classList.remove('mndw-grid-tile--newly-added');

  if (addedTileHighlightTimer !== undefined) {
    clearTimeout(addedTileHighlightTimer);
  }

  highlightedAddedTile = tile;

  tile.classList.add('mndw-grid-tile--newly-added');

  addedTileHighlightTimer = setTimeout(
    () => {
      tile.classList.remove('mndw-grid-tile--newly-added');

      if (highlightedAddedTile === tile) {
        highlightedAddedTile = undefined;
      }

      addedTileHighlightTimer = undefined;
    },
    1600,
  );
}

function openAddWidgetModal(): void {
  if (addPanelSession !== null) {
    return;
  }

  const opener = document.activeElement;
  let addedWidgetId: string | null = null;
  const session = openHostModal<undefined, AddPanelProps>(
    services.hostOverlay,
    FloatingAddPanel,
    {
      title: hostT('dashboard.add-widget'),
      props: {
        onAddWidget: (pluginName) => {
          addedWidgetId = handleAddWidget(pluginName);

          return addedWidgetId;
        },
      },
      closeOnOutsideClick: true,
      context: hostModalContext,
    },
  );

  addPanelSession = session;
  void session.closed.then(async () => {
    if (addPanelSession === session) {
      addPanelSession = null;
    }

    if (addedWidgetId !== null) {
      if (opener instanceof HTMLElement && !opener.isConnected) {
        const returnTarget = dashboardRoot?.querySelector<HTMLElement>(
          '.mndw-dashboard__toolbar mndw-button',
        )
          ?? dashboardRoot?.querySelector<HTMLElement>(
            '.mndw-grid-tile__close',
          );

        returnTarget?.focus({preventScroll: true});
      }

      await revealAddedTile(addedWidgetId);
    }
  });
}

function openOrderModal(): void {
  if (orderOverlaySession !== null) {
    return;
  }

  orderOverlayOpen = true;
  const session = openHostModal<undefined, OrderOverlayProps>(
    services.hostOverlay,
    MobileOrderOverlay,
    {
      title: hostT('dashboard.arrange-widgets'),
      props: {cards: overlayCards, onCommit: layout.commitMobileOrder},
      closeOnOutsideClick: true,
    },
  );

  orderOverlaySession = session;
  void session.closed.then(() => {
    if (orderOverlaySession === session) {
      orderOverlaySession = null;
      orderOverlayOpen = false;
    }
  });
}

const handleBreakpointChange = (event: MediaQueryListEvent): void => {
  isMobile = event.matches;

  if (event.matches) {
    for (const tile of layout.tiles) {
      // The fit handler belongs to GridStack, so clear it before the mobile renderer takes over.
      clearWidgetTileGridSize(tile.id);
    }
  }

  if (!event.matches) {
    orderOverlaySession?.close();

    orderOverlaySession = null;
    orderOverlayOpen = false;
  }
};

const overlayCards = $derived.by(() => {
  // Snapshot current titles when overlay opens. Avoid changing card labels while
  // user is arranging widgets if a plugin updates its title concurrently.
  if (!orderOverlayOpen) {
    return [];
  }

  return layout.visibleMobileOrder.flatMap((id) => {
    const parsed = parseWidgetTileId(id);

    if (parsed === null) {
      return [];
    }

    const plugin = registry.get(parsed.pluginName);
    const fallback = plugin === undefined
      ? parsed.pluginName
      : getPluginManifestPresentation(
        plugin.entry,
        plugin.catalog,
        appState.locale,
      ).label;

    const currentTitle = getTileController(id)?.getTileTitle() ?? '';

    return [{
      id,
      label: currentTitle || fallback,
    }];
  });
});

let previousPluginListOutcome = getPluginLoadListOutcome();
let previousPluginListRevision = getPluginListRevision();
let hasReconciledSuccessfulPluginList = false;

$effect(() => {
  void Object.values(getPluginLoadStates()).map((state) => `${state.status}:${state.runnable}`);

  const listOutcome = getPluginLoadListOutcome();
  const pluginListRevision = getPluginListRevision();

  refreshPluginLoadPlaceholders(pluginContextServices, registry);

  if (listOutcome === 'ok') {
    if (
      !hasReconciledSuccessfulPluginList
      || previousPluginListOutcome !== 'ok'
      || previousPluginListRevision !== pluginListRevision
    ) {
      removal.settleIfPluginGone();

      const layoutChanged = layout.dropUnavailableTiles();
      hasReconciledSuccessfulPluginList = true;

      desktopGrid.sync();

      if (layoutChanged) {
        layout.persistNow();
      }
    }
  } else {
    hasReconciledSuccessfulPluginList = false;
  }

  previousPluginListOutcome = listOutcome;
  previousPluginListRevision = pluginListRevision;
});

$effect(() => {
  removal.settleIfToastGone();
});

onMount(() => {
  mobileQuery.addEventListener('change', handleBreakpointChange);
  window.addEventListener('pagehide', removal.settle);

  if (dashboardRoot !== undefined) {
    removalHoverGuard = createRemovalHoverGuard(dashboardRoot);
  }

  return () => {
    removalHoverGuard?.dispose();

    removalHoverGuard = undefined;

    mobileQuery.removeEventListener('change', handleBreakpointChange);
    window.removeEventListener('pagehide', removal.settle);
  };
});

onDestroy(() => {
  if (addedTileHighlightTimer !== undefined) {
    clearTimeout(addedTileHighlightTimer);
  }

  highlightedAddedTile?.classList.remove('mndw-grid-tile--newly-added');

  highlightedAddedTile = undefined;

  // Flush any pending layout change before host navigation tears down this page.
  layout.flush();
  removal.settle();
  addPanelSession?.close();
  orderOverlaySession?.close();
  // Leaving the dashboard view is a host navigation, not instance disposal, so
  // instance storage is preserved for when the persisted layout is restored.
  destroyAllTiles('host-navigation');
});
</script>

<div
  bind:this={dashboardRoot}
  class="mndw-dashboard-page"
  data-locale={appState.locale}
>
  <div class="mndw-dashboard__toolbar">
    {#if registry.getWidgets().length > 0 && layout.visibleTiles.length > 0}
      <mndw-button
        variant="secondary"
        onclick={openAddWidgetModal}
      >
        <mndw-icon
          name="plus"
          aria-hidden="true"
        ></mndw-icon>
        {hostT('dashboard.add-widget')}
      </mndw-button>

      {#if isMobile && layout.visibleMobileOrder.length > 1}
        <mndw-button
          variant="secondary"
          onclick={openOrderModal}
        >
          {hostT('dashboard.arrange-widgets')}
        </mndw-button>
      {/if}
    {/if}
  </div>

  {#if appState.pluginLoadError !== null}
    <!-- Regular region, not an alert: the AppShell banner (role="alert") above is the
         assertive announcement; this block only explains what the banner means. -->
    <mndw-empty-state
      class="mndw-dashboard-empty-state"
      icon="circle-alert"
      heading={hostT('dashboard.empty-error-title')}
      text={hostT('dashboard.empty-error-text')}
    ></mndw-empty-state>
  {:else if getPluginLoadListOutcome() !== 'ok'}
    <!-- The list is still loading: the saved tiles are not known yet, so no empty state yet. -->
  {:else if registry.getWidgets().length === 0 && layout.visibleTiles.length === 0}
    <mndw-empty-state
      class="mndw-dashboard-empty-state"
      icon="layout-dashboard"
      heading={hostT('dashboard.no-widgets')}
      text={hostT('dashboard.empty-no-plugins')}
    >
      <a
        slot="action"
        class="mndw-link"
        href={HOST_PATHS.settingsTab.plugins}
      >
        {hostT('dashboard.empty-install-plugins')}
      </a>
    </mndw-empty-state>
  {:else if layout.visibleTiles.length === 0}
    <mndw-empty-state
      class="mndw-dashboard-empty-state mndw-dashboard-empty-state--start"
      icon="layout-dashboard"
      heading={hostT('dashboard.empty-title')}
      text={hostT('dashboard.empty-text')}
    >
      <mndw-button
        slot="action"
        variant="primary"
        onclick={openAddWidgetModal}
      >
        <mndw-icon
          name="plus"
          aria-hidden="true"
        ></mndw-icon>
        {hostT('dashboard.add-widget')}
      </mndw-button>
    </mndw-empty-state>
  {/if}

  {#if isMobile}
    <MobileDashboard
      order={layout.visibleMobileOrder}
      onRemoveRequest={requestRemoveTile}
    />
  {:else}
    <div class="mndw-dashboard__grid-wrapper">
      <DashboardGrid
        onGridReady={desktopGrid.ready}
        onGridDestroyed={desktopGrid.destroyed}
        onWidgetRemoved={desktopGrid.widgetRemoved}
        onLayoutChanged={desktopGrid.layoutChanged}
        onWidgetResized={resizeWidgetTile}
      />
    </div>
  {/if}
</div>
