// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, tick, unmount} from 'svelte';
import {type MndwSpinner, defineMndwUi} from '@mndw/ui';

vi.mock('../runtime/plugin-loader.js', () => ({
  retryPluginLoad: vi.fn(),
  syncPlugins: vi.fn().mockResolvedValue(false),
}));

vi.mock('../runtime/plugin-context.js', () => ({
  createPluginContextServices: vi.fn((services: unknown) => services),
  createPluginContext: vi.fn((options: {
    entry: {frame?: boolean};
    instanceId: string;
    pageRoute: unknown;
    page?: {
      setTitle: (title: string) => void;
      setActions: (actions: readonly unknown[]) => void;
      useHeaderSlot: (placement?: 'end' | 'after-title') => HTMLElement;
      clear: () => void;
    };
  }) => {
    const controller = new AbortController();

    return {
      context: {
        kind: 'page',
        instanceId: options.instanceId,
        pageRoute: options.pageRoute,
        signal: controller.signal,
        page: options.page === undefined ? undefined : {frame: options.entry.frame !== false},
      },
      dispose: vi.fn(() => controller.abort()),
    };
  }),
}));

vi.mock('../services/storage.service.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/storage.service.js')>(),
  clearInstanceStorage: vi.fn(),
}));

import type {MndwPlugin, PluginContext, PluginInstance} from '@mndw/sdk';
import {type PluginContextHandle, createPluginContext} from '../runtime/plugin-context.js';
import {type LoadedPage, type PluginRegistry, createPluginRegistry} from '../runtime/plugin-registry.js';
import type {PageListEntry} from '../runtime/plugin-types.js';
import {SANDBOX_RELOAD_EVENT, type SandboxReloadDetail} from '../runtime/sandbox-loader.js';
import {PAGE_PLUGIN_LOADING_DELAY_MS, PAGE_PLUGIN_SLOW_TIMEOUT_MS, PLUGIN_STORAGE_PREFIX} from '../constants.js';
import {appState} from '../state/app.svelte.js';
import type {AppRouter} from '../router/create-app-router.js';
import {
  applyPluginListSnapshot,
  replacePluginLoadStates,
  setPluginLoadState,
} from '../runtime/plugin-load-state.svelte.js';
import {retryPluginLoad} from '../runtime/plugin-loader.js';
import PagePluginHost from './PagePluginHost.svelte';
import {createHostServices} from '../host-services.js';
import {createHostServicesContext} from '../host-services-context.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {ScopedPluginStorage} from '../services/storage.service.js';

const emptyBackend = {routes: {}};

function pagePlugin(name: string, route = `/${name}`, frame?: boolean): LoadedPage {
  const entry: PageListEntry = {
    name,
    version: '1.0.0',
    label: name,
    entry: 'index.js',
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    backend: emptyBackend,
    type: 'page',
    route,
    ...(frame === undefined ? {} : {frame}),
  };
  const createInstance = vi.fn((_container: HTMLElement, _context: PluginContext): PluginInstance => ({
    unmount: vi.fn(),
  }));

  return {entry, module: {createInstance} as unknown as MndwPlugin};
}

function createInstanceMock(plugin: LoadedPage) {
  const createInstance = Reflect.get(plugin.module, 'createInstance') as (
    this: void,
    ...args: Parameters<MndwPlugin['createInstance']>
  ) => ReturnType<MndwPlugin['createInstance']>;

  return vi.mocked(createInstance);
}

function contextFor(plugin: LoadedPage, callIndex = -1): PluginContext {
  const context = createInstanceMock(plugin).mock.calls.at(callIndex)?.[1];

  if (context === undefined) {
    throw new Error(`No context passed to ${plugin.entry.name}`);
  }

  return context;
}

function contextHandleFor(context: PluginContext): PluginContextHandle {
  const result = vi.mocked(createPluginContext).mock.results.find(({value}) =>
    (value as PluginContextHandle).context === context
  );

  if (result === undefined) {
    throw new Error('Plugin context handle was not created');
  }

  return result.value as PluginContextHandle;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
} {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });

  return {promise, resolve, reject};
}

const pageA = pagePlugin('page-a');
const pageB = pagePlugin('page-b');
const pluginRegistry = {
  get: vi.fn(),
  getPages: vi.fn((): LoadedPage[] => []),
  getWidgets: vi.fn(() => []),
} as unknown as PluginRegistry;
const services = {...createHostServices(), registry: pluginRegistry};

let router!: AppRouter;
const components: Array<ReturnType<typeof mount>> = [];

async function unmountTracked(component: ReturnType<typeof mount>): Promise<void> {
  const index = components.indexOf(component);

  if (index >= 0) {
    components.splice(index, 1);
  }

  await unmount(component);
}

async function setup(options: {
  pathname?: string;
  pages?: LoadedPage[];
  beforeMount?: (target: HTMLElement) => void;
} = {}): Promise<{component: ReturnType<typeof mount>; target: HTMLElement}> {
  const pages = options.pages ?? [pageA, pageB];

  vi.mocked(pluginRegistry).getPages.mockReturnValue(pages);
  vi.mocked(pluginRegistry).get.mockImplementation((name: string) =>
    pages.find((candidate) => candidate.entry.name === name)
  );
  window.history.replaceState(null, '', options.pathname ?? '/page-a');

  router = services.router.create(pluginRegistry);

  await router.navigate((options.pathname ?? '/page-a') as `/${string}`);

  const target = document.createElement('div');

  document.body.appendChild(target);
  options.beforeMount?.(target);

  const component = mount(
    PagePluginHost,
    {
      target,
      context: createHostServicesContext(services),
    },
  );

  components.push(component);
  flushSync();

  return {component, target};
}

describe('PagePluginHost', () => {
  beforeEach(async () => {
    defineMndwUi();

    appState.hostInfo = null;

    replacePluginLoadStates([]);
    vi.mocked(retryPluginLoad).mockReset();

    for (const plugin of [pageA, pageB]) {
      createInstanceMock(plugin)
        .mockReset()
        .mockImplementation(() => ({unmount: vi.fn()}));
    }

    vi.mocked(pluginRegistry).getPages.mockReturnValue([pageA, pageB]);
    vi.mocked(pluginRegistry).get.mockImplementation((name: string) =>
      name === 'page-a' ? pageA : name === 'page-b' ? pageB : undefined
    );

    vi.mocked(createPluginContext).mockClear();

    const {clearInstanceStorage} = await import('../services/storage.service.js');

    vi.mocked(clearInstanceStorage).mockClear();
  });

  afterEach(async () => {
    for (const component of components.splice(0)) {
      await unmount(component);
    }

    await router.navigate('/');
    vi.clearAllMocks();
    replacePluginLoadStates([]);
    localStorage.clear();

    document.body.innerHTML = '';
    appState.hostInfo = null;
  });

  it('mounts routed page into its own child container', async () => {
    const pageUnmount = vi.fn();

    createInstanceMock(pageA).mockReturnValueOnce({unmount: pageUnmount});

    const {target} = await setup();
    const child = target.querySelector('.mndw-page-plugin__mount');

    expect(child).not.toBeNull();
    expect(createInstanceMock(pageA)).toHaveBeenCalledWith(
      child,
      expect.objectContaining({kind: 'page', instanceId: 'page-a:page', pageRoute: expect.anything()}),
    );
    expect(target.querySelector('h1')?.textContent).toBe('page-a');
    expect(vi.mocked(createPluginContext).mock.calls[0]?.[0].page).toEqual(
      expect.objectContaining({setTitle: expect.any(Function), setActions: expect.any(Function)}),
    );

    const pageInstanceId = contextFor(pageA).instanceId;
    const pageStorage = new ScopedPluginStorage(
      `${PLUGIN_STORAGE_PREFIX}:page-a:instance:${pageInstanceId}:`,
      'page-a',
    );
    const tileStorage = new ScopedPluginStorage(
      `${PLUGIN_STORAGE_PREFIX}:page-a:instance:page-a:1:`,
      'page-a',
    );

    await pageStorage.set('surface', 'page');
    await tileStorage.set('surface', 'tile');

    await expect(pageStorage.get('surface')).resolves.toBe('page');
    await expect(tileStorage.get('surface')).resolves.toBe('tile');

    const [component] = components;

    if (component === undefined) {
      throw new Error('Page component was not mounted');
    }

    await unmountTracked(component);
    expect(pageUnmount).toHaveBeenCalledOnce();
  });

  it('does not move focus on a direct initial page load', async () => {
    const focusTarget = document.createElement('button');

    focusTarget.textContent = 'Current focus';

    const {target} = await setup({beforeMount: (mountTarget) => {
      mountTarget.append(focusTarget);
      focusTarget.focus();
    }});

    expect(document.activeElement).toBe(focusTarget);
    expect(document.activeElement).not.toBe(target.querySelector('h1'));
  });

  it('keeps focus on child-path changes and moves it to the title when the plugin page changes', async () => {
    const {target} = await setup();
    const focusTarget = document.createElement('button');

    focusTarget.textContent = 'Current focus';

    target.append(focusTarget);
    focusTarget.focus();

    expect(document.activeElement).toBe(focusTarget);

    await router.navigate('/page-a/settings');
    flushSync();

    expect(document.activeElement).toBe(focusTarget);

    await router.navigate('/page-b');
    flushSync();
    await tick();

    expect(document.activeElement).toBe(target.querySelector('h1'));
    expect(target.querySelector('h1')?.textContent).toBe('page-b');
  });

  it('moves focus into a page reached through an in-app navigation signal', async () => {
    const {target} = await setup({pathname: '/settings'});
    const focusTarget = document.createElement('button');

    focusTarget.textContent = 'Content link';

    target.append(focusTarget);
    focusTarget.focus();

    services.router.markInAppNavigation();
    await services.router.navigation()?.navigate('/page-a');
    flushSync();
    await tick();

    expect(document.activeElement).toBe(target.querySelector('h1'));
    expect(target.querySelector('h1')?.textContent).toBe('page-a');
  });

  it('clears the previous plugin header actions and slots when navigating to another page', async () => {
    const {target} = await setup();
    const pageHost = vi.mocked(createPluginContext).mock.calls[0]?.[0].page;

    if (pageHost === undefined) {
      throw new Error('Page host context was not created');
    }

    const slot = pageHost.useHeaderSlot('after-title');
    const badge = document.createElement('span');

    badge.textContent = 'Page A badge';

    slot.append(badge);
    pageHost.setActions([{id: 'refresh', icon: 'refresh-cw', label: 'Refresh', onClick: (): void => {}}]);

    expect(target.querySelector('.mndw-page-frame__actions')).not.toBeNull();
    expect(badge.isConnected).toBe(true);

    await router.navigate('/page-b');
    flushSync();

    expect(target.querySelector('.mndw-page-frame__actions')).toBeNull();
    expect(badge.isConnected).toBe(false);
    expect(target.querySelector('.mndw-page-frame__slot')).toBeNull();
  });

  it('keeps the host title and exposes frame false for a bare page plugin', async () => {
    const barePage = pagePlugin('bare-page', '/bare-page', false);
    const {target} = await setup({pathname: '/bare-page', pages: [pageA, pageB, barePage]});
    const context = contextFor(barePage);

    if (context.kind !== 'page') {
      throw new Error('Expected a page context');
    }

    expect(context.page?.frame).toBe(false);
    expect(target.querySelector('h1')?.textContent).toBe('bare-page');
    expect(target.querySelector('.mndw-page-frame__header')?.classList.contains('mndw-visually-hidden')).toBe(true);
    expect(target.querySelector('.mndw-page-frame__actions')).toBeNull();
  });

  it('sets the host theme on the plugin container and updates it while mounted', async () => {
    const priorTheme = services.theme.getTheme();

    services.theme.setTheme('dark');

    const {target} = await setup();
    const child = target.querySelector<HTMLElement>('.mndw-page-plugin__mount');

    expect(child?.dataset.theme).toBe('dark');
    services.theme.setTheme('light');
    expect(child?.dataset.theme).toBe('light');

    const [component] = components;

    if (component === undefined || child === null) {
      throw new Error('Page component was not mounted');
    }

    await unmountTracked(component);
    services.theme.setTheme('dark');
    expect(child.dataset.theme).toBe('light');
    services.theme.setTheme(priorTheme);
  });

  it('shows a failed-load placeholder and mounts after a successful retry', async () => {
    replacePluginLoadStates([pageA.entry]);
    setPluginLoadState('page-a', 'failed', 'error');

    let finishRetry: ((loaded: boolean) => void) | undefined;

    vi.mocked(pluginRegistry).getPages.mockReturnValue([pageB]);

    vi.mocked(pluginRegistry).get.mockImplementation((name: string) => name === 'page-b' ? pageB : undefined);

    vi.mocked(retryPluginLoad).mockImplementation((name: string) => {
      setPluginLoadState(name, 'loading');

      return new Promise((resolve) => {
        finishRetry = resolve;
      });
    });

    router = services.router.create(pluginRegistry);

    await router.navigate('/page-a');

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(
      PagePluginHost,
      {
        target,
        context: createHostServicesContext(services),
      },
    );

    components.push(component);
    flushSync();

    expect(target.textContent).toContain('Page “page-a” failed to load');
    expect(target.querySelector('mndw-button')?.textContent).toContain('Retry');
    expect(target.querySelector('.mndw-page-plugin__mount')).toBeNull();

    target.querySelector('mndw-button')?.click();
    await Promise.resolve();
    flushSync();

    expect(retryPluginLoad).toHaveBeenCalledWith('page-a');
    expect(target.querySelector('mndw-button')?.disabled).toBe(true);
    expect(target.querySelector('mndw-button')?.getAttribute('aria-busy')).toBe('true');

    vi.mocked(pluginRegistry).getPages.mockReturnValue([pageA, pageB]);

    vi.mocked(pluginRegistry).get.mockImplementation((pluginName: string) =>
      pluginName === 'page-a' ? pageA : pluginName === 'page-b' ? pageB : undefined
    );

    setPluginLoadState('page-a', 'loaded');
    finishRetry?.(true);
    await Promise.resolve();
    flushSync();

    expect(createInstanceMock(pageA)).toHaveBeenCalledOnce();
    expect(target.textContent).not.toContain('failed to load');

    await unmountTracked(component);
  });

  it('shows the opening text, not a failure, while a plugin loads for the first time', async () => {
    replacePluginLoadStates([pageA.entry]);

    const {target} = await setup();

    expect(target.querySelector<MndwSpinner>('mndw-spinner.mndw-page-plugin__notice')?.label)
      .toBe(hostT('page-plugin.opening', {title: 'page-a'}));
    expect(target.textContent).not.toContain('failed to load');
    expect(target.querySelector('mndw-button')).toBeNull();
  });

  it('shows the blocked-load reason on a page only for a blocked failure', async () => {
    const reason = 'This plugin runs code that mndw blocks for security. Update the plugin or contact its author.';

    replacePluginLoadStates([pageA.entry]);
    setPluginLoadState('page-a', 'failed', 'blocked');

    const {target} = await setup();

    expect(target.textContent).toContain('Page “page-a” failed to load');
    expect(target.textContent).toContain(reason);

    for (const failureKind of ['error', 'timeout'] as const) {
      setPluginLoadState('page-a', 'failed', failureKind);
      flushSync();

      expect(target.textContent).not.toContain(reason);
    }
  });

  it('keeps one page instance while child routes change and exposes controller navigation', async () => {
    const {component} = await setup();
    const context = contextFor(pageA);
    const seen: string[] = [];
    const unsubscribe = context.pageRoute?.childPath$.subscribe((path) => seen.push(path));

    await router.navigate('/page-a/clients');
    flushSync();

    expect(createInstanceMock(pageA)).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['', '/clients']);

    await context.pageRoute?.navigate('/settings');
    expect(router.route.pathname).toBe('/page-a/settings');
    expect(createInstanceMock(pageA)).toHaveBeenCalledTimes(1);

    unsubscribe?.unsubscribe();
    void component;
  });

  it('completes child route stream exactly once during teardown', async () => {
    const {component} = await setup();
    const context = contextFor(pageA);
    let completeCount = 0;

    context.pageRoute?.childPath$.subscribe({complete: () => completeCount += 1});
    await unmountTracked(component);

    expect(completeCount).toBe(1);
  });

  it('lets concurrent real router navigations settle on the later child path', async () => {
    const {component} = await setup();
    const context = contextFor(pageA);
    const pageRoute = context.pageRoute;

    if (pageRoute === undefined) {
      throw new Error('page route context was not created');
    }

    const first = pageRoute.navigate('/first');
    const second = pageRoute.navigate('/second');

    await Promise.all([first, second]);

    expect(router.route.pathname).toBe('/page-a/second');
    expect(createInstanceMock(pageA)).toHaveBeenCalledTimes(1);
    void component;
  });

  it('disposes pending page on navigation and keeps current page DOM after stale resolve', async () => {
    const pending = deferred<PluginInstance>();
    const staleUnmount = vi.fn();
    const currentUnmount = vi.fn();
    const marker = document.createElement('span');

    marker.className = 'current-page-marker';

    createInstanceMock(pageA).mockReturnValueOnce(pending.promise);
    createInstanceMock(pageB).mockImplementationOnce((container) => {
      container.appendChild(marker);

      return {unmount: currentUnmount};
    });

    const {component, target} = await setup();
    const staleContext = contextFor(pageA);
    const staleHandle = contextHandleFor(staleContext);

    await router.navigate('/page-b');
    flushSync();

    expect(staleHandle.dispose).toHaveBeenCalledOnce();
    expect(staleHandle.dispose).toHaveBeenCalledWith('host-navigation');
    expect(staleContext.signal.aborted).toBe(true);

    const currentContext = contextFor(pageB);
    const currentChild = target.querySelector('.mndw-page-plugin__mount');

    expect(currentContext.signal.aborted).toBe(false);
    expect(currentChild?.contains(marker)).toBe(true);

    pending.resolve({unmount: staleUnmount});
    await vi.waitFor(() => expect(staleUnmount).toHaveBeenCalledOnce());

    expect(staleHandle.dispose).toHaveBeenCalledOnce();
    expect(target.querySelectorAll('.mndw-page-plugin__mount')).toHaveLength(1);
    expect(currentChild?.contains(marker)).toBe(true);
    expect(currentUnmount).not.toHaveBeenCalled();

    await unmountTracked(component);
    expect(currentUnmount).toHaveBeenCalledOnce();
  });

  it('handles pending createInstance rejection through real lifecycle helper', async () => {
    const pending = deferred<PluginInstance>();
    const error = new Error('initialization failed');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    createInstanceMock(pageA).mockReturnValueOnce(pending.promise);

    const {component} = await setup();
    const context = contextFor(pageA);
    const handle = contextHandleFor(context);

    pending.reject(error);
    await vi.waitFor(() => expect(handle.dispose).toHaveBeenCalledOnce());

    expect(handle.dispose).toHaveBeenCalledWith('plugin-unmount');
    expect(context.signal.aborted).toBe(true);
    await unmountTracked(component);
    expect(handle.dispose).toHaveBeenCalledOnce();
    consoleError.mockRestore();
  });

  function dispatchReload(detail: Omit<SandboxReloadDetail, 'register'>): Promise<boolean> | null {
    let registered: Promise<boolean> | null = null;
    const full: SandboxReloadDetail = {...detail, register: (result) => {
      registered = result;
    }};

    window.dispatchEvent(new CustomEvent(SANDBOX_RELOAD_EVENT, {detail: full}));

    return registered;
  }

  it('remounts the active page with the candidate module on sandbox reload', async () => {
    const priorUnmount = vi.fn();

    createInstanceMock(pageA).mockReturnValueOnce({unmount: priorUnmount});

    const {component} = await setup();
    const next = pagePlugin('page-a');
    const prior = pagePlugin('page-a');

    const registered = dispatchReload({pluginName: 'page-a', next, prior});

    expect(await registered).toBe(true);
    expect(priorUnmount).toHaveBeenCalledOnce();
    expect(createInstanceMock(next)).toHaveBeenCalledOnce();
    await unmountTracked(component);
  });

  it('rolls back to prior module when candidate mount fails', async () => {
    const next = pagePlugin('page-a');
    const prior = pagePlugin('page-a');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    createInstanceMock(next).mockImplementationOnce(() => {
      throw new Error('candidate failed');
    });

    const {component, target} = await setup();
    const registered = dispatchReload({pluginName: 'page-a', next, prior});

    expect(await registered).toBe(false);
    expect(createInstanceMock(next)).toHaveBeenCalledOnce();
    expect(createInstanceMock(prior)).toHaveBeenCalledOnce();

    // The hot-reload transaction never shows a host status panel: neither the
    // failed candidate's error panel nor any loading indicator may appear
    // alongside the restored prior page.
    expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
    expect(target.querySelector('.mndw-page-plugin__mount')).not.toBeNull();
    await unmountTracked(component);
    consoleError.mockRestore();
  });

  it('leaves the page that superseded a pending candidate alone when the candidate fails', async () => {
    const next = pagePlugin('page-a');
    const prior = pagePlugin('page-a');
    const candidate = deferred<PluginInstance>();
    const pageBUnmount = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    createInstanceMock(next).mockImplementationOnce(() => candidate.promise);
    createInstanceMock(pageB).mockReturnValueOnce({unmount: pageBUnmount});

    const {component, target} = await setup();
    const registered = dispatchReload({pluginName: 'page-a', next, prior});

    await router.navigate('/page-b');
    flushSync();
    expect(createInstanceMock(pageB)).toHaveBeenCalledOnce();

    candidate.reject(new Error('candidate failed'));

    // The transaction still reports the candidate's own result.
    expect(await registered).toBe(false);
    flushSync();

    expect(pageBUnmount).not.toHaveBeenCalled();
    expect(createInstanceMock(prior)).not.toHaveBeenCalled();
    expect(target.querySelectorAll('.mndw-page-plugin__mount')).toHaveLength(1);
    await unmountTracked(component);
    expect(pageBUnmount).toHaveBeenCalledOnce();
    consoleError.mockRestore();
  });

  it('ignores sandbox reload for a page not currently shown', async () => {
    const {component} = await setup();
    const next = pagePlugin('page-b');
    const prior = pagePlugin('page-b');

    expect(dispatchReload({pluginName: 'page-b', next, prior})).toBeNull();
    expect(createInstanceMock(next)).not.toHaveBeenCalled();
    void component;
  });

  it('preserves page instance storage on final teardown', async () => {
    const {clearInstanceStorage} = await import('../services/storage.service.js');
    const {component} = await setup();

    await unmountTracked(component);

    expect(clearInstanceStorage).not.toHaveBeenCalled();
  });

  describe('mount status panels', () => {
    // Setup variant: navigate with real timers, then fake only the host's status
    // timers before mounting so nothing outside the host clock is faked.
    async function setupWithTimers(): Promise<{component: ReturnType<typeof mount>; target: HTMLElement}> {
      window.history.replaceState(null, '', '/page-a');

      router = services.router.create(pluginRegistry);

      await router.navigate('/page-a');

      vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});

      const target = document.createElement('div');

      document.body.appendChild(target);

      const component = mount(
        PagePluginHost,
        {
          target,
          context: createHostServicesContext(services),
        },
      );

      components.push(component);
      flushSync();

      return {component, target};
    }

    /** Drains pending microtask chains (promise settlements) without touching timers. */
    async function settle(): Promise<void> {
      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }

      flushSync();
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it('shows no loading indicator when createInstance resolves immediately', async () => {
      const {target} = await setupWithTimers();

      await settle();
      expect(createInstanceMock(pageA)).toHaveBeenCalledOnce();
      expect(target.querySelector('.mndw-page-plugin__mount')).not.toBeNull();

      await vi.advanceTimersByTimeAsync(PAGE_PLUGIN_LOADING_DELAY_MS);
      flushSync();

      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
      expect(target.querySelector('.mndw-page-plugin')?.getAttribute('aria-busy')).toBeNull();
    });

    it('shows loading indicator after grace and hides it on resolve', async () => {
      const pending = deferred<PluginInstance>();

      createInstanceMock(pageA).mockReturnValueOnce(pending.promise);

      const {target} = await setupWithTimers();

      expect(target.querySelector('h1')?.textContent).toBe('page-a');
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
      expect(target.querySelector('.mndw-page-plugin')?.getAttribute('aria-busy')).toBe('true');

      await vi.advanceTimersByTimeAsync(PAGE_PLUGIN_LOADING_DELAY_MS);
      flushSync();

      const loading = target.querySelector<MndwSpinner>('mndw-spinner.mndw-page-plugin__notice');

      await loading?.updateComplete;

      expect(loading?.label).toBe(hostT('page-plugin.opening', {title: 'page-a'}));
      expect(target.querySelector('.mndw-page-plugin')?.getAttribute('aria-busy')).toBe('true');

      pending.resolve({unmount: vi.fn()});
      await settle();

      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
      expect(target.querySelector('.mndw-page-plugin')?.getAttribute('aria-busy')).toBeNull();
      expect(target.querySelector('.mndw-page-plugin__mount')).not.toBeNull();
    });

    it('shows error panel on rejection and retries with a fresh mount', async () => {
      const failing = deferred<PluginInstance>();
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      createInstanceMock(pageA).mockImplementationOnce((container) => {
        // A plugin may leave partial DOM behind before failing.
        const marker = document.createElement('div');

        marker.className = 'plugin-error-marker';

        container.appendChild(marker);

        return failing.promise;
      });

      const {target} = await setupWithTimers();
      const firstContext = contextFor(pageA);

      failing.reject(new Error('initialization failed'));
      await settle();

      const panel = target.querySelector('.mndw-page-plugin__notice');

      expect(target.querySelector('h1')?.textContent).toBe('page-a');
      expect(panel?.getAttribute('role')).toBe('alert');
      expect(panel?.textContent).toContain(hostT('page-plugin.open-error', {title: 'page-a'}));
      expect(panel?.textContent).toContain(hostT('common.retry'));
      expect(panel?.querySelector('mndw-button')?.getAttribute('variant')).toBe('secondary');
      expect(target.querySelector('.mndw-page-plugin')?.getAttribute('aria-busy')).toBeNull();
      expect(firstContext.signal.aborted).toBe(true);

      // The plugin's own error DOM must not stay visible alongside the panel.
      expect(target.querySelector('.plugin-error-marker')).toBeNull();

      // Second attempt succeeds synchronously.
      createInstanceMock(pageA).mockReturnValueOnce({unmount: vi.fn()});
      panel?.querySelector('mndw-button')?.click();
      flushSync();

      expect(createInstanceMock(pageA)).toHaveBeenCalledTimes(2);

      await settle();
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
      expect(target.querySelector('.mndw-page-plugin__mount')).not.toBeNull();
      expect(contextFor(pageA, -1).signal.aborted).toBe(false);
      consoleError.mockRestore();
    });

    it('shows slow panel after 10 s and hides it on late resolve without disposing', async () => {
      const pending = deferred<PluginInstance>();

      createInstanceMock(pageA).mockReturnValueOnce(pending.promise);

      const {target} = await setupWithTimers();
      const context = contextFor(pageA);
      const handle = contextHandleFor(context);

      await vi.advanceTimersByTimeAsync(PAGE_PLUGIN_SLOW_TIMEOUT_MS);
      flushSync();

      const panel = target.querySelector('.mndw-page-plugin__notice');

      expect(panel?.getAttribute('role')).toBe('status');
      expect(panel?.textContent).toContain(hostT('page-plugin.slow'));
      expect(panel?.textContent).toContain(hostT('common.retry'));
      expect(target.querySelector('.mndw-page-plugin')?.getAttribute('aria-busy')).toBe('true');

      // Late resolve: page shows normally and the slow panel disappears. The
      // mount must NOT have been disposed on timeout.
      pending.resolve({unmount: vi.fn()});
      await settle();

      expect(handle.dispose).not.toHaveBeenCalled();
      expect(context.signal.aborted).toBe(false);
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
      expect(target.querySelector('.mndw-page-plugin__mount')).not.toBeNull();
    });

    it('retry from the slow panel disposes the pending mount and remounts', async () => {
      const pending = deferred<PluginInstance>();

      createInstanceMock(pageA).mockReturnValueOnce(pending.promise);

      const {target} = await setupWithTimers();
      const staleContext = contextFor(pageA);
      const staleHandle = contextHandleFor(staleContext);

      await vi.advanceTimersByTimeAsync(PAGE_PLUGIN_SLOW_TIMEOUT_MS);
      flushSync();

      createInstanceMock(pageA).mockReturnValueOnce({unmount: vi.fn()});
      target.querySelector<HTMLElement>('.mndw-page-plugin__panel mndw-button')?.click();
      flushSync();

      expect(createInstanceMock(pageA)).toHaveBeenCalledTimes(2);
      expect(staleHandle.dispose).toHaveBeenCalledOnce();
      expect(staleContext.signal.aborted).toBe(true);

      await settle();
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
      expect(target.querySelectorAll('.mndw-page-plugin__mount')).toHaveLength(1);

      // The disposed pending mount resolving late must not change anything.
      pending.resolve({unmount: vi.fn()});
      await settle();

      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
      expect(target.querySelectorAll('.mndw-page-plugin__mount')).toHaveLength(1);
    });

    it('clears pending status on navigation and never shows a stale indicator', async () => {
      const pending = deferred<PluginInstance>();

      createInstanceMock(pageA).mockReturnValueOnce(pending.promise);
      createInstanceMock(pageB).mockImplementationOnce(() => ({unmount: vi.fn()}));

      const {target} = await setupWithTimers();

      await vi.advanceTimersByTimeAsync(PAGE_PLUGIN_LOADING_DELAY_MS);
      flushSync();
      expect(target.querySelector('.mndw-page-plugin__notice')).not.toBeNull();

      await router.navigate('/page-b');
      flushSync();

      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();

      // Stale timers were cleared: advancing must not resurrect the indicator.
      await vi.advanceTimersByTimeAsync(PAGE_PLUGIN_SLOW_TIMEOUT_MS);
      flushSync();
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();

      pending.resolve({unmount: vi.fn()});
      await settle();
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
    });

    it('clears the error panel when navigating away', async () => {
      const failing = deferred<PluginInstance>();
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      createInstanceMock(pageA).mockReturnValueOnce(failing.promise);
      createInstanceMock(pageB).mockImplementationOnce(() => ({unmount: vi.fn()}));

      const {target} = await setupWithTimers();

      failing.reject(new Error('initialization failed'));
      await settle();
      expect(target.querySelector('.mndw-page-plugin__notice')).not.toBeNull();

      await router.navigate('/page-b');
      flushSync();

      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
      consoleError.mockRestore();
    });

    it('keeps one current mount through a quick A→B→A navigation with pending A', async () => {
      const pendingA = deferred<PluginInstance>();

      createInstanceMock(pageA)
        .mockReturnValueOnce(pendingA.promise)
        .mockImplementationOnce(() => ({unmount: vi.fn()}));
      createInstanceMock(pageB).mockImplementationOnce(() => ({unmount: vi.fn()}));

      const {target} = await setupWithTimers();

      await router.navigate('/page-b');
      flushSync();
      await router.navigate('/page-a');
      flushSync();
      await settle();

      expect(createInstanceMock(pageA)).toHaveBeenCalledTimes(2);
      expect(target.querySelectorAll('.mndw-page-plugin__mount')).toHaveLength(1);
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();

      pendingA.resolve({unmount: vi.fn()});
      await settle();

      expect(target.querySelectorAll('.mndw-page-plugin__mount')).toHaveLength(1);
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
    });

    it('shows the error panel when createInstance throws synchronously', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

      createInstanceMock(pageA).mockImplementationOnce(() => {
        throw new Error('sync failure');
      });

      const {target} = await setupWithTimers();

      await settle();

      const panel = target.querySelector('.mndw-page-plugin__notice');

      expect(panel?.getAttribute('role')).toBe('alert');
      expect(panel?.textContent).toContain(hostT('page-plugin.open-error', {title: 'page-a'}));
      expect(panel?.querySelector('mndw-button')).not.toBeNull();
      expect(target.querySelector('.mndw-page-plugin')?.getAttribute('aria-busy')).toBeNull();
      consoleError.mockRestore();
    });

    it('clears pending timers on destroy and shows no late state', async () => {
      const pending = deferred<PluginInstance>();

      createInstanceMock(pageA).mockReturnValueOnce(pending.promise);

      const {component, target} = await setupWithTimers();

      expect(vi.getTimerCount()).toBe(2);

      await unmountTracked(component);

      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(PAGE_PLUGIN_SLOW_TIMEOUT_MS);
      flushSync();
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();

      pending.resolve({unmount: vi.fn()});
      await settle();
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
    });

    it('shows error + Retry when a hot reload fails while already in the error state', async () => {
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const next = pagePlugin('page-a');
      const prior = pagePlugin('page-a');

      createInstanceMock(pageA).mockImplementationOnce(() => {
        throw new Error('initial failure');
      });
      createInstanceMock(next).mockImplementationOnce(() => {
        throw new Error('candidate failed');
      });
      createInstanceMock(prior).mockImplementationOnce(() => {
        throw new Error('prior still failed');
      });

      const {target} = await setupWithTimers();

      await settle();
      expect(target.querySelector('.mndw-page-plugin__notice')?.getAttribute('role')).toBe('alert');

      const registered = dispatchReload({pluginName: 'page-a', next, prior});

      expect(registered).not.toBeNull();
      expect(await registered).toBe(false);
      await settle();

      const panel = target.querySelector('.mndw-page-plugin__notice');

      expect(panel?.getAttribute('role')).toBe('alert');
      expect(panel?.textContent).toContain(hostT('page-plugin.open-error', {title: 'page-a'}));
      expect(panel?.querySelector('mndw-button')).not.toBeNull();
      consoleError.mockRestore();
    });

    it('shows the slow panel while a hot-reload candidate hangs', async () => {
      const next = pagePlugin('page-a');
      const prior = pagePlugin('page-a');
      const hung = deferred<PluginInstance>();

      createInstanceMock(next).mockReturnValueOnce(hung.promise);

      const {target} = await setupWithTimers();

      await settle();

      const registered = dispatchReload({pluginName: 'page-a', next, prior});

      expect(registered).not.toBeNull();
      expect(createInstanceMock(next)).toHaveBeenCalledOnce();
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();

      await vi.advanceTimersByTimeAsync(PAGE_PLUGIN_LOADING_DELAY_MS);
      flushSync();

      const loading = target.querySelector<MndwSpinner>('mndw-spinner.mndw-page-plugin__notice');

      await loading?.updateComplete;
      expect(loading?.label).toContain(hostT('page-plugin.opening', {title: 'page-a'}));
      expect(target.querySelector('.mndw-page-plugin')?.getAttribute('aria-busy')).toBe('true');

      await vi.advanceTimersByTimeAsync(PAGE_PLUGIN_SLOW_TIMEOUT_MS);
      flushSync();

      const panel = target.querySelector('.mndw-page-plugin__notice');

      expect(panel?.getAttribute('role')).toBe('status');
      expect(panel?.textContent).toContain(hostT('page-plugin.slow'));
      expect(panel?.querySelector('mndw-button')).not.toBeNull();
      expect(target.querySelector('.mndw-page-plugin')?.getAttribute('aria-busy')).toBe('true');
      expect(createInstanceMock(prior)).not.toHaveBeenCalled();

      hung.resolve({unmount: vi.fn()});
      await settle();

      expect(await registered).toBe(true);
      expect(target.querySelector('.mndw-page-plugin__notice')).toBeNull();
    });

    it('names the page with the sidebar manifest label, not the catalog title', async () => {
      const pending = deferred<PluginInstance>();
      const labeled = pagePlugin('page-a');
      const previousLocale = appState.locale;

      labeled.entry.label = 'Sidebar Label';
      labeled.catalog = {
        readCurrentState: () => ({
          primaryCatalog: {title: 'Catalog Title'},
          defaultCatalog: {title: 'Catalog Title'},
        }),
      } as unknown as NonNullable<LoadedPage['catalog']>;

      vi.mocked(pluginRegistry).get.mockImplementation((name: string) =>
        name === 'page-a' ? labeled : name === 'page-b' ? pageB : undefined
      );
      createInstanceMock(labeled).mockReturnValueOnce(pending.promise);

      const {target} = await setupWithTimers();

      try {
        await vi.advanceTimersByTimeAsync(PAGE_PLUGIN_LOADING_DELAY_MS);
        flushSync();

        const notice = target.querySelector<MndwSpinner>('mndw-spinner.mndw-page-plugin__notice');

        await notice?.updateComplete;

        expect(notice?.shadowRoot?.querySelector('[part="label"]')?.textContent)
          .toBe(hostT('page-plugin.opening', {title: 'Sidebar Label'}));
        expect(notice?.shadowRoot?.textContent).not.toContain('Catalog Title');

        appState.locale = 'ru';

        flushSync();
        await notice?.updateComplete;

        expect(notice?.shadowRoot?.querySelector('[part="label"]')?.textContent).toBe(
          hostT('page-plugin.opening', {title: 'Sidebar Label'}),
        );
      } finally {
        appState.locale = previousLocale;
      }

      pending.resolve({unmount: vi.fn()});
      await settle();
    });
  });

  describe('page of a plugin that was updated after this tab loaded it', () => {
    // What `syncPlugins` leaves behind: the list holds the new build, the registry keeps the loaded one.
    function installNewBuild(version: string): void {
      const listed = [pageA, pageB].map(({entry}) => entry.name === 'page-a' ? {...entry, version} : entry);

      applyPluginListSnapshot(listed);

      for (const {entry} of [pageA, pageB]) {
        setPluginLoadState(entry.name, 'loaded');
      }
    }

    afterEach(() => {
      applyPluginListSnapshot([]);

      appState.locale = 'en';
    });

    it('shows the reload message with the plugin name instead of the page, and starts nothing of the page', async () => {
      installNewBuild('2.0.0');

      const reload = vi.fn();
      const {target} = await setup();

      vi.stubGlobal('location', {...window.location, reload});

      const notice = target.querySelector('[role="alert"]');

      expect(notice?.textContent).toContain('“page-a” was updated. Reload the page to use the new version.');
      expect(createInstanceMock(pageA)).not.toHaveBeenCalled();
      expect(createPluginContext).not.toHaveBeenCalled();
      expect(target.querySelector('h1')?.textContent).toBe('page-a');
      expect(document.activeElement).toBe(document.body);

      notice?.querySelector<HTMLElement>('mndw-button')?.click();

      expect(reload).toHaveBeenCalledTimes(1);
      vi.unstubAllGlobals();
    });

    it('names the plugin in the language of the page', async () => {
      appState.locale = 'ru';

      installNewBuild('2.0.0');

      const {target} = await setup();

      expect(target.querySelector('[role="alert"]')?.textContent).toContain('Плагин «page-a» обновлён.');
    });

    it('leaves a page that is already open as it is when the update arrives', async () => {
      const pageUnmount = vi.fn();

      createInstanceMock(pageA).mockReturnValueOnce({unmount: pageUnmount});

      const {target} = await setup();

      installNewBuild('2.0.0');
      flushSync();
      await tick();

      expect(target.querySelector('[role="alert"]')).toBeNull();
      expect(createInstanceMock(pageA)).toHaveBeenCalledTimes(1);
      expect(pageUnmount).not.toHaveBeenCalled();
    });

    it('shows the message when the page is opened again after the update', async () => {
      const {target} = await setup();

      installNewBuild('2.0.0');
      await router.navigate('/page-b');
      flushSync();
      await router.navigate('/page-a');
      flushSync();

      expect(target.querySelector('[role="alert"]')?.textContent).toContain('“page-a” was updated.');
      expect(createInstanceMock(pageA)).toHaveBeenCalledTimes(1);
    });

    it('shows the page when the installed build is the one this tab loaded', async () => {
      installNewBuild('2.0.0');

      const {target} = await setup();

      expect(createInstanceMock(pageA)).not.toHaveBeenCalled();

      installNewBuild(pageA.entry.version);
      flushSync();
      await tick();

      expect(target.querySelector('[role="alert"]')).toBeNull();
      expect(createInstanceMock(pageA)).toHaveBeenCalledTimes(1);
    });
  });

  describe('page replaced at the same route', () => {
    it('mounts the replacement plugin page after the registry swaps it at the current URL', async () => {
      const realRegistry = createPluginRegistry({
        catalog: {
          registerPluginCatalogCell: vi.fn(),
          unregisterPluginCatalogCell: vi.fn(),
          clearPluginCatalogCells: vi.fn(),
        },
      });
      const swapServices = {...createHostServices(), registry: realRegistry};
      const oldPage = pagePlugin('page-a', '/later');
      const newPage = pagePlugin('page-b', '/later');

      realRegistry.register(oldPage);

      router = swapServices.router.create(realRegistry);

      await router.navigate('/later');

      const target = document.createElement('div');

      document.body.appendChild(target);
      components.push(mount(PagePluginHost, {target, context: createHostServicesContext(swapServices)}));
      flushSync();
      expect(createInstanceMock(oldPage)).toHaveBeenCalledOnce();

      const navigate = vi.spyOn(router, 'navigate');
      const newPageUnmount = vi.fn();

      createInstanceMock(newPage).mockReturnValueOnce({unmount: newPageUnmount});

      // syncPlugins removes A, then awaits B's module load; effects flush in between.
      realRegistry.remove('page-a');
      await Promise.resolve();
      flushSync();
      realRegistry.register(newPage);
      await Promise.resolve();
      flushSync();
      swapServices.router.refresh(realRegistry);

      expect(navigate.mock.results).toHaveLength(1);

      await navigate.mock.results[0]?.value;

      for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
      }

      flushSync();

      expect(createInstanceMock(newPage)).toHaveBeenCalledOnce();
      expect(createInstanceMock(newPage)).toHaveBeenCalledWith(
        target.querySelector('.mndw-page-plugin__mount'),
        expect.objectContaining({instanceId: 'page-b:page'}),
      );

      // A later refresh with an unchanged table (the Plugin Manager issues two per refresh) keeps the open page.
      swapServices.router.refresh(realRegistry);
      await Promise.resolve();
      flushSync();

      expect(createInstanceMock(newPage)).toHaveBeenCalledOnce();
      expect(newPageUnmount).not.toHaveBeenCalled();
    });
  });
});
