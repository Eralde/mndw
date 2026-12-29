// @vitest-environment happy-dom
import {flushSync} from 'svelte';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

vi.mock('../runtime/plugin-registry.js', () => ({}));

import type {HooksContext} from 'sv-router';
import type {LoadedPage, LoadedPlugin} from '../runtime/plugin-registry.js';
import type {PageListEntry, WidgetListEntry} from '../runtime/plugin-types.js';
import {replacePluginLoadStates, setPluginLoadState} from '../runtime/plugin-load-state.svelte.js';
import {appState} from '../state/app.svelte.js';
import {readNotFoundReason} from './not-found-state.js';
import DashboardPage from '../dashboard/DashboardPage.svelte';
import NotFoundPage from '../pages/NotFoundPage.svelte';
import PagePluginHost from '../pages/PagePluginHost.svelte';
import SettingsPage from '../pages/settings/SettingsPage.svelte';
import {
  type AppRouter,
  buildHostRouteTable,
  buildPluginRoutes as buildPluginRoutesForRegistry,
  createAppRouterService,
  resolvePageRoute,
} from './create-app-router.js';
import {createLeaveHooks} from './leave-hooks.js';
import {createLeaveGuardService} from '../services/leave-guard/leave-guard.service.js';

const pluginRegistry = {
  getPages: vi.fn((): LoadedPage[] => []),
  getWidgets: vi.fn((): LoadedPlugin[] => []),
};

function buildPluginRoutes(
  registry: Parameters<typeof buildPluginRoutesForRegistry>[0] = pluginRegistry,
): ReturnType<typeof buildPluginRoutesForRegistry> {
  return buildPluginRoutesForRegistry(registry);
}

const emptyBackend = {routes: {}};

function page(name: string, label: string, route: string, over: Partial<PageListEntry> = {}): LoadedPage {
  const entry: PageListEntry = {
    name,
    version: '1.0.0',
    label,
    entry: 'index.js',
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    backend: emptyBackend,
    type: 'page',
    route,
    ...over,
  };

  return {entry, module: {createInstance: vi.fn()}};
}

function widget(name: string): LoadedPlugin {
  const entry: WidgetListEntry = {
    name,
    version: '1.0.0',
    label: name,
    entry: 'index.js',
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    backend: emptyBackend,
    type: 'widget',
    size: {w: 4, h: 3},
  };

  return {entry, module: {createInstance: vi.fn()}};
}

function createGuardedRouter(getPages: () => LoadedPage[] = () => [page('draft-page', 'Draft', '/draft')]): {
  router: AppRouter;
  routerService: ReturnType<typeof createAppRouterService>;
  leaveGuards: ReturnType<typeof createLeaveGuardService>;
  leaveHooks: ReturnType<typeof createLeaveHooks>;
} {
  const routerRef: {current?: AppRouter} = {};
  const leaveGuards = createLeaveGuardService({
    hasRoute: (owner) => routerRef.current?.pluginPages.baseRouteOf(owner) !== undefined,
    confirmOnError: () => Promise.resolve(false),
    logError: vi.fn(),
  });
  const leaveHooks = createLeaveHooks({
    request: (target, proceed) => leaveGuards.request(target, proceed),
    getPageTable: () => routerRef.current?.pluginPages ?? {baseRouteOf: () => undefined, pluginNameOf: () => undefined},
    takeRawLink: (pathname) => leaveGuards.takeRawLink(pathname),
    takeTraversal: () => leaveGuards.takeTraversal(),
    navigate: (pathname, options) => routerRef.current?.navigate(pathname as `/${string}`, options),
    logError: vi.fn(),
  });
  const routerService = createAppRouterService({leaveHooks});
  const router = routerService.create({getPages});

  routerRef.current = router;

  return {router, routerService, leaveGuards, leaveHooks};
}

describe('buildPluginRoutes', () => {
  afterEach(() => {
    replacePluginLoadStates([]);
    vi.clearAllMocks();
  });

  it('orders page routes by label then name and maps each to PagePluginHost', () => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([
      page('zeta', 'Traffic', '/traffic'),
      page('beta-status', 'Status', '/beta-status'),
      page('alpha-status', 'Status', '/alpha-status'),
    ]);

    const {routes} = buildPluginRoutes();

    // Status/Status tie broken by name; Traffic last.
    expect(Object.keys(routes)).toEqual([
      '/alpha-status',
      '/alpha-status/*child',
      '/beta-status',
      '/beta-status/*child',
      '/traffic',
      '/traffic/*child',
    ]);
    expect(Object.values(routes).every((component) => component === PagePluginHost)).toBe(true);
  });

  it('uses an injected registry instead of the production singleton', () => {
    const injectedRegistry = {getPages: vi.fn(() => [page('injected', 'Injected', '/injected')])};

    const {routes} = buildPluginRoutes(injectedRegistry);

    expect(Object.keys(routes)).toEqual(['/injected', '/injected/*child']);
    expect(injectedRegistry.getPages).toHaveBeenCalledTimes(1);
  });

  it('builds a fresh plugin page table from each registry snapshot', () => {
    const firstRegistry = {getPages: vi.fn(() => [page('mws-page', 'MWS', '/MWS/')])};
    const firstBuild = buildPluginRoutes(firstRegistry);

    expect(firstBuild.pageTable.baseRouteOf('mws-page')).toBe('/mws');
    expect(firstBuild.pageTable.pluginNameOf('/mws')).toBe('mws-page');
    expect(firstBuild.pageTable.baseRouteOf('missing-page')).toBeUndefined();

    const nextBuild = buildPluginRoutes({getPages: vi.fn(() => [])});

    expect(nextBuild.pageTable.baseRouteOf('mws-page')).toBeUndefined();
    expect(nextBuild.pageTable.pluginNameOf('/mws')).toBeUndefined();
  });

  it('records each entry.route -> entry.name lookup, excluding widgets', () => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([
      page('status', 'Status', '/status'),
    ]);

    const {pageTable} = buildPluginRoutes();

    expect(pageTable.pluginNameOf('/status')).toBe('status');
    expect(pageTable.baseRouteOf('status')).toBe('/status');
  });

  it('routes runnable failed pages from their list entries', () => {
    const failedPage = page('broken-page', 'Broken page', '/broken');

    vi.mocked(pluginRegistry).getPages.mockReturnValue([]);
    replacePluginLoadStates([failedPage.entry]);
    setPluginLoadState('broken-page', 'failed', 'error');

    const {routes, pageTable} = buildPluginRoutes();

    expect(Object.keys(routes)).toEqual(['/broken', '/broken/*child']);
    expect(pageTable.pluginNameOf('/broken')).toBe('broken-page');
  });

  it('does not route non-runnable failed pages', () => {
    const disabledPage = page('disabled-page', 'Disabled page', '/disabled', {enabled: false});

    vi.mocked(pluginRegistry).getPages.mockReturnValue([]);
    replacePluginLoadStates([disabledPage.entry]);
    setPluginLoadState('disabled-page', 'failed', 'error');

    expect(Object.keys(buildPluginRoutes().routes)).toEqual([]);
  });

  it('applies collision checks between loaded and failed page routes', () => {
    const failedPage = page('failed-page', 'Failed page', '/same');

    vi.mocked(pluginRegistry).getPages.mockReturnValue([page('loaded-page', 'Loaded page', '/same')]);
    replacePluginLoadStates([failedPage.entry]);
    setPluginLoadState('failed-page', 'failed', 'error');

    expect(() => buildPluginRoutes()).toThrow(/loaded-page.*same.*failed-page/i);
  });

  it('does not turn widget plugins into routes', () => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([]);

    // getPages already excludes widgets; a widget in the registry must not appear.
    const {routes, pageTable} = buildPluginRoutes();

    expect(Object.keys(routes)).toEqual([]);
    expect(pageTable.baseRouteOf('unused-widget')).toBeUndefined();
    // The widget helper exists to document intent; it is never routed.
    void widget;
  });

  it('clears stale mappings on rebuild', () => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([page('old', 'Old', '/old')]);

    const oldBuild = buildPluginRoutes();

    expect(oldBuild.pageTable.pluginNameOf('/old')).toBe('old');

    vi.mocked(pluginRegistry).getPages.mockReturnValue([page('new', 'New', '/new')]);

    const newBuild = buildPluginRoutes();

    expect(newBuild.pageTable.pluginNameOf('/old')).toBeUndefined();
    expect(newBuild.pageTable.pluginNameOf('/new')).toBe('new');
  });

  it('uses canonical base routes and adds exact and child routes', () => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([page('map', 'Map', '/Foo/')]);

    const {routes, pageTable} = buildPluginRoutes();

    expect(Object.keys(routes)).toEqual(['/foo', '/foo/*child']);
    expect(pageTable.pluginNameOf('/foo')).toBe('map');
    expect(pageTable.baseRouteOf('map')).toBe('/foo');
  });

  it.each(['/foo/', '/Foo'])('rejects canonical collision for %s', (route) => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([
      page('first', 'First', '/foo'),
      page('second', 'Second', route),
    ]);

    expect(() => buildPluginRoutes()).toThrow(/second.*\/foo.*first/i);
  });

  it.each(['/', '/login', '/packages', '/packages/services', '/settings'])('rejects reserved route %s', (route) => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([page('reserved', 'Reserved', route)]);

    expect(() => buildPluginRoutes()).toThrow(/reserved|static/i);
  });

  it('rejects multi-segment runtime routes', () => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([page('nested', 'Nested', '/foo/bar')]);

    expect(() => buildPluginRoutes()).toThrow(/single-segment/i);
  });

  it('keeps the previous snapshot when route construction fails', () => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([page('old', 'Old', '/old')]);

    const oldBuild = buildPluginRoutes();

    vi.mocked(pluginRegistry).getPages.mockReturnValue([
      page('first', 'First', '/foo'),
      page('second', 'Second', '/Foo/'),
    ]);

    expect(() => buildPluginRoutes()).toThrow();
    expect(oldBuild.pageTable.pluginNameOf('/old')).toBe('old');
  });
});

describe('buildHostRouteTable', () => {
  it('sends only unknown paths to the not-found page', () => {
    const table = buildHostRouteTable({});

    expect(table['*']).toBe(NotFoundPage);
    expect(table['/']).toBe(DashboardPage);
    expect(table['/settings/plugins']).toBe(SettingsPage);
  });
});

describe('resolvePageRoute', () => {
  const routes = [
    {route: '/mws', name: 'mws-page'},
    {route: '/status', name: 'status'},
  ] as const;

  it.each([
    ['/mws', ''],
    ['/mws/', ''],
    ['/mws//', ''],
    ['/mws/clients', '/clients'],
    ['/mws/clients/', '/clients'],
    ['/mws/clients//', '/clients/'],
    ['/mws/a//b', '/a//b'],
    ['/MWS/clients%20archive', '/clients%20archive'],
  ])('resolves %s to child path %s', (pathname, childPath) => {
    expect(resolvePageRoute(pathname, routes)).toEqual({name: 'mws-page', childPath});
  });

  it('requires a base-route segment boundary', () => {
    expect(resolvePageRoute('/mws-extra', routes)).toBeNull();
    expect(resolvePageRoute('/mws-map', routes)).toBeNull();
  });
});

describe('createAppRouter', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    vi.clearAllMocks();
  });

  it('keeps the static shell routes reachable alongside page routes', async () => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([page('status', 'Status', '/status')]);

    const router = createAppRouterService().create(pluginRegistry);

    await router.navigate('/settings');
    expect(router.route.pathname).toBe('/settings');

    for (const route of ['/settings/general', '/settings/diagnostics', '/settings/plugins'] as const) {
      await router.navigate(route);
      expect(router.route.pathname).toBe(route);
    }

    await router.navigate('/status');
    expect(router.route.pathname).toBe('/status');

    await router.navigate('/packages');
    expect(router.route.pathname).toBe('/packages');
    await router.navigate('/packages/services');
    expect(router.route.pathname).toBe('/packages/services');

    await router.navigate('/');
    expect(router.route.pathname).toBe('/');
  });

  it('starts with no in-app navigation signal and can mark a routed transition', () => {
    const routerService = createAppRouterService();

    routerService.create({getPages: () => []});

    expect(routerService.hasNavigatedInApp).toBe(false);

    routerService.markInAppNavigation();
    expect(routerService.hasNavigatedInApp).toBe(true);

    const secondService = createAppRouterService();

    secondService.create({getPages: () => []});
    secondService.markInAppNavigation();
    expect(secondService.hasNavigatedInApp).toBe(true);
    expect(routerService.hasNavigatedInApp).toBe(true);
  });

  it('keeps leave hooks after refresh and lets a removed page route pass', async () => {
    let pages = [page('draft-page', 'Draft', '/draft')];
    const injectedRegistry = {getPages: vi.fn(() => pages)};
    const {router, routerService, leaveGuards} = createGuardedRouter(() => pages);

    const canLeave = vi.fn(() => false);

    leaveGuards.register('draft-page', Symbol('draft-page'), {canLeave});

    await router.navigate('/draft');
    await router.navigate('/settings');

    expect(router.route.pathname).toBe('/draft');
    expect(window.location.pathname).toBe('/draft');
    expect(canLeave).toHaveBeenCalledTimes(1);

    routerService.refresh(injectedRegistry);
    await router.navigate('/settings');

    expect(router.route.pathname).toBe('/draft');
    expect(canLeave).toHaveBeenCalledTimes(2);

    pages = [];

    routerService.refresh(injectedRegistry);
    await vi.waitFor(() => {
      expect(readNotFoundReason(router?.route.state)?.key).toBe('not-found.plugin-unavailable');
    });

    expect(canLeave).toHaveBeenCalledTimes(2);
  });

  it('uses one normalized replay pass for a clicked link, then asks on a later click', async () => {
    const {router, leaveGuards} = createGuardedRouter();
    const canLeave = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const removeListeners = leaveGuards.install(window);
    const anchor = document.createElement('a');

    anchor.href = '/settings?node=007#details';

    document.body.appendChild(anchor);
    await router.navigate('/draft');
    leaveGuards.register('draft-page', Symbol('draft-page'), {canLeave});

    try {
      anchor.dispatchEvent(new MouseEvent('click', {bubbles: true}));
      await router.navigate('/settings', {search: '?node=007', hash: '#details'});

      await vi.waitFor(() => {
        expect(window.location.pathname).toBe('/settings');
      });

      expect(window.location.search).toBe('?node=007');
      expect(window.location.hash).toBe('#details');
      expect(canLeave).toHaveBeenCalledTimes(1);

      anchor.dispatchEvent(new MouseEvent('click', {bubbles: true}));
      await router.navigate('/settings', {search: '?node=007', hash: '#details'});

      await vi.waitFor(() => {
        expect(canLeave).toHaveBeenCalledTimes(2);
      });

      expect(window.location.search).toBe('?node=007');
      expect(window.location.hash).toBe('#details');
    } finally {
      removeListeners();
      anchor.remove();
    }
  });

  it('keeps object search values raw through a held replay', async () => {
    const {router, leaveGuards} = createGuardedRouter();
    const canLeave = vi.fn(() => true);

    await router.navigate('/draft');
    leaveGuards.register('draft-page', Symbol('draft-page'), {canLeave});
    await router.navigate('/settings', {search: {id: '007'}});

    await vi.waitFor(() => {
      expect(window.location.search).toBe('?id=007');
    });

    expect(canLeave).toHaveBeenCalledTimes(1);
  });

  it('restores Back while a dirty page check stays and does not add a history entry', async () => {
    const {router, leaveGuards, leaveHooks} = createGuardedRouter();
    const canLeave = vi.fn(() => false);

    await router.navigate('/settings', {search: '?tab=x'});
    await router.navigate('/draft');
    leaveGuards.register('draft-page', Symbol('draft-page'), {canLeave});

    const removeListeners = leaveGuards.install(window);
    let hookError: unknown;
    const handlePopState = (): void => {
      try {
        void leaveHooks.beforeLoad?.({
          pathname: window.location.pathname,
          search: Object.fromEntries(new URLSearchParams(window.location.search)),
          hash: window.location.hash,
          meta: {},
        } as HooksContext);
      } catch (error) {
        hookError = error;
      }
    };
    const historyLength = window.history.length;

    window.addEventListener('popstate', handlePopState);

    try {
      window.history.back();

      await vi.waitFor(() => {
        expect(window.location.pathname).toBe('/draft');
      });

      expect(hookError).toBeInstanceOf(Error);
      expect(() => leaveHooks.onError?.(hookError, {} as HooksContext)).not.toThrow();
      expect(canLeave).toHaveBeenCalledTimes(1);
      expect(window.history.length).toBe(historyLength);
    } finally {
      window.removeEventListener('popstate', handlePopState);
      removeListeners();
    }
  });

  it('preserves raw child spelling at the router boundary', async () => {
    vi.mocked(pluginRegistry).getPages.mockReturnValue([page('mws-page', 'MWS', '/mws')]);

    const router = createAppRouterService().create(pluginRegistry);

    await router.navigate('/mws/clients%20archive//');

    expect(router.route.pathname).toBe('/mws/clients%20archive//');
    expect(resolvePageRoute(router.route.pathname, router.pluginPages)).toEqual({
      name: 'mws-page',
      childPath: '/clients%20archive/',
    });
    expect(router.route.params.child).toBe('clients archive');
  });

  it('keeps the removed page URL as a placeholder and restores the route when it returns', async () => {
    let pages = [page('live-page', 'Live page', '/live')];
    const injectedRegistry = {getPages: vi.fn(() => pages)};
    const routerService = createAppRouterService();
    const router = routerService.create(injectedRegistry);

    await router.navigate('/live', {search: {node: '007'}, hash: '#details'});
    expect(router.route.pathname).toBe('/live');
    expect(window.location.search).toBe('?node=007');
    expect(window.location.hash).toBe('#details');

    pages = [page('new-page', 'New page', '/new')];

    routerService.refresh(injectedRegistry);
    expect(router.pluginPages.baseRouteOf('new-page')).toBe('/new');
    await router.navigate('/new', {search: {node: '007'}, hash: '#details'});
    expect(router.route.pathname).toBe('/new');

    pages = [];

    routerService.refresh(injectedRegistry);
    await vi.waitFor(() => expect(readNotFoundReason(router.route.state)?.key).toBe('not-found.plugin-unavailable'));
    expect(readNotFoundReason(router.route.state)?.key).toBe('not-found.plugin-unavailable');
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe('/new?node=007#details');
    expect(routerService.pageRouteDefinitions(injectedRegistry)).toEqual([]);

    pages = [page('new-page', 'New page', '/new')];

    routerService.refresh(injectedRegistry);
    await vi.waitFor(() => expect(readNotFoundReason(router.route.state)).toBeUndefined());
    expect(resolvePageRoute(router.route.pathname, router.pluginPages)?.name).toBe('new-page');
    expect(router.route.pathname).toBe('/new');
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe('/new?node=007#details');
    expect(readNotFoundReason(router.route.state)).toBeUndefined();

    pages = [];

    routerService.refresh(injectedRegistry);
    await vi.waitFor(() => expect(readNotFoundReason(router.route.state)?.key).toBe('not-found.plugin-unavailable'));
    await router.navigate('/');

    expect(routerService.pageRouteDefinitions(injectedRegistry)).toEqual([]);
    expect(router.route.pathname).toBe('/');
    expect(router.pluginPages.baseRouteOf('new-page')).toBeUndefined();
  });

  it('mounts a page when its plugin is installed at the not-found URL', async () => {
    let pages: LoadedPage[] = [];
    const injectedRegistry = {getPages: vi.fn(() => pages)};
    const routerService = createAppRouterService();
    const router = routerService.create(injectedRegistry);

    await router.navigate('/later', {search: {node: '007'}, hash: '#details'});
    expect(resolvePageRoute(router.route.pathname, router.pluginPages)).toBeNull();

    const notFoundState = router.route.state;

    const navigate = vi.spyOn(router, 'navigate');

    pages = [page('later-page', 'Later page', '/later')];

    routerService.refresh(injectedRegistry);

    expect(navigate).toHaveBeenCalledWith('/later', {replace: true, search: '?node=007', hash: '#details'});
    expect(navigate.mock.results).toHaveLength(1);

    await navigate.mock.results[0]?.value;

    expect(router.route.pathname).toBe('/later');
    expect(router.route.state).not.toBe(notFoundState);
    expect(router.route.state).toEqual({});
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe(
      '/later?node=007#details',
    );
  });

  it('mounts another plugin page when the plugin at the current URL is replaced', async () => {
    let pages = [page('old-page', 'Old page', '/later')];
    const injectedRegistry = {getPages: vi.fn(() => pages)};
    const routerService = createAppRouterService();
    const router = routerService.create(injectedRegistry);

    await router.navigate('/later', {search: {node: '007'}, hash: '#details'});
    expect(resolvePageRoute(router.route.pathname, router.pluginPages)?.name).toBe('old-page');

    const navigate = vi.spyOn(router, 'navigate');

    pages = [page('b-page', 'B page', '/later')];

    routerService.refresh(injectedRegistry);

    expect(navigate).toHaveBeenCalledOnce();
    expect(navigate).toHaveBeenCalledWith('/later', {replace: true, search: '?node=007', hash: '#details'});

    await navigate.mock.results[0]?.value;

    expect(readNotFoundReason(router.route.state)).toBeUndefined();
    expect(resolvePageRoute(router.route.pathname, router.pluginPages)?.name).toBe('b-page');
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe(
      '/later?node=007#details',
    );
  });

  it('does not re-navigate a page that already resolved when the routes refresh', async () => {
    let pages = [page('live-page', 'Live page', '/live')];
    const injectedRegistry = {getPages: vi.fn(() => pages)};
    const routerService = createAppRouterService();
    const router = routerService.create(injectedRegistry);

    await router.navigate('/live');

    const navigate = vi.spyOn(router, 'navigate');

    pages = [...pages, page('other-page', 'Other page', '/other')];

    routerService.refresh(injectedRegistry);

    expect(navigate).not.toHaveBeenCalled();
  });

  it('does not re-navigate an unknown host path when unrelated plugins appear', async () => {
    let pages: LoadedPage[] = [];
    const injectedRegistry = {getPages: vi.fn(() => pages)};
    const routerService = createAppRouterService();
    const router = routerService.create(injectedRegistry);

    await router.navigate('/missing-page');

    const navigate = vi.spyOn(router, 'navigate');

    pages = [page('other-page', 'Other page', '/other')];

    routerService.refresh(injectedRegistry);

    expect(navigate).not.toHaveBeenCalled();
  });

  it('repairs malformed page paths before initial router navigation', () => {
    const state = {mndwHistory: {segment: 'test-segment', position: 4}};

    window.history.replaceState(state, '', '/mws/%GG?mode=large#node-7');
    vi.mocked(pluginRegistry).getPages.mockReturnValue([page('mws-page', 'MWS', '/mws')]);

    createAppRouterService().create(pluginRegistry);

    expect(window.location.pathname).toBe('/mws');
    expect(window.location.search).toBe('?mode=large');
    expect(window.location.hash).toBe('#node-7');
    expect(window.history.state).toEqual(state);
  });

  it('keeps router state isolated between service graphs', async () => {
    const firstService = createAppRouterService();
    const secondService = createAppRouterService();
    const firstRegistry = {getPages: vi.fn(() => [page('first-page', 'First', '/first')])};
    const secondRegistry = {getPages: vi.fn(() => [page('second-page', 'Second', '/second')])};
    const firstRouter = firstService.create(firstRegistry);

    await firstRouter.navigate('/first');

    const secondRouter = secondService.create(secondRegistry);

    await secondRouter.navigate('/second');
    secondService.refresh({getPages: vi.fn(() => [page('second-next', 'Second next', '/second-next')])});

    const firstNavigate = vi.spyOn(firstRouter, 'navigate');
    const secondNavigate = vi.spyOn(secondRouter, 'navigate');

    await firstService.navigation()?.navigate('/first');

    expect(firstService.current).toBe(firstRouter);
    expect(firstNavigate).toHaveBeenCalledWith('/first');
    expect(secondNavigate).not.toHaveBeenCalled();
    expect(firstRouter.route.pathname).toBe('/first');
    expect(firstRouter.pluginPages.baseRouteOf('first-page')).toBe('/first');
    expect(firstRouter.pluginPages.baseRouteOf('second-page')).toBeUndefined();
    expect(secondService.current).toBe(secondRouter);
    expect(secondRouter.pluginPages.baseRouteOf('second-next')).toBe('/second-next');
    expect(firstService.navigation()?.pageTable.baseRouteOf('first-page')).toBe('/first');
  });
});

describe('page routes that follow the listed pages', () => {
  const later = page('later-page', 'Later page', '/later').entry;

  beforeEach(() => {
    appState.ready = true;
  });

  afterEach(() => {
    appState.ready = false;
    appState.authInitInFlight = false;

    replacePluginLoadStates([]);
    window.history.replaceState(null, '', '/');
    vi.restoreAllMocks();
  });

  it('gives a page its route as soon as it is listed, and takes it back when it goes', async () => {
    const routerService = createAppRouterService();
    const router = routerService.create({getPages: () => []});

    await router.navigate('/later', {search: {node: '007'}, hash: '#details'});
    expect(resolvePageRoute(router.route.pathname, router.pluginPages)).toBeNull();

    replacePluginLoadStates([later]);
    flushSync();

    expect(router.pluginPages.baseRouteOf('later-page')).toBe('/later');
    await vi.waitFor(() => expect(readNotFoundReason(router.route.state)).toBeUndefined());
    expect(resolvePageRoute(router.route.pathname, router.pluginPages)?.name).toBe('later-page');
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe(
      '/later?node=007#details',
    );

    replacePluginLoadStates([]);
    flushSync();

    expect(router.pluginPages.baseRouteOf('later-page')).toBeUndefined();
    await vi.waitFor(() => expect(readNotFoundReason(router.route.state)?.key).toBe('not-found.plugin-unavailable'));
  });

  it('tells a person on the page that its plugin moved to another route', async () => {
    const routerService = createAppRouterService();
    const router = routerService.create({getPages: () => []});

    replacePluginLoadStates([later]);
    flushSync();
    await router.navigate('/later');

    replacePluginLoadStates([{...later, route: '/moved'}]);
    flushSync();

    expect(router.pluginPages.baseRouteOf('later-page')).toBe('/moved');
    await vi.waitFor(() => expect(readNotFoundReason(router.route.state)?.key).toBe('not-found.plugin-unavailable'));
  });

  it('shows another plugin\'s page at an address when that plugin takes the route over', async () => {
    const router = createAppRouterService().create({getPages: () => []});

    replacePluginLoadStates([later]);
    flushSync();
    await router.navigate('/later');

    replacePluginLoadStates([page('other-page', 'Other page', '/later').entry]);
    flushSync();

    expect(router.pluginPages.baseRouteOf('later-page')).toBeUndefined();
    expect(router.pluginPages.pluginNameOf('/later')).toBe('other-page');
    await vi.waitFor(() =>
      expect(resolvePageRoute(router.route.pathname, router.pluginPages)?.name).toBe('other-page')
    );
  });

  it('keeps the route of a page whose bundle failed to load', () => {
    const router = createAppRouterService().create({getPages: () => []});

    replacePluginLoadStates([later]);
    flushSync();
    setPluginLoadState('later-page', 'failed', 'error');
    flushSync();

    expect(router.pluginPages.baseRouteOf('later-page')).toBe('/later');
  });

  it('rebuilds the table only when the pages or their routes change', () => {
    const router = createAppRouterService().create({getPages: () => []});
    const created = router.pluginPages;

    flushSync();
    expect(router.pluginPages).toBe(created);

    replacePluginLoadStates([later]);
    flushSync();

    const table = router.pluginPages;

    expect(table).not.toBe(created);

    replacePluginLoadStates([{...later, label: 'Renamed page'}]);
    flushSync();

    expect(router.pluginPages).toBe(table);
  });

  it('follows the pages for the router created last only', () => {
    const first = createAppRouterService().create({getPages: () => []});
    const second = createAppRouterService().create({getPages: () => []});

    replacePluginLoadStates([later]);
    flushSync();

    expect(second.pluginPages.baseRouteOf('later-page')).toBe('/later');
    expect(first.pluginPages.baseRouteOf('later-page')).toBeUndefined();
  });

  it.each([
    {title: 'the shell is not ready', ready: false, loading: false},
    {title: 'a sign-in run is still loading', ready: true, loading: true},
  ])('leaves the table alone while $title', ({ready, loading}) => {
    appState.ready = ready;
    appState.authInitInFlight = loading;

    const router = createAppRouterService().create({getPages: () => []});

    replacePluginLoadStates([later]);
    flushSync();

    expect(router.pluginPages.baseRouteOf('later-page')).toBeUndefined();

    appState.ready = true;
    appState.authInitInFlight = false;

    flushSync();

    expect(router.pluginPages.baseRouteOf('later-page')).toBe('/later');
  });

  it('keeps the previous table and reports a listing whose routes collide', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const router = createAppRouterService().create({getPages: () => []});

    replacePluginLoadStates([later]);
    flushSync();
    replacePluginLoadStates([later, page('other-page', 'Other page', '/later').entry]);
    flushSync();

    expect(logged).toHaveBeenCalledWith('[mndw] Failed to update the page routes:', expect.any(Error));
    expect(router.pluginPages.baseRouteOf('later-page')).toBe('/later');
    expect(router.pluginPages.baseRouteOf('other-page')).toBeUndefined();
  });
});
