// @vitest-environment happy-dom
import {flushSync, mount, unmount} from 'svelte';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {defineMndwUi} from '@mndw/ui';
import {initAuthenticated} from './services/init-auth.js';
import {loadPlugins} from './runtime/plugin-loader.js';
import type {PluginListEntry} from './runtime/plugin-types.js';
import {appState, beginAuthRun, getAuthRunGeneration, resetToLogin} from './state/app.svelte.js';
import {type HostEnv, createHostServices} from './host-services.js';
import App from './App.svelte';
import {FakeWebSocket} from './testing/fake-web-socket.js';

const grid = vi.hoisted(() => ({
  on: vi.fn(),
  off: vi.fn(),
  save: vi.fn(() => []),
  destroy: vi.fn(),
  getColumn: vi.fn(() => 12),
  getGridItems: vi.fn(() => []),
}));

vi.mock('gridstack', () => ({
  GridStack: {GDRev: '12.6.0', init: () => grid},
}));

vi.mock('./services/init-auth.js', () => ({initAuthenticated: vi.fn()}));

let target: HTMLDivElement;
let component: ReturnType<typeof mount>;
let services: ReturnType<typeof createHostServices>;

async function render(withRouter = false, env: HostEnv = {}): Promise<void> {
  vi.stubGlobal('WebSocket', FakeWebSocket as unknown as typeof WebSocket);

  target = document.createElement('div');

  document.body.appendChild(target);

  services = createHostServices(env);

  // Initialization is mocked here, so the menu the sidebar waits for is read the way initialization would.
  vi.spyOn(services.mgmtClient, 'getMenu').mockResolvedValue(null);
  await services.menu.load();
  await services.locale.setLocale(appState.locale);
  defineMndwUi({overlay: services.overlay, initialLocale: services.locale.getLocale()});

  if (withRouter) {
    services.registry.clear();
    services.router.create(services.registry);
  }

  component = mount(App, {target, props: {services}});

  flushSync();
}

/** The retry button host element; class selectors lose the custom-element tag typing. */
type RetryButton = HTMLElement & {disabled: boolean};

function retryButton(root: ParentNode): RetryButton | null {
  return root.querySelector<RetryButton>('.mndw-plugin-load-alert mndw-button');
}

beforeEach(() => {
  appState.authenticated = true;
  appState.ready = false;
  appState.locale = 'en';
  appState.pluginLoadError = 'list';
  appState.authInitInFlight = false;
  appState.pluginLoadRevision = 0;
  appState.pluginLoadFailureSeq = 0;

  vi.mocked(initAuthenticated).mockReset();
});

afterEach(async () => {
  await unmount(component);
  services.overlay.closeAll();

  document.body.innerHTML = '';

  services.registry.clear();
  globalThis.history.replaceState({}, '', '/');
  vi.unstubAllGlobals();
});

describe('plugin list failure alert', () => {
  it.each([
    ['en', 'Couldn\'t load plugins.', 'Retry'],
    ['ru', 'Не удалось загрузить плагины.', 'Повторить'],
  ])('renders localized alert in %s', async (locale, message, retry) => {
    appState.locale = locale;
    appState.ready = true;

    await render(true);

    await vi.waitFor(() => {
      expect(target.querySelector('[role="alert"]')?.textContent).toContain(message);
    });
    expect(retryButton(target)?.textContent?.trim())
      .toBe(retry);
  });

  it('retries authenticated initialization, marks button busy, then hides alert on success', async () => {
    let finishList: (entries: PluginListEntry[]) => void = () => {};

    vi.mocked(initAuthenticated).mockImplementation(async (retryServices) => {
      appState.authInitInFlight = true;

      await loadPlugins({
        fetchList: () =>
          new Promise((resolve) => {
            finishList = resolve;
          }),
        registry: retryServices.registry,
        catalogService: retryServices.catalog,
        pluginStylesheets: retryServices.pluginStylesheets,
        toast: retryServices.toast,
        getLocale: () => retryServices.locale.getLocale(),
        importModule: () => Promise.resolve({createInstance: () => ({unmount() {}})}),
        acquireStylesheet: () => ({loaded: Promise.resolve(), release: () => {}}),
        checkVersions: () => [],
      });

      appState.authInitInFlight = false;

      return getAuthRunGeneration();
    });

    appState.ready = true;

    await render(true);

    await vi.waitFor(() => {
      expect(retryButton(target)).not.toBeNull();
    });

    const button = retryButton(target);

    button?.click();
    flushSync();

    expect(initAuthenticated).toHaveBeenCalledWith(services, {preservePluginLoadError: true});
    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('aria-busy')).toBe('true');

    finishList([{
      name: 'retried',
      type: 'widget',
      version: '1.0.0',
      label: 'Retried',
      entry: 'index.js',
      source: 'upload',
      approval: 'approved',
      enabled: true,
      size: {w: 4, h: 3},
      backend: {routes: {}},
    } as PluginListEntry]);
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).toBeNull());
    expect(services.registry.get('retried')).toBeDefined();
  });

  it('remounts dashboard and sidebar after retry registers widgets and pages', async () => {
    appState.ready = true;

    await render(true);

    const createPageInstance = vi.fn((container: HTMLElement) => {
      container.textContent = 'Retry page mounted';

      return {unmount() {}};
    });

    await vi.waitFor(() => {
      expect(target.querySelector('.mndw-dashboard-page')).not.toBeNull();
    });

    vi.mocked(initAuthenticated).mockImplementation((retryServices) => {
      retryServices.registry.register({
        entry: {
          name: 'retry-widget',
          type: 'widget',
          version: '1.0.0',
          label: 'Retry widget',
          entry: 'index.js',
          source: 'upload',
          approval: 'approved',
          enabled: true,
          size: {w: 4, h: 3},
          backend: {routes: {}},
        },
        module: {createInstance: () => ({unmount() {}})},
      });
      retryServices.registry.register({
        entry: {
          name: 'retry-page',
          type: 'page',
          version: '1.0.0',
          label: 'Retry page',
          entry: 'index.js',
          source: 'builtin',
          approval: 'approved',
          enabled: true,
          route: '/retry-page',
          backend: {routes: {}},
        },
        module: {createInstance: createPageInstance},
      });
      retryServices.router.create(retryServices.registry);

      appState.pluginLoadError = null;

      return Promise.resolve(getAuthRunGeneration());
    });

    retryButton(target)?.click();

    await vi.waitFor(
      () => {
        expect(target.querySelector('mndw-empty-state mndw-button')?.textContent)
          .toContain('Add widget');
        expect(target.querySelector('a[href="/retry-page"]')?.textContent)
          .toContain('Retry page');
        expect(services.router.current?.pluginPages.baseRouteOf('retry-page')).toBe('/retry-page');
      },
      {timeout: 5000},
    );

    target.querySelector<HTMLAnchorElement>('a[href="/retry-page"]')?.click();

    await vi.waitFor(() => {
      expect(createPageInstance).toHaveBeenCalledOnce();
      expect(target.textContent).toContain('Retry page mounted');
    });

    await services.router.current?.navigate('/', {replace: true});

    target.querySelector<HTMLElement>('mndw-empty-state mndw-button')?.click();

    await vi.waitFor(() => {
      expect(target.querySelector('.mndw-floating-panel')?.textContent)
        .toContain('Retry widget');
    });
  });

  it('mounts a deep-linked page plugin exactly once after a successful retry', async () => {
    const actual = await vi.importActual<typeof import('./services/init-auth.js')>('./services/init-auth.js');
    const createPageInstance = vi.fn(() => ({unmount() {}}));

    vi.mocked(initAuthenticated).mockImplementation((retryServices, deps) =>
      actual.initAuthenticated(
        retryServices,
        {
          ...deps,
          loadPlugins: async (loaderDeps) => {
            await loadPlugins({
              ...loaderDeps,
              fetchList: () =>
                Promise.resolve([{
                  name: 'retry-page',
                  type: 'page',
                  version: '1.0.0',
                  label: 'Retry page',
                  entry: 'index.js',
                  source: 'builtin',
                  approval: 'approved',
                  enabled: true,
                  route: '/my-page',
                  backend: {routes: {}},
                } as PluginListEntry]),
              importModule: () => Promise.resolve({createInstance: createPageInstance}),
              acquireStylesheet: () => ({loaded: Promise.resolve(), release: () => {}}),
              checkVersions: () => [],
            });
          },
        },
      )
    );

    // Deep link to a page plugin while the list is down: the router falls back to the dashboard.
    globalThis.history.replaceState({}, '', '/my-page');

    appState.ready = true;

    await render(
      true,
      {
        fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{}', {status: 404})),
      },
    );

    await vi.waitFor(() => expect(target.querySelector('.mndw-dashboard-page')).not.toBeNull());

    retryButton(target)?.click();

    await vi.waitFor(
      () => expect(target.querySelector('.mndw-page-plugin')).not.toBeNull(),
      {
        timeout: 5000,
      },
    );
    expect(createPageInstance).toHaveBeenCalledTimes(1);
  });

  it('re-announces the alert when a retry fails again', async () => {
    vi.mocked(initAuthenticated).mockImplementation(async () => {
      appState.authInitInFlight = true;
      await new Promise((resolve) => setTimeout(resolve, 0));
      appState.pluginLoadError = 'list';
      appState.authInitInFlight = false;

      return getAuthRunGeneration();
    });

    appState.ready = true;

    await render(true);

    await vi.waitFor(() => {
      expect(target.querySelector('[role="alert"]')).not.toBeNull();
    });

    const firstAlert = target.querySelector('[role="alert"]');

    retryButton(target)?.click();

    await vi.waitFor(() => {
      const nextAlert = target.querySelector('[role="alert"]');

      expect(nextAlert).not.toBeNull();
      expect(nextAlert).not.toBe(firstAlert);
    });
  });

  it('moves focus to the new retry button after a repeated failure remounts the alert', async () => {
    vi.mocked(initAuthenticated).mockImplementation(async () => {
      appState.authInitInFlight = true;
      await new Promise((resolve) => setTimeout(resolve, 0));
      appState.pluginLoadError = 'list';
      appState.authInitInFlight = false;

      return getAuthRunGeneration();
    });

    appState.ready = true;

    await render(true);

    await vi.waitFor(() => {
      expect(retryButton(target)).not.toBeNull();
    });

    const retryButtonEl = target.querySelector<HTMLElement>('.mndw-plugin-load-alert mndw-button');
    const innerButton = retryButtonEl?.shadowRoot?.querySelector<HTMLButtonElement>('button');

    expect(innerButton).not.toBeNull();
    innerButton?.focus();
    expect([innerButton, retryButtonEl]).toContain(document.activeElement);

    retryButtonEl?.click();

    await vi.waitFor(() => {
      const nextButton = target.querySelector<HTMLElement>('.mndw-plugin-load-alert mndw-button');
      const nextInner = nextButton?.shadowRoot?.querySelector<HTMLButtonElement>('button');

      expect(nextInner).not.toBeNull();
      expect(nextInner).not.toBe(innerButton);
      expect([nextInner, nextButton]).toContain(document.activeElement);
    });
  });

  it('does not remount the shell when a retry is superseded by logout and re-login', async () => {
    const actual = await vi.importActual<typeof import('./services/init-auth.js')>('./services/init-auth.js');

    let callIndex = 0;
    let signalStaleLoadStarted: () => void = () => {};
    const staleLoadStarted = new Promise<void>((resolve) => {
      signalStaleLoadStarted = resolve;
    });
    let finishStaleLoad: () => void = () => {};
    const staleLoad = new Promise<void>((resolve) => {
      finishStaleLoad = resolve;
    });

    vi.mocked(initAuthenticated).mockImplementation(async (retryServices, deps) => {
      const isRetry = callIndex === 0;

      callIndex += 1;

      return actual.initAuthenticated(
        retryServices,
        {
          ...deps,
          loadPlugins: isRetry
            ? () => {
              signalStaleLoadStarted();

              return staleLoad;
            }
            : async (loaderDeps) => {
              await loadPlugins({
                ...loaderDeps,
                fetchList: () => Promise.resolve([]),
                importModule: () => Promise.resolve({createInstance: () => ({unmount() {}})}),
                acquireStylesheet: () => ({loaded: Promise.resolve(), release: () => {}}),
                checkVersions: () => [],
              });
            },
        },
      );
    });

    appState.ready = true;

    await render(
      true,
      {
        fetch: vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('{}', {status: 404})),
      },
    );

    await vi.waitFor(() => {
      expect(retryButton(target)).not.toBeNull();
    });

    retryButton(target)?.click();
    await staleLoadStarted;

    // Log out and log back in while the retry is still parked on the plugin list.
    resetToLogin(services.toast);

    appState.authenticated = true;

    await initAuthenticated(services, {});
    await vi.waitFor(() => expect(appState.ready).toBe(true), {timeout: 5000});

    const shellBefore = target.querySelector('.mndw-app-shell');
    const revisionBefore = appState.pluginLoadRevision;

    // The stale retry settles after the new init finished; it must not remount the shell.
    finishStaleLoad();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(appState.pluginLoadRevision).toBe(revisionBefore);
    expect(target.querySelector('.mndw-app-shell')).toBe(shellBefore);
  });

  it('does not reset login when a superseded plugin retry rejects', async () => {
    let rejectRetry: (error: Error) => void = () => {};
    const staleRetry = new Promise<number | undefined>((_, reject) => {
      rejectRetry = reject;
    });

    vi.mocked(initAuthenticated).mockImplementation(() => {
      beginAuthRun(services.toast, true);

      return staleRetry;
    });

    appState.ready = true;

    await render();
    await vi.waitFor(() => expect(retryButton(target)).not.toBeNull());

    retryButton(target)?.click();
    resetToLogin(services.toast);

    appState.authenticated = true;

    beginAuthRun(services.toast);

    appState.ready = true;

    rejectRetry(new Error('stale failure'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(appState.authenticated).toBe(true);
    expect(appState.loginError).toBeNull();
    expect(target.querySelector('.mndw-plugin-load-alert')).toBeNull();
  });

  it('resets login when the current plugin retry rejects', async () => {
    vi.mocked(initAuthenticated).mockImplementation(() => {
      beginAuthRun(services.toast, true);

      return Promise.reject(new Error('current failure'));
    });

    appState.ready = true;

    await render();
    await vi.waitFor(() => expect(retryButton(target)).not.toBeNull());

    retryButton(target)?.click();
    await vi.waitFor(() => expect(appState.authenticated).toBe(false));

    expect(appState.ready).toBe(false);
  });

  it('clears the previous list error when logout returns to login', async () => {
    appState.ready = true;

    await render(true);

    await vi.waitFor(() => {
      expect(target.querySelector('[role="alert"]')).not.toBeNull();
    });

    resetToLogin(services.toast);

    appState.authenticated = true;

    flushSync();

    expect(target.querySelector('[role="alert"]')).toBeNull();
  });

  it('disables retry while authenticated initialization is in flight', async () => {
    appState.authInitInFlight = true;
    appState.ready = true;

    await render(true);

    await vi.waitFor(() => {
      expect(retryButton(target)).not.toBeNull();
    });

    const button = retryButton(target);

    expect(button?.disabled).toBe(true);
    expect(button?.getAttribute('aria-busy')).toBe('true');
  });
});

describe('app shell content area', () => {
  it('leaves the page and the load alert out of reach while the phone menu is open', async () => {
    appState.ready = true;

    await render(true);

    await vi.waitFor(() => {
      expect(target.querySelector('.mndw-plugin-load-alert')).not.toBeNull();
    });

    const reachable = (): boolean[] => {
      return ['main.mndw-app-shell__content', '.mndw-plugin-load-alert']
        .map((selector) => !target.querySelector<HTMLElement>(selector)?.inert);
    };

    expect(reachable()).toEqual([true, true]);

    appState.mobileSidebarOpen = true;

    flushSync();
    expect(reachable()).toEqual([false, false]);

    appState.mobileSidebarOpen = false;

    flushSync();
    expect(reachable()).toEqual([true, true]);
  });

  it('draws the shared bar on the content area and renders the dashboard page as its direct child', async () => {
    appState.ready = true;

    await render(true);

    await vi.waitFor(() => {
      expect(target.querySelector('.mndw-dashboard-page')).not.toBeNull();
    });

    const content = target.querySelector<HTMLElement>('main.mndw-app-shell__content');

    expect(content?.shadowRoot).not.toBeNull();
    // Overscroll stays `auto` here: the attachment leaves the page's CSS in charge.
    expect(content?.style.overscrollBehavior).toBe('');
    // global.css drops the content area's padding with `:has(> .mndw-dashboard-page)`, so the page must stay a
    // direct child for the dashboard scrollers to reach the content area's edges.
    expect(target.querySelector('.mndw-dashboard-page')?.parentElement).toBe(content);
  });
});
