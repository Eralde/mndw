// @vitest-environment happy-dom
import {defineMndwUi} from '@mndw/ui';
import type {BackendClient, MndwPlugin, PageAction, PluginContext} from '@mndw/sdk';
import type {BackendRouteDescriptor, PluginManifestI18n} from '@mndw/sdk-internal';
import type {HostInfo} from './device-info-context.js';
import {type PluginCatalog, parseCatalog} from '@mndw/sdk-internal/catalog';
import {type TestI18n, createTestI18n, createTestInterfaceReplies} from '@mndw/sdk/testing';
import {NEVER, of} from 'rxjs';
import {flushSync, mount, unmount} from 'svelte';
import {nextTick} from 'vue';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createTestPluginContext} from './test-plugin-context.js';
import {decidePackedSmoke} from './packed-smoke-gate.js';
import {mountWidgetTile} from '../dashboard/widget-mount.js';
import {appState} from '../state/app.svelte.js';
import {FALLBACK_DEVICE_INFO} from '../constants.js';
import {createHostServices} from '../host-services.js';
import PagePluginHost from '../pages/PagePluginHost.svelte';
import {createTestPluginRegistry} from '../testing/plugin-registry.js';
import type {PageListEntry, PluginListEntry, WidgetListEntry} from './plugin-types.js';
import {createHostServicesContext} from '../host-services-context.js';

const pageContexts = vi.hoisted(() => new Map<string, PluginContext>());
const pageActions = vi.hoisted(() => new Map<string, readonly PageAction[]>());
const pluginRegistry = createTestPluginRegistry();

vi.mock('./plugin-context.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./plugin-context.js')>();

  return {
    ...actual,
    createPluginContext: vi.fn((options: {
      entry: {name: string; type: 'widget' | 'page'};
      instanceId: string;
      hostInfo: HostInfo;
      deviceInfo: PluginContext['device']['info'];
      setTileTitle: ((title: string) => void) | undefined;
      pageRoute: PluginContext['pageRoute'];
    }) => {
      const {entry, instanceId, hostInfo, deviceInfo, setTileTitle, pageRoute} = options;
      const template = pageContexts.get(entry.name);

      if (template === undefined) {
        throw new Error(`No smoke context for ${entry.name}`);
      }

      const variant = entry.type === 'page'
        ? {
          kind: 'page' as const,
          pageRoute,
          page: {
            frame: true,
            setTitle: (): void => {},
            setActions: (actions: readonly PageAction[]): void => {
              pageActions.set(entry.name, actions);
            },
            useHeaderSlot: (): HTMLElement => document.createElement('div'),
          },
        }
        : {kind: 'widget' as const, setTileTitle};

      const context = Object.freeze({
        ...template,
        hostInfo,
        device: {...template.device, info: deviceInfo},
        instanceId,
        ...variant,
      }) as PluginContext;

      return {context, dispose: (): void => {}};
    }),
  };
});

const PACKED_GLOB = '../../../../plugins/builtin/dist';
const EXPECTED_PLUGINS = [
  'clients-widget',
  'clock-widget',
  'device-info-widget',
  'dns-lookup-widget',
  'event-logger-widget',
  'internet-widget',
  'ports-widget',
  'system-log-page',
  'temperature-widget',
  'terminal-page',
] as const;
const VUE_PLUGINS = new Set(['clients-widget', 'device-info-widget', 'temperature-widget']);

interface VisibleLocaleTarget {
  readonly selector: string;
  readonly key: string;
  readonly attribute?: 'aria-label';
  readonly shadowPart?: string;
  /** The label of this page action, as the plugin passes it to `page.setActions`; the plugin draws no DOM for it. */
  readonly pageActionId?: string;
}

const VISIBLE_LOCALE_TARGETS: Record<(typeof EXPECTED_PLUGINS)[number], VisibleLocaleTarget> = {
  'clients-widget': {selector: '.clients-widget__toggle', key: 'show-offline'},
  'clock-widget': {selector: '[data-mndw-clock]', key: 'title', attribute: 'aria-label'},
  'device-info-widget': {selector: '.load-bar-chart__label', key: 'cpu'},
  'dns-lookup-widget': {selector: '.dns-lookup-widget__label', key: 'hostname-label'},
  'event-logger-widget': {selector: '[role="region"]', key: 'entries', attribute: 'aria-label'},
  'internet-widget': {selector: '.internet-widget__empty', key: 'empty', shadowPart: 'title'},
  'ports-widget': {selector: '[data-ports-widget]', key: 'title', attribute: 'aria-label'},
  'system-log-page': {selector: '[data-system-log-page]', key: 'action.download', pageActionId: 'download'},
  'temperature-widget': {selector: 'mndw-segment', key: 'range-1h'},
  'terminal-page': {selector: 'mndw-button', key: 'action.router-cli'},
};

function visibleLocaleValue(root: ParentNode, target: VisibleLocaleTarget, name: string): string | null {
  if (target.pageActionId !== undefined) {
    return pageActions.get(name)?.find((action) => action.id === target.pageActionId)?.label ?? null;
  }

  const element = root.querySelector<HTMLElement>(target.selector);

  if (element === null) {
    return null;
  }

  if (target.attribute !== undefined) {
    return element.getAttribute(target.attribute);
  }

  if (target.shadowPart !== undefined) {
    return element.shadowRoot?.querySelector(`[part="${target.shadowPart}"]`)?.textContent?.trim() ?? null;
  }

  return element.textContent?.trim() ?? null;
}

interface PackedManifest {
  name: string;
  version: string;
  label: string;
  entry: string;
  type: 'widget' | 'page';
  route?: string;
  size?: WidgetListEntry['size'];
  i18n?: PluginManifestI18n;
  backend?: {
    routes?: Array<{
      id: string;
      transport: 'http' | 'websocket';
      path: string;
      method?: BackendRouteDescriptor['method'];
    }>;
  };
}

interface PackedModule {
  createInstance: MndwPlugin['createInstance'];
}

const packedModules = import.meta.glob<PackedModule>('../../../../plugins/builtin/dist/*/index.js');
const packedManifests = import.meta.glob<PackedManifest>(
  '../../../../plugins/builtin/dist/*/manifest.json',
  {
    eager: true,
    import: 'default',
  },
);
const packedCatalogFiles = import.meta.glob<Record<string, unknown>>(
  '../../../../plugins/builtin/dist/*/i18n/*.json',
  {
    eager: true,
    import: 'default',
  },
);

const packedReady = EXPECTED_PLUGINS.every((name) => {
  const moduleKey = `${PACKED_GLOB}/${name}/index.js`;
  const manifestKey = `${PACKED_GLOB}/${name}/manifest.json`;
  const manifest = packedManifests[manifestKey];

  if (packedModules[moduleKey] === undefined || manifest?.i18n === undefined) {
    return false;
  }

  return Object.values(manifest.i18n.locales).every((path) =>
    packedCatalogFiles[`${PACKED_GLOB}/${name}/${path}`] !== undefined
  );
});

function packedManifest(name: string): PackedManifest {
  const manifest = packedManifests[`${PACKED_GLOB}/${name}/manifest.json`];

  if (manifest === undefined) {
    throw new Error(`Missing packed manifest for ${name}`);
  }

  return manifest;
}

async function packedModule(name: string): Promise<PackedModule> {
  const loader = packedModules[`${PACKED_GLOB}/${name}/index.js`];

  if (loader === undefined) {
    throw new Error(`Missing packed module for ${name}`);
  }

  return loader();
}

function packedCatalog(name: string, locale: 'en' | 'ru'): PluginCatalog {
  const manifest = packedManifest(name);
  const path = manifest.i18n?.locales[locale];

  if (path === undefined) {
    throw new Error(`Packed plugin ${name} does not declare ${locale}`);
  }

  const catalog = packedCatalogFiles[`${PACKED_GLOB}/${name}/${path}`];

  if (catalog === undefined) {
    throw new Error(`Missing packed catalog for ${name}/${locale}`);
  }

  return parseCatalog(catalog, `${name}/${locale}`);
}

function backendDescriptor(manifest: PackedManifest): PluginListEntry['backend'] {
  return {
    routes: Object.fromEntries((manifest.backend?.routes ?? []).map((route) => [route.id, {
      transport: route.transport,
      path: route.path,
      ...(route.method === undefined ? {} : {method: route.method}),
    }])),
  };
}

function pluginEntry(name: string): PluginListEntry {
  const manifest = packedManifest(name);
  const base = {
    name: manifest.name,
    version: manifest.version,
    label: manifest.label,
    entry: manifest.entry,
    source: 'builtin' as const,
    approval: 'approved' as const,
    enabled: true,
    backend: backendDescriptor(manifest),
    i18n: manifest.i18n,
  };

  if (manifest.type === 'page') {
    if (manifest.route === undefined) {
      throw new Error(`Packed page ${name} has no route`);
    }

    return {...base, type: 'page', route: manifest.route} as PageListEntry;
  }

  return {
    ...base,
    type: 'widget',
    size: manifest.size ?? {w: 4, h: 3},
  } as WidgetListEntry;
}

function createSmokeContext(
  i18n: PluginContext['i18n'],
  withEvents = false,
  withInterfaces = false,
): PluginContext {
  const queue = vi.fn((query: {path?: string}) => {
    switch (query.path) {
      case 'show.identification':
        return of({servicetag: 'TEST', serial: 'TEST', mac: '00:00', hwid: 'TEST', cid: 'TEST'});
      case 'show.system':
        return of({model: 'Test Router', uptime: 1, cpuload: 1, memtotal: 100, memory: '1/100'});
      case 'show.version':
        return of({model: 'Test Router', version: '1.0'});
      case 'show.system.rrd.cpu':
      case 'show.system.rrd.memory':
        return of({data: []});
      case 'show.log':
        return of({data: []});
      default:
        return of({});
    }
  });
  const queueBackgroundProcess = vi.fn(() => ({data$: of({data: []}), abort: vi.fn()}));
  const backend: BackendClient = {
    fetch: vi.fn(() => Promise.resolve(new Response(JSON.stringify({success: true, data: []})))),
    call: vi.fn().mockResolvedValue({lastRefreshAt: null, persistentAvailable: true, persistentSessions: []}),
    status: vi.fn(() => Promise.resolve({kind: 'exec', state: 'ready', retryAfterSeconds: null} as const)),
    socket: vi.fn(() => {
      throw new Error('Smoke test socket was not expected');
    }),
  };

  return createTestPluginContext({
    i18n,
    backend,
    ...(withEvents ? {events: {select$: () => NEVER, resync$: NEVER}} : {}),
    device: {
      ...(withInterfaces
        ? {interfaces: {replies: createTestInterfaceReplies({show: {}, sc: {}})}}
        : {}),
      rci: {
        execute: queue,
        queue,
        initBackgroundProcess: queueBackgroundProcess,
        queueBackgroundProcess,
      } as unknown as PluginContext['device']['rci'],
    },
  });
}

async function flushPlugin(name: string): Promise<void> {
  await Promise.resolve();

  if (VUE_PLUGINS.has(name)) {
    await nextTick();

    return;
  }

  flushSync();
}

const smokeDecision = decidePackedSmoke(packedReady, process.env.MNDW_SKIP_PACKED_SMOKE);

if (smokeDecision === 'fail') {
  throw new Error(
    'Packed built-in l10n smoke requires dist; run pnpm build-builtin-plugins or set MNDW_SKIP_PACKED_SMOKE=1 for a unit-only run.',
  );
}

if (smokeDecision === 'skip') {
  console.warn('Skipping built-in l10n smoke by explicit MNDW_SKIP_PACKED_SMOKE=1.');
}

const smoke = smokeDecision === 'run' ? describe : describe.skip;

class SmokeWorker {
  public onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(_url: URL, _options?: WorkerOptions) {}

  public postMessage(_message: unknown): void {}

  public terminate(): void {}
}

afterEach(() => {
  vi.unstubAllGlobals();
  pluginRegistry.clear();
  pageContexts.clear();
  pageActions.clear();

  appState.hostInfo = null;
  appState.deviceInfo = null;
  document.body.innerHTML = '';
});

smoke(
  'packed built-in l10n smoke',
  () => {
    beforeEach(() => {
      vi.stubGlobal('Worker', SmokeWorker);
      defineMndwUi();

      appState.hostInfo = {
        locale: 'en',
        theme: 'dark',
      };
      appState.deviceInfo = FALLBACK_DEVICE_INFO;
    });

    it.each(EXPECTED_PLUGINS)('switches %s without remounting', async (name) => {
      const en = packedCatalog(name, 'en');
      const ru = packedCatalog(name, 'ru');
      const localeTarget = VISIBLE_LOCALE_TARGETS[name];
      const enValue = en[localeTarget.key];
      const ruValue = ru[localeTarget.key];

      expect(enValue).toBeTypeOf('string');
      expect(ruValue).toBeTypeOf('string');
      expect(enValue).not.toBe(ruValue);

      const testI18n: TestI18n = createTestI18n(en);
      const loaded = {entry: pluginEntry(name), module: await packedModule(name)};

      if (loaded.entry.type === 'widget') {
        const container = document.createElement('div');

        document.body.append(container);

        const smokeContext = createSmokeContext(
          testI18n,
          name === 'event-logger-widget',
          name === 'internet-widget',
        );

        const services = createHostServices();
        const handle = mountWidgetTile(
          container,
          loaded,
          {
            context: smokeContext,
            dispose: (): void => {},
          },
          {
            errorText: services.locale.hostT('dashboard.widget-error'),
            pluginStylesheets: services.pluginStylesheets,
          },
        );

        expect(await handle.whenReady()).toBe(true);
        await flushPlugin(name);
        await vi.waitFor(() => {
          expect(container.querySelector(localeTarget.selector)).not.toBeNull();
        });

        const target = container.querySelector<HTMLElement>(localeTarget.selector);

        expect(target).not.toBeNull();
        expect(visibleLocaleValue(container, localeTarget, name)).toContain(enValue);
        testI18n.setLocale('ru', ru);
        await flushPlugin(name);
        expect(container.querySelector(localeTarget.selector)).toBe(target);
        expect(visibleLocaleValue(container, localeTarget, name)).toContain(ruValue);

        handle.dispose();
        expect(container.childElementCount).toBe(0);

        return;
      }

      const context = createSmokeContext(testI18n);

      pageContexts.set(name, context);
      pluginRegistry.register(loaded);

      const services = createHostServices();
      const router = services.router.create(pluginRegistry);

      await router.navigate(loaded.entry.route as `/${string}`);

      const target = document.createElement('div');

      document.body.append(target);

      const component = mount(
        PagePluginHost,
        {
          target,
          context: createHostServicesContext({...services, registry: pluginRegistry}),
        },
      );

      flushSync();
      await flushPlugin(name);

      const localeElement = target.querySelector<HTMLElement>(localeTarget.selector);

      expect(localeElement).not.toBeNull();
      expect(visibleLocaleValue(target, localeTarget, name)).toContain(enValue);
      testI18n.setLocale('ru', ru);
      await flushPlugin(name);
      expect(target.querySelector(localeTarget.selector)).toBe(localeElement);
      expect(visibleLocaleValue(target, localeTarget, name)).toContain(ruValue);

      void unmount(component);
      await router.navigate('/');
    });
  },
);
