import {isReservedPageRoute} from '@mndw/sdk-internal';
import {untrack} from 'svelte';
import {SvelteMap} from 'svelte/reactivity';
import {type Hooks, type RouteComponent, createRouter} from 'sv-router';
import DashboardPage from '../dashboard/DashboardPage.svelte';
import AppShell from '../layout/AppShell.svelte';
import NotFoundPage from '../pages/NotFoundPage.svelte';
import PagePluginHost from '../pages/PagePluginHost.svelte';
import PackageManagerPage from '../pages/PackageManagerPage.svelte';
import SettingsPage from '../pages/settings/SettingsPage.svelte';
import type {PluginRegistry} from '../runtime/plugin-registry.js';
import type {PluginNavigationRouter} from '../runtime/plugin-navigation.js';
import {getPagePluginCandidates} from '../runtime/page-plugin-candidates.js';
import {notFoundState, readNotFoundReason} from './not-found-state.js';
import {HOST_PATHS, type PluginPageTable} from './host-routes.js';
import {watchPageRoutes} from './page-routes-watch.svelte.js';

const PLUGIN_UNAVAILABLE_REASON_KEY = 'not-found.plugin-unavailable';

export interface PageRouteDefinition {
  readonly route: string;
  readonly name: string;
}

export interface PluginRoutesBuild {
  readonly routes: Record<string, RouteComponent>;
  readonly pageTable: PluginPageTable;
}

export type AppRouter = ReturnType<typeof createRouter> & {readonly pluginPages: PluginPageTable};
export interface AppRouterService {
  readonly current: AppRouter | undefined;
  readonly hasNavigatedInApp: boolean;
  create(registry: Pick<PluginRegistry, 'getPages'>): AppRouter;
  refresh(registry: Pick<PluginRegistry, 'getPages'>): void;
  markInAppNavigation(): void;
  navigation(): PluginNavigationRouter | undefined;
  pageRouteDefinitions(registry: Pick<PluginRegistry, 'getPages'>): readonly PageRouteDefinition[];
}

function canonicalBaseRoute(route: string): string {
  const withoutTrailingSlash = route.length > 1 && route.endsWith('/') ? route.slice(0, -1) : route;

  return withoutTrailingSlash.toLowerCase();
}

function assertPageBaseRoute(route: string, name: string): void {
  if (!/^\/[^/?#*]+\/?$/.test(route) || canonicalBaseRoute(route) === '/') {
    throw new Error(`Page plugin "${name}" must declare a single-segment route; received "${route}"`);
  }
}

function assertRouteIsAvailable(route: string, name: string): void {
  if (isReservedPageRoute(route)) {
    throw new Error(`Page plugin "${name}" route "${route}" conflicts with a reserved static route`);
  }
}

/**
 * Builds dynamic page-plugin routes from registry, sorted by label then name. Each page gets
 * exact and child-wildcard entries, both resolving to shared {@link PagePluginHost}.
 */
export function buildPluginRoutes(
  registry: Pick<PluginRegistry, 'getPages'>,
): PluginRoutesBuild {
  const pages = getPagePluginCandidates(registry);

  const nextRoutes: Record<string, RouteComponent> = {};
  const nextMappings = new Map<string, string>();

  for (const page of pages) {
    const {name, route} = page;

    assertPageBaseRoute(route, name);
    assertRouteIsAvailable(canonicalBaseRoute(route), name);

    const baseRoute = canonicalBaseRoute(route);
    const wildcardRoute = `${baseRoute}/*child`;
    const existingName = nextMappings.get(baseRoute);

    if (existingName !== undefined) {
      throw new Error(
        `Page route collision: plugin "${name}" route "${route}" conflicts with plugin "${existingName}" route "${baseRoute}"`,
      );
    }

    nextRoutes[baseRoute] = PagePluginHost;
    nextRoutes[wildcardRoute] = PagePluginHost;

    nextMappings.set(baseRoute, name);
  }

  const pluginNameToBaseRoute = new Map<string, string>();

  for (const [route, name] of nextMappings) {
    pluginNameToBaseRoute.set(name, route);
  }

  const pageTable: PluginPageTable = {
    baseRouteOf(pluginName: string): string | undefined {
      return pluginNameToBaseRoute.get(pluginName);
    },
    pluginNameOf(baseRoute: string): string | undefined {
      return nextMappings.get(canonicalBaseRoute(baseRoute));
    },
  };

  return {routes: nextRoutes, pageTable};
}

/** What the route table is built from: two registries with the same signature give the same table. */
function pageRouteSignature(registry: Pick<PluginRegistry, 'getPages'>): string {
  return JSON.stringify(getPagePluginCandidates(registry).map(({name, route}) => [name, route]));
}

export function getPageRouteDefinitions(
  registry: Pick<PluginRegistry, 'getPages'>,
  pageTable: PluginPageTable,
): readonly PageRouteDefinition[] {
  return getPagePluginCandidates(registry).flatMap((page) => {
    const route = pageTable.baseRouteOf(page.name);

    if (route === undefined) {
      return [];
    }

    return [{route, name: page.name}];
  });
}

/** Build all authenticated route entries except the shared AppShell layout wrapper. */
export function buildHostRouteTable(
  pluginRoutes: Record<string, RouteComponent>,
): Record<string, RouteComponent> {
  return {
    [HOST_PATHS.dashboard]: DashboardPage,
    [HOST_PATHS.login]: DashboardPage,
    [HOST_PATHS.packages]: PackageManagerPage,
    [HOST_PATHS.packageServices]: PackageManagerPage,
    [HOST_PATHS.settings]: SettingsPage,
    ...Object.fromEntries(Object.values(HOST_PATHS.settingsTab).map((path) => [path, SettingsPage])),
    ...pluginRoutes,
    '*': NotFoundPage,
  };
}

function stripOneTrailingSlash(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

export function resolvePageRoute(
  pathname: string,
  routesOrPageTable: readonly PageRouteDefinition[] | PluginPageTable,
): {name: string; childPath: string} | null {
  const normalizedPathname = stripOneTrailingSlash(pathname);
  const segmentEnd = normalizedPathname.indexOf('/', 1);
  const baseRoute = segmentEnd === -1 ? normalizedPathname : normalizedPathname.slice(0, segmentEnd);
  let name: string | undefined;

  if ('pluginNameOf' in routesOrPageTable) {
    name = routesOrPageTable.pluginNameOf(baseRoute);
  } else {
    name = routesOrPageTable.find((route) => canonicalBaseRoute(route.route) === canonicalBaseRoute(baseRoute))?.name;
  }

  if (name === undefined) {
    return null;
  }

  const childPath = normalizedPathname.slice(baseRoute.length);

  return {name, childPath: childPath === '/' ? '' : childPath};
}

/** Repair malformed raw browser paths before sv-router decodes wildcard captures. */
function repairMalformedPagePath(router: AppRouter): void {
  const pathname = globalThis.location.pathname;
  const match = resolvePageRoute(pathname, router.pluginPages);

  if (match === null) {
    return;
  }

  try {
    decodeURIComponent(pathname);
  } catch (_error) {
    const baseRoute = router.pluginPages.baseRouteOf(match.name);

    if (baseRoute === undefined) {
      return;
    }

    globalThis.history.replaceState(
      globalThis.history.state,
      '',
      `${baseRoute}${globalThis.location.search}${globalThis.location.hash}`,
    );
  }
}

/**
 * Creates graph-owned router state. Must be called after the registry is populated.
 * Malformed page wildcard paths are repaired before Router's initial navigation can decode them.
 */
export function createAppRouterService(deps: {leaveHooks?: Hooks} = {}): AppRouterService {
  let currentRouter: AppRouter | undefined;
  // Reactive so PagePluginHost re-derives its route match when a refresh swaps the table: the registry
  // changes before the table does, and a swap that keeps the URL changes nothing else the host reads.
  const pageTableCell = new SvelteMap<'current', PluginPageTable>();
  const inAppNavigationCell = new SvelteMap<'hasNavigated', boolean>();
  let authenticatedRouteBranch: Record<string, RouteComponent> | undefined;
  // The pages the current table was built from; the menu lists the same pages, so a difference means a missing route.
  let appliedSignature = '';

  const create = (registry: Pick<PluginRegistry, 'getPages'>): AppRouter => {
    const {routes: pluginRoutes, pageTable} = buildPluginRoutes(registry);
    const hostRoutes = buildHostRouteTable(pluginRoutes);
    const branch = {layout: AppShell, ...hostRoutes} as Record<string, RouteComponent>;
    const routeTree = {
      [HOST_PATHS.dashboard]: branch,
      ...(deps.leaveHooks === undefined ? {} : {hooks: deps.leaveHooks}),
    };
    const router = createRouter(routeTree);

    pageTableCell.set('current', pageTable);

    appliedSignature = untrack(() => pageRouteSignature(registry));
    authenticatedRouteBranch = branch;

    const createdRouter = Object.defineProperty(
      router,
      'pluginPages',
      {
        configurable: true,
        enumerable: true,
        get: () => {
          const table = pageTableCell.get('current');

          if (table === undefined) {
            throw new Error('Plugin page table is unavailable before router creation');
          }

          return table;
        },
      },
    ) as AppRouter;

    inAppNavigationCell.set('hasNavigated', false);

    currentRouter = createdRouter;

    // Reads pluginPages, which reads the cell written above; untracked for the same reason as in refresh().
    untrack(() => repairMalformedPagePath(createdRouter));

    return createdRouter;
  };

  const refresh = (registry: Pick<PluginRegistry, 'getPages'>): void => {
    // Untracked: refresh() writes the cell, so a tracked read would make a synchronous call from an effect loop.
    const previousPageTable = untrack(() => pageTableCell.get('current'));

    if (authenticatedRouteBranch === undefined || currentRouter === undefined || previousPageTable === undefined) {
      return;
    }

    const currentPage = resolvePageRoute(currentRouter.route.pathname, previousPageTable);
    const currentPath = currentRouter.route.pathname as `/${string}`;
    const search = globalThis.location.search;
    const hash = globalThis.location.hash;
    const currentNotFoundReason = readNotFoundReason(currentRouter.route.state);
    const {routes: pluginRoutes, pageTable} = buildPluginRoutes(registry);
    const nextHostRoutes = buildHostRouteTable(pluginRoutes);

    for (const key of Object.keys(authenticatedRouteBranch)) {
      if (key !== 'layout') {
        delete authenticatedRouteBranch[key];
      }
    }

    Object.assign(authenticatedRouteBranch, nextHostRoutes);
    pageTableCell.set('current', pageTable);

    appliedSignature = untrack(() => pageRouteSignature(registry));

    const nextPage = resolvePageRoute(currentPath, pageTable);

    // The plugin at this address is gone, or now lives at another address: either way the address no longer shows it.
    const addressLost = currentPage !== null
      && pageTable.baseRouteOf(currentPage.name) !== previousPageTable.baseRouteOf(currentPage.name);

    if (addressLost) {
      void currentRouter.navigate(
        currentPath,
        nextPage === null
          ? {replace: true, search, hash, state: notFoundState({key: PLUGIN_UNAVAILABLE_REASON_KEY})}
          : {replace: true, search, hash},
      );
    } else if (
      nextPage !== null
      && (currentPage === null || currentNotFoundReason?.key === PLUGIN_UNAVAILABLE_REASON_KEY)
    ) {
      void currentRouter.navigate(currentPath, {replace: true, search, hash});
    }
  };

  // The menu lists the pages from the same source, so a page it offers always has a route.
  const followPages = (registry: Pick<PluginRegistry, 'getPages'>): void => {
    watchPageRoutes(
      () => pageRouteSignature(registry),
      (signature) => {
        if (signature === appliedSignature) {
          return;
        }

        try {
          refresh(registry);
        } catch (error) {
          console.error('[mndw] Failed to update the page routes:', error);
        }
      },
    );
  };

  return {
    get current(): AppRouter | undefined {
      return currentRouter;
    },
    get hasNavigatedInApp(): boolean {
      return inAppNavigationCell.get('hasNavigated') ?? false;
    },
    create: (registry): AppRouter => {
      const router = create(registry);

      followPages(registry);

      return router;
    },
    refresh,
    markInAppNavigation: (): void => {
      inAppNavigationCell.set('hasNavigated', true);
    },
    navigation: (): PluginNavigationRouter | undefined => {
      const router = currentRouter;

      if (router === undefined) {
        return undefined;
      }

      return {
        pageTable: router.pluginPages,
        navigate: (pathname: string): unknown => router.navigate(pathname as never),
      };
    },
    pageRouteDefinitions: (registry): readonly PageRouteDefinition[] => {
      const pageTable = pageTableCell.get('current');

      return pageTable === undefined ? [] : getPageRouteDefinitions(registry, pageTable);
    },
  };
}
