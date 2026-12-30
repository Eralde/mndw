<script lang="ts">
import {onDestroy, tick, untrack} from 'svelte';
import PageFrame, {type PageFrameHeaderParts} from '../layout/PageFrame.svelte';
import {FALLBACK_DEVICE_INFO, FALLBACK_HOST_INFO} from '../constants.js';
import {createPluginContext, createPluginContextServices} from '../runtime/plugin-context.js';
import type {HostInfo} from '../runtime/device-info-context.js';
import {mountPluginWithContext} from '../runtime/plugin-lifecycle.js';
import {SANDBOX_RELOAD_EVENT, type SandboxReloadDetail} from '../runtime/sandbox-loader.js';
import {resolvePageRoute} from '../router/create-app-router.js';
import {appState} from '../state/app.svelte.js';
import {getPluginLoadState} from '../runtime/plugin-load-state.svelte.js';
import {getPluginManifestPresentation} from '../services/plugin-catalog.service.js';
import {retryPluginLoad} from '../runtime/plugin-loader.js';
import {isLoadedBuildOlder, listedPluginLabel} from '../runtime/plugin-build.js';
import {pluginReloadHintText, reloadHostPage} from '../runtime/plugin-reload-hint.js';
import {getHostServices} from '../host-services-context.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {PageMountCoordinator} from './page-mount-coordinator.svelte.js';
import {type PageHeader, createPageHeader} from './page-header.js';
import {getPageTitleOverride} from './page-title.svelte.js';

interface PageFrameInstance {
  focusTitle(): void;
}

const services = getHostServices();
const registry = services.registry;
const pluginContextServices = createPluginContextServices(services);
let pageHeader: PageHeader | undefined;
let pageFrame: PageFrameInstance | undefined;
let previousPluginName: string | null | undefined;
const coordinator = new PageMountCoordinator({
  getPlugin: (name) => registry.get(name),
  getRouteDefinition: (name) => services.router.pageRouteDefinitions(registry).find((route) => route.name === name),
  getNavigate: () => {
    const router = services.router.current;

    return router === undefined ? undefined : (pathname, options) => router.navigate(pathname as never, options);
  },
  getLocation: () => ({search: globalThis.location.search, hash: globalThis.location.hash}),
  theme: services.theme,
  mount: ({plugin, child, controller, page}) => {
    const hostInfo: HostInfo = appState.hostInfo ?? FALLBACK_HOST_INFO;
    const deviceInfo = appState.deviceInfo ?? FALLBACK_DEVICE_INFO;
    const contextHandle = createPluginContext({
      entry: plugin.entry,
      kind: 'page',
      instanceId: `${plugin.entry.name}:page`,
      hostInfo,
      deviceInfo,
      pageRoute: controller.pageRoute,
      leaveGuards: services.leaveGuards,
      page,
      catalogCell: plugin.catalog,
      services: pluginContextServices,
    });

    return mountPluginWithContext(
      child,
      plugin,
      contextHandle,
      {
        pluginStylesheets: services.pluginStylesheets,
      },
    );
  },
});

// Capture the host node via an action (not bind:this) so host-managed child containers
// can be appended imperatively — Svelte never renders into this element, so it does not
// diff the children the plugin runtime mounts (see OverlayShell for the same pattern).
function bindHost(node: HTMLElement): {destroy(): void} {
  coordinator.attach(node);

  return {
    destroy() {
      coordinator.detach();
    },
  };
}

const routeMatch = $derived.by(() => {
  const router = services.router.current;

  if (router === undefined) {
    return null;
  }

  return resolvePageRoute(
    router.route.pathname,
    services.router.pageRouteDefinitions(registry),
  );
});
const pluginName = $derived(routeMatch?.name ?? null);
const pluginLoadState = $derived.by(() => {
  return pluginName === null ? undefined : getPluginLoadState(pluginName);
});
const pluginLoadRetrying = $derived(pluginLoadState?.status === 'loading');
const pluginLoadFailed = $derived(pluginLoadState?.status === 'failed');
const pluginLoadBlocked = $derived(pluginLoadState?.status === 'failed' && pluginLoadState.failureKind === 'blocked');

// Whether the page was opened with an old bundle is decided once per opening: an update that arrives while the page is
// open leaves it alone (the toast asks for the reload), and coming back to the page is a new opening.
const opening: {name: string | null; outdated: boolean} = {name: null, outdated: false};
const openedOutdated = $derived.by(() => {
  const name = pluginName;

  if (opening.name !== name) {
    opening.name = name;
    opening.outdated = name !== null && untrack(() => isLoadedBuildOlder(registry.get(name)));
  }

  return opening.outdated;
});
const reloadRequired = $derived(
  openedOutdated && pluginName !== null && isLoadedBuildOlder(registry.get(pluginName)),
);
const reloadMessage = $derived(
  pluginName === null ? '' : pluginReloadHintText([listedPluginLabel(pluginName, appState.locale)]),
);
const mountTarget = $derived(!reloadRequired && !pluginLoadRetrying && !pluginLoadFailed ? pluginName : null);
const pluginLoadTitle = $derived.by(() => {
  if (pluginName === null) {
    return '';
  }

  const plugin = registry.get(pluginName);
  const entry = plugin?.entry ?? pluginLoadState;

  return entry === undefined
    ? ''
    : getPluginManifestPresentation(
      entry,
      plugin?.catalog ?? pluginLoadState?.catalog,
      appState.locale,
    ).label;
});
const pageTitle = $derived.by(() => {
  const override = getPageTitleOverride();

  return override?.pluginName === pluginName ? override.title : pluginLoadTitle;
});
const pageFrameEnabled = $derived.by(() => {
  if (pluginName === null) {
    return true;
  }

  const entry = registry.get(pluginName)?.entry;

  return entry?.type !== 'page' || entry.frame !== false;
});

/**
 * Title shown by status panels. Resolve it from the same current catalog as navigation.
 */
const mountStatusTitle = $derived.by(() => {
  const plugin = coordinator.statusPlugin;

  return plugin === null
    ? ''
    : getPluginManifestPresentation(
      plugin.entry,
      plugin.catalog,
      appState.locale,
    ).label;
});

/** The page region is busy while a mount is pending, loading, or past its deadline. */
const pageBusy = $derived.by(() => {
  const status = coordinator.status;

  return pluginLoadRetrying || status === 'pending' || status === 'loading' || status === 'slow';
});

// Only a Retry pressed on this page shows the busy Retry; any other load (a plugin just approved) is a first open.
let retryPressed = $state(false);

async function retryFailedPlugin(): Promise<void> {
  if (
    pluginName !== null && pluginLoadState?.runnable === true
    && !pluginLoadRetrying
  ) {
    retryPressed = true;

    try {
      await retryPluginLoad(pluginName);
    } finally {
      retryPressed = false;
    }
  }
}

function capturePageHeader(parts: PageFrameHeaderParts): void {
  if (pageHeader !== undefined) {
    return;
  }

  pageHeader = createPageHeader({
    header: parts.header,
    title: parts.title,
    afterTitle: parts.afterTitle,
    end: parts.end,
    hostT,
    overlayRuntime: services.overlayRuntime,
  });

  coordinator.setPageHeader(pageHeader);
}

function focusIsInsideOverlay(): boolean {
  return Boolean(document.activeElement?.closest('.mndw-overlay-layer'));
}

function handleSandboxReload(event: Event): void {
  coordinator.handleSandboxReload((event as CustomEvent<SandboxReloadDetail>).detail);
}

$effect(() => {
  const nextPluginName = pluginName;

  const shouldFocus = nextPluginName !== null
    && (
      (previousPluginName !== undefined && previousPluginName !== nextPluginName)
      || (previousPluginName === undefined && services.router.hasNavigatedInApp)
    )
    && !focusIsInsideOverlay();

  if (shouldFocus) {
    void tick().then(() => {
      if (pluginName === nextPluginName && !focusIsInsideOverlay()) {
        pageFrame?.focusTitle();
      }
    });
  }

  previousPluginName = nextPluginName;

  // Track route + load state; the coordinator remounts only when the effective target changes.
  coordinator.setTarget(mountTarget, routeMatch?.name === mountTarget ? routeMatch.childPath : '');
});

$effect(() => {
  const match = routeMatch;

  if (match !== null) {
    coordinator.setPath(match.name, match.childPath);
  }
});

$effect(() => {
  window.addEventListener(SANDBOX_RELOAD_EVENT, handleSandboxReload);

  return () => window.removeEventListener(SANDBOX_RELOAD_EVENT, handleSandboxReload);
});

onDestroy(() => coordinator.dispose());
</script>

<PageFrame
  bind:this={pageFrame}
  title={pageTitle}
  frame={pageFrameEnabled}
  onHeader={capturePageHeader}
>
  {#if reloadRequired}
    <div
      class="mndw-page-plugin__notice mndw-page-plugin__panel"
      role="alert"
    >
      <span>{reloadMessage}</span>
      <mndw-button
        variant="secondary"
        onclick={reloadHostPage}
      >
        {hostT('plugin-reload-hint.reload')}
      </mndw-button>
    </div>
  {:else if pluginLoadRetrying && !retryPressed}
    <mndw-spinner
      class="mndw-page-plugin__notice mndw-page-plugin__panel"
      label={hostT('page-plugin.opening', {title: pluginLoadTitle})}
    ></mndw-spinner>
  {:else if pluginLoadFailed || pluginLoadRetrying}
    <div
      class="mndw-page-plugin__notice mndw-page-plugin__panel"
      role={pluginLoadRetrying ? 'status' : 'alert'}
    >
      <span>{hostT('page-plugin.load-failed', {title: pluginLoadTitle})}</span>
      {#if pluginLoadBlocked}
        <span>{hostT('plugin-load.blocked')}</span>
      {/if}
      <mndw-button
        variant="secondary"
        disabled={pluginLoadRetrying}
        aria-busy={pluginLoadRetrying ? 'true' : undefined}
        onclick={retryFailedPlugin}
      >
        {hostT('common.retry')}
      </mndw-button>
    </div>
  {:else if coordinator.status === 'loading'}
    <mndw-spinner
      class="mndw-page-plugin__notice mndw-page-plugin__panel"
      label={hostT('page-plugin.opening', {title: mountStatusTitle})}
    ></mndw-spinner>
  {:else if coordinator.status === 'slow'}
    <div
      class="mndw-page-plugin__notice mndw-page-plugin__panel"
      role="status"
    >
      <span>{hostT('page-plugin.slow')}</span>
      <mndw-button
        variant="secondary"
        onclick={() => coordinator.retry()}
      >
        {hostT('common.retry')}
      </mndw-button>
    </div>
  {:else if coordinator.status === 'error'}
    <div
      class="mndw-page-plugin__notice mndw-page-plugin__panel"
      role="alert"
    >
      <span>{hostT('page-plugin.open-error', {title: mountStatusTitle})}</span>
      <mndw-button
        variant="secondary"
        onclick={() => coordinator.retry()}
      >
        {hostT('common.retry')}
      </mndw-button>
    </div>
  {/if}

  <div
    class="mndw-page-plugin"
    aria-busy={pageBusy ? 'true' : undefined}
    use:bindHost
  >
  </div>
</PageFrame>

<style>
.mndw-page-plugin__panel {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.75rem;
  opacity: 1;
}
</style>
