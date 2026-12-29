// @vitest-environment happy-dom
/* eslint id-blacklist: 0 */
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import type {GridStack} from 'gridstack';
import {type MndwButton, defineMndwUi} from '@mndw/ui';

const mountWidgetTile = vi.hoisted(() => vi.fn());
const retryPluginLoad = vi.hoisted(() => vi.fn());
const retrySandboxPlugin = vi.hoisted(() => vi.fn());

vi.mock('../runtime/plugin-registry.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../runtime/plugin-registry.js')>(),
}));

vi.mock('../runtime/plugin-context.js', () => ({
  createPluginContext: vi.fn((options: {
    instanceId: string;
    kind: 'page' | 'widget';
    setTileTitle?: (title: string) => void;
    tile?: {
      setActions: (actions: readonly TileAction[]) => void;
      useHeaderSlot: () => HTMLElement;
      fitHeight: () => void;
      getSize: () => unknown;
      clear: () => void;
    };
  }) => {
    const setTitle = (title: string): void => options.setTileTitle?.(title);
    const tile = options.kind === 'widget'
      ? {
        get size(): unknown {
          return options.tile?.getSize();
        },
        setTitle,
        setActions: (actions: readonly TileAction[]): void => options.tile?.setActions(actions),
        useHeaderSlot: (): HTMLElement => options.tile?.useHeaderSlot() ?? document.createElement('div'),
        fitHeight: (): void => options.tile?.fitHeight(),
      }
      : undefined;

    return {
      context: {
        instanceId: options.instanceId,
        kind: options.kind,
        setTileTitle: tile?.setTitle,
        tile,
      },
      dispose: vi.fn(),
    };
  }),
}));

vi.mock('./widget-mount.js', () => ({mountWidgetTile}));
vi.mock('../runtime/plugin-loader.js', () => ({retryPluginLoad, syncPlugins: vi.fn().mockResolvedValue(false)}));
vi.mock('../runtime/sandbox-loader.js', () => ({retrySandboxPlugin}));

import type {PluginContext, PluginInstance, TileAction} from '@mndw/sdk';
import {type LoadedPlugin, type PluginRegistry} from '../runtime/plugin-registry.js';
import {createHostServices} from '../host-services.js';
import type {PageListEntry, WidgetListEntry} from '../runtime/plugin-types.js';
import {
  replacePluginLoadStates,
  setPluginLoadListOutcome,
  setPluginLoadState,
} from '../runtime/plugin-load-state.svelte.js';
import {TestResizeObserver} from '../pages/opkg/test-resize-observer.js';
import {addWidgetTile, resizeWidgetTile} from './grid-dashboard-setup.js';
import {
  clearWidgetTileGridSize,
  destroyAllTiles,
  ensureTileController,
  getTileController,
  refreshPluginLoadPlaceholders,
  remountWidgetTiles,
  removeTileController,
} from './tile-controller.js';

const hostServices = createHostServices({fetch: vi.fn<typeof globalThis.fetch>()});
const pluginRegistry = {get: vi.fn(), clear: vi.fn()} as unknown as PluginRegistry;
const pluginContextServices = {
  ...hostServices,
  telemetryGathering: hostServices.telemetryGathering,
  eventStream: hostServices.eventStream,
  navigation: () => ({
    pageTable: {baseRouteOf: () => undefined, pluginNameOf: () => undefined},
    navigate: () => undefined,
  }),
};

const emptyBackend = {routes: {}};

function widgetPlugin(
  name: string,
  createInstance: (container: HTMLElement, context: PluginContext) => PluginInstance | Promise<PluginInstance>,
): LoadedPlugin {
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

  return {entry, module: {createInstance: (container, context) => createInstance(container, context)}};
}

function pagePlugin(name: string): LoadedPlugin {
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
    route: `/${name}`,
  };

  return {entry, module: {createInstance: () => ({unmount: vi.fn()})}};
}

function pageWidgetPlugin(
  name: string,
  createInstance: (container: HTMLElement, context: PluginContext) => PluginInstance | Promise<PluginInstance>,
): LoadedPlugin {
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
    route: `/${name}`,
    widget: {size: {w: 3, h: 2, minW: 2, minH: 2}},
  };

  return {entry, module: {createInstance: (container, context) => createInstance(container, context)}};
}

function noop(): PluginInstance {
  return {unmount: vi.fn()};
}

function addGridWidget(pluginName: string, size = {w: 4, h: 2}, instanceId = `${pluginName}:1`): string {
  const gridItem = document.createElement('div');
  const content = document.createElement('div');

  content.className = 'grid-stack-item-content';

  gridItem.appendChild(content);
  document.body.append(gridItem);
  Object.assign(gridItem, {gridstackNode: {id: `widget-${instanceId}`, ...size}});

  const grid = {
    addWidget: vi.fn(() => gridItem),
    prepareDragDrop: vi.fn(),
  } as unknown as GridStack;
  const id = addWidgetTile(
    pluginContextServices,
    hostServices.pluginStylesheets,
    pluginRegistry,
    grid,
    pluginName,
    vi.fn(),
    {x: 0, y: 0, ...size, instanceId},
  );

  if (id === null) {
    throw new Error('addWidgetTile unexpectedly returned null');
  }

  return id;
}

function mountResolvedWidget(body: HTMLElement, plugin: LoadedPlugin, context: unknown): {
  getMounted: ReturnType<typeof vi.fn>;
  whenReady: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
} {
  let mounted: PluginInstance | null = null;
  const result = plugin.module.createInstance(body, (context as {context: PluginContext}).context);
  const ready = Promise.resolve(result).then((instance) => {
    mounted = instance;

    return true;
  });

  return {
    getMounted: vi.fn(() => mounted === null ? null : {instance: mounted}),
    whenReady: vi.fn(() => ready),
    dispose: vi.fn(),
  };
}

function labelledWidget(name: string, text: string): LoadedPlugin {
  return widgetPlugin(
    name,
    (container) => {
      container.textContent = text;

      return noop();
    },
  );
}

const LIST_I18N = {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}};

/** A widget whose list entry carries a translated name, as the management list does. */
function localizedWidget(name: string): WidgetListEntry {
  return {
    type: 'widget',
    name,
    version: '1.0.0',
    label: 'Manifest label',
    entry: 'index.js',
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    backend: emptyBackend,
    size: {w: 4, h: 3},
    i18n: LIST_I18N,
    names: {en: {label: 'English name'}, ru: {label: 'Русское имя'}},
  };
}

beforeAll(() => {
  defineMndwUi();
});

describe('tile controller', () => {
  beforeEach(() => {
    vi.mocked(pluginRegistry).get.mockReset();
    mountWidgetTile.mockReset();
    retryPluginLoad.mockReset();
    replacePluginLoadStates([]);
    setPluginLoadListOutcome('pending');
    mountWidgetTile.mockImplementation((
      body: HTMLElement,
      plugin: LoadedPlugin,
      pluginContext: {context: PluginContext},
    ) => {
      body.textContent = '';

      try {
        const instance = plugin.module.createInstance(body, pluginContext.context);
        const mounted = instance instanceof Promise ? null : instance;

        return {
          getMounted: vi.fn(() => mounted === null ? null : {instance: mounted}),
          whenReady: vi.fn(() => Promise.resolve(mounted !== null)),
          dispose: vi.fn(),
        };
      } catch {
        return {
          getMounted: vi.fn(() => null),
          whenReady: vi.fn(() => Promise.resolve(false)),
          dispose: vi.fn(),
        };
      }
    });
  });

  afterEach(() => {
    destroyAllTiles();
    replacePluginLoadStates([]);
    setPluginLoadListOutcome('pending');
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();

    document.body.innerHTML = '';
  });

  it('builds a frame with title, close control, and body, and mounts a ready plugin', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('clock', noop));

    const controller = ensureTileController(
      pluginContextServices,
      pluginRegistry,
      'clock',
      'clock:1',
      vi.fn(),
      hostServices.pluginStylesheets,
    );

    expect(controller?.id).toBe('widget-clock:1');

    const title = controller?.frame.querySelector('.mndw-grid-tile__title');

    expect(title?.textContent).toBe('clock');
    expect(title?.tagName).toBe('H2');
    expect(title?.classList.contains('mndw-type-heading-3')).toBe(true);
    expect(controller?.frame.querySelector('.mndw-grid-tile__close')).not.toBeNull();
    expect(mountWidgetTile).toHaveBeenCalledWith(
      controller?.mount,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        errorText: hostServices.locale.hostT('dashboard.widget-error'),
        pluginStylesheets: hostServices.pluginStylesheets,
      }),
    );
  });

  it.each([
    {mode: 'synchronous', asyncMount: false},
    {mode: 'asynchronous', asyncMount: true},
  ])('calls onResize once with the restored GridStack size after a $mode mount', async ({asyncMount}) => {
    const events: string[] = [];
    const onResize = vi.fn((size: {w: number; h: number}) => {
      events.push(`resize:${size.w}x${size.h}`);
    });

    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin(
      'traffic',
      () => {
        events.push('createInstance');

        const instance = {unmount: vi.fn(), onResize};

        if (asyncMount) {
          return Promise.resolve(instance).then((resolved) => {
            events.push('resolved');

            return resolved;
          });
        }

        events.push('resolved');

        return instance;
      },
    ));

    if (asyncMount) {
      mountWidgetTile.mockImplementation(mountResolvedWidget);
    }

    const gridItem = document.createElement('div');
    const content = document.createElement('div');

    content.className = 'grid-stack-item-content';

    gridItem.appendChild(content);
    Object.assign(gridItem, {gridstackNode: {id: 'widget-traffic:1', w: 4, h: 2}});

    const grid = {
      addWidget: vi.fn(() => gridItem),
      prepareDragDrop: vi.fn(),
    } as unknown as GridStack;
    const id = addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'traffic',
      vi.fn(),
      {x: 3, y: 1, w: 4, h: 2, instanceId: 'traffic:1'},
    );

    if (id === null) {
      throw new Error('addWidgetTile unexpectedly returned null');
    }

    const controller = getTileController(id);

    if (controller === undefined) {
      throw new Error('tile controller was not registered');
    }

    await controller.handle.whenReady();
    await Promise.resolve();

    expect(events).toEqual(['createInstance', 'resolved', 'resize:4x2']);
    expect(onResize).toHaveBeenCalledOnce();
  });

  it('calls onResize for every desktop resize after the initial size', async () => {
    const onResize = vi.fn();

    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic', () => ({unmount: vi.fn(), onResize})));

    const id = addGridWidget('traffic');
    const controller = getTileController(id);

    if (controller === undefined) {
      throw new Error('tile controller was not registered');
    }

    await controller.handle.whenReady();
    await Promise.resolve();
    resizeWidgetTile(id, {w: 5, h: 3});
    resizeWidgetTile(id, {w: 6, h: 4});

    expect(onResize).toHaveBeenNthCalledWith(1, {w: 4, h: 2});
    expect(onResize).toHaveBeenNthCalledWith(2, {w: 5, h: 3});
    expect(onResize).toHaveBeenNthCalledWith(3, {w: 6, h: 4});
  });

  it('uses the latest GridStack size when an async mount settles', async () => {
    let resolveMount: ((instance: PluginInstance) => void) | undefined;
    const pendingMount = new Promise<PluginInstance>((resolve) => {
      resolveMount = resolve;
    });
    const onResize = vi.fn();

    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic', () => pendingMount));
    mountWidgetTile.mockImplementation(mountResolvedWidget);

    const id = addGridWidget('traffic');
    const controller = getTileController(id);

    if (controller === undefined) {
      throw new Error('tile controller was not registered');
    }

    resizeWidgetTile(id, {w: 5, h: 3});
    resizeWidgetTile(id, {w: 6, h: 4});
    expect(onResize).not.toHaveBeenCalled();

    resolveMount?.({unmount: vi.fn(), onResize});
    await controller.handle.whenReady();
    await Promise.resolve();

    expect(onResize).toHaveBeenCalledOnce();
    expect(onResize).toHaveBeenCalledWith({w: 6, h: 4});
  });

  it('does not require onResize for a mounted widget', async () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic', noop));

    const id = addGridWidget('traffic');
    const controller = getTileController(id);

    if (controller === undefined) {
      throw new Error('tile controller was not registered');
    }

    await controller.handle.whenReady();
    await Promise.resolve();

    expect(controller.handle.getMounted()).not.toBeNull();
  });

  it('logs a throwing initial onResize callback without failing the mount', async () => {
    const failure = new Error('initial resize failed');
    const onResize = vi.fn(() => {
      throw failure;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic', () => ({unmount: vi.fn(), onResize})));

    const id = addGridWidget('traffic');
    const controller = getTileController(id);

    if (controller === undefined) {
      throw new Error('tile controller was not registered');
    }

    await controller.handle.whenReady();
    await Promise.resolve();

    expect(onResize).toHaveBeenCalledOnce();
    expect(errorSpy).toHaveBeenCalledWith('[mndw] Widget "traffic" onResize failed:', failure);
    expect(controller.handle.getMounted()).not.toBeNull();
    errorSpy.mockRestore();
  });

  it('does not send an initial resize to a tile mounted only in the mobile layout', async () => {
    const onResize = vi.fn();

    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic', () => ({unmount: vi.fn(), onResize})));

    const controller = ensureTileController(
      pluginContextServices,
      pluginRegistry,
      'traffic',
      'traffic:1',
      vi.fn(),
      hostServices.pluginStylesheets,
    );

    await controller?.handle.whenReady();
    await Promise.resolve();

    expect(onResize).not.toHaveBeenCalled();
  });

  it('does not reuse desktop dimensions after the mobile renderer takes over', async () => {
    const initialResize = vi.fn();
    const remountResize = vi.fn();
    const before = widgetPlugin('traffic', () => ({unmount: vi.fn(), onResize: initialResize}));
    const after = widgetPlugin('traffic', () => ({unmount: vi.fn(), onResize: remountResize}));

    vi.mocked(pluginRegistry).get.mockReturnValue(before);

    const id = addGridWidget('traffic');
    const controller = getTileController(id);

    await controller?.handle.whenReady();
    await Promise.resolve();
    clearWidgetTileGridSize(id);

    await remountWidgetTiles(pluginContextServices, pluginRegistry, 'traffic', after, before);

    expect(initialResize).toHaveBeenCalledOnce();
    expect(remountResize).not.toHaveBeenCalled();
  });

  it('sends the mounted instance its current size when the desktop grid returns', async () => {
    const onResize = vi.fn();

    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic', () => ({unmount: vi.fn(), onResize})));

    const id = addGridWidget('traffic', {w: 4, h: 2});
    const controller = getTileController(id);

    if (controller === undefined) {
      throw new Error('tile controller was not registered');
    }

    await controller.handle.whenReady();
    await Promise.resolve();

    expect(onResize).toHaveBeenCalledOnce();
    expect(onResize).toHaveBeenCalledWith({w: 4, h: 2});

    clearWidgetTileGridSize(id);
    addGridWidget('traffic', {w: 6, h: 4});

    expect(mountWidgetTile).toHaveBeenCalledOnce();
    expect(onResize).toHaveBeenCalledTimes(2);
    expect(onResize).toHaveBeenNthCalledWith(2, {w: 6, h: 4});
  });

  it('keeps remounted contexts bound to the controller current tile fit handler', async () => {
    let firstTile: PluginContext['tile'];
    let remountedTile: PluginContext['tile'];
    const prior = widgetPlugin(
      'traffic',
      (_container, context) => {
        firstTile = context.tile;

        return noop();
      },
    );
    const next = widgetPlugin(
      'traffic',
      (_container, context) => {
        remountedTile = context.tile;

        return noop();
      },
    );

    vi.mocked(pluginRegistry).get.mockReturnValue(prior);

    const id = addGridWidget('traffic');
    const controller = getTileController(id);

    if (controller === undefined) {
      throw new Error('tile controller was not registered');
    }

    const fitHeight = vi.fn();

    controller.fitHeightHandler = fitHeight;

    firstTile?.fitHeight();

    expect(fitHeight).toHaveBeenCalledOnce();

    clearWidgetTileGridSize(id);
    firstTile?.fitHeight();

    expect(fitHeight).toHaveBeenCalledOnce();

    await remountWidgetTiles(pluginContextServices, pluginRegistry, 'traffic', next, prior);
    remountedTile?.fitHeight();

    expect(fitHeight).toHaveBeenCalledOnce();

    vi.mocked(pluginRegistry).get.mockReturnValue(next);
    addGridWidget('traffic');

    controller.fitHeightHandler = fitHeight;

    remountedTile?.fitHeight();

    expect(fitHeight).toHaveBeenCalledTimes(2);
  });

  // Plugin contract: the tile body draws the scrollbar in its own shadow root, so the widget's container must be a
  // plain host-made child where the widget can still attach a shadow root and render `slot`-attributed children.
  it('mounts a widget that attaches a shadow root to its container inside a body that draws the bar', () => {
    let widgetRoot: ShadowRoot | undefined;

    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin(
      'shadowed',
      (container) => {
        const slotted = document.createElement('span');

        widgetRoot = container.attachShadow({mode: 'open'});
        widgetRoot.innerHTML = '<p>inside</p><slot name="value"></slot>';
        slotted.slot = 'value';
        slotted.textContent = '42';

        container.append(slotted);

        return noop();
      },
    ));

    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'shadowed', 'shadowed:1', vi.fn());
    const body = controller?.body;

    expect(controller?.handle.getMounted()).not.toBeNull();
    expect(widgetRoot?.host.className).toBe('mndw-grid-tile__mount');
    expect(widgetRoot?.host.parentElement).toBe(body);
    expect(widgetRoot?.host.textContent).toBe('42');
    expect(body?.shadowRoot).not.toBeNull();
    expect(body?.style.overscrollBehavior).toBe('contain');

    removeTileController('widget-shadowed:1');

    // Detached with the tile: the body's own overscroll-behavior is back.
    expect(body?.style.overscrollBehavior).toBe('');
  });

  it('sets the host theme on the plugin container and updates it until removal', () => {
    const priorTheme = hostServices.theme.getTheme();

    hostServices.theme.setTheme('dark');
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('clock', noop));

    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'clock', 'clock:1', vi.fn());
    const container = controller?.mount;

    expect(container?.dataset.theme).toBe('dark');
    hostServices.theme.setTheme('light');
    expect(container?.dataset.theme).toBe('light');

    removeTileController('widget-clock:1');
    hostServices.theme.setTheme('dark');
    expect(container?.dataset.theme).toBe('light');
    hostServices.theme.setTheme(priorTheme);
  });

  it('updates the tile title and close aria-label via setTileTitle', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('clock', noop));

    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'clock', 'clock:1', vi.fn());

    controller?.setTileTitle('eth0');

    expect(controller?.frame.querySelector('.mndw-grid-tile__title')?.textContent).toBe('eth0');
    expect(controller?.frame.querySelector('.mndw-grid-tile__close')?.getAttribute('aria-label')).toBe('Remove clock');
    expect(controller?.frame.querySelector('.mndw-grid-tile__close mndw-icon')?.getAttribute('name')).toBe('x');

    controller?.setTileTitle('');

    expect(controller?.frame.querySelector('.mndw-grid-tile__title')?.textContent).toBe('clock');
  });

  it('returns the current effective title', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('clock', noop));

    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'clock', 'clock:1', vi.fn());

    expect(controller?.getTileTitle()).toBe('clock');

    controller?.setTileTitle('eth0');

    expect(controller?.getTileTitle()).toBe('eth0');

    controller?.setTileTitle('');

    expect(controller?.getTileTitle()).toBe('clock');
  });

  it('returns the existing controller (same frame element) for a repeated ensure', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('clock', noop));

    const onRemove = vi.fn();
    const first = ensureTileController(pluginContextServices, pluginRegistry, 'clock', 'clock:1', onRemove);
    const second = ensureTileController(pluginContextServices, pluginRegistry, 'clock', 'clock:1', vi.fn());

    expect(second).toBe(first);
    expect(mountWidgetTile).toHaveBeenCalledTimes(1);
  });

  it('returns null for unknown plugins and non-widget entries', () => {
    vi.mocked(pluginRegistry).get.mockReturnValueOnce(undefined);
    expect(ensureTileController(pluginContextServices, pluginRegistry, 'missing', 'missing:1', vi.fn())).toBeNull();

    vi.mocked(pluginRegistry).get.mockReturnValueOnce(pagePlugin('settings'));
    expect(ensureTileController(pluginContextServices, pluginRegistry, 'settings', 'settings:1', vi.fn())).toBeNull();
  });

  it('mounts a page tile with a widget context and tile title setter', () => {
    let capturedContext: PluginContext | undefined;

    vi.mocked(pluginRegistry).get.mockReturnValue(pageWidgetPlugin(
      'backup',
      (_container, context) => {
        capturedContext = context;

        return noop();
      },
    ));

    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'backup', 'backup:1', vi.fn());

    expect(controller?.id).toBe('widget-backup:1');
    expect(capturedContext?.kind).toBe('widget');
    // eslint-disable-next-line @typescript-eslint/unbound-method -- alias identity is the contract under test
    expect(capturedContext?.setTileTitle).toBe(capturedContext?.tile?.setTitle);
    expect(mountWidgetTile).toHaveBeenCalledOnce();
  });

  it('shows a disabled page tile as an unavailable placeholder', () => {
    const entry = pageWidgetPlugin('backup', noop).entry;

    replacePluginLoadStates([entry]);
    setPluginLoadListOutcome('ok');
    setPluginLoadState('backup', 'not-runnable');
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);

    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'backup', 'backup:1', vi.fn());

    expect(controller?.pluginUnavailablePlaceholder).toBe(true);
    expect(controller?.body.textContent).toContain('Plugin removed or disabled');
  });

  it('shows failed plugin controls and retries the same tile controller', async () => {
    const entry = widgetPlugin('retry', noop).entry;
    const onRemove = vi.fn();
    let resolveRetry: ((loaded: boolean) => void) | undefined;

    replacePluginLoadStates([entry]);
    setPluginLoadState('retry', 'failed');
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);
    retryPluginLoad.mockImplementation(() =>
      new Promise<boolean>((resolve) => {
        resolveRetry = resolve;
      })
    );

    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'retry', 'retry:1', onRemove);
    const frame = controller?.frame;
    const notice = controller?.body.querySelector<HTMLElement>('[role="alert"]');
    const retryButton = notice?.querySelector<MndwButton>('.mndw-grid-tile__retry');
    const removeButton = notice?.querySelector<MndwButton>('.mndw-grid-tile__remove-failed');

    expect(notice?.querySelector('h3')?.textContent).toBe('Plugin “retry” failed to load');
    expect(retryButton?.tagName).toBe('MNDW-BUTTON');
    expect(retryButton?.variant).toBe('secondary');
    expect(retryButton?.textContent).toBe('Retry');
    expect(retryButton?.disabled).toBe(false);
    expect(removeButton?.tagName).toBe('MNDW-BUTTON');
    expect(removeButton?.variant).toBe('secondary');
    expect(removeButton?.textContent).toBe('Remove');

    retryButton?.click();

    expect(retryPluginLoad).toHaveBeenCalledWith('retry');
    expect(retryButton?.disabled).toBe(true);
    expect(notice?.getAttribute('aria-busy')).toBe('true');

    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('retry', noop));
    setPluginLoadState('retry', 'loaded');
    refreshPluginLoadPlaceholders(pluginContextServices, pluginRegistry);
    resolveRetry?.(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(controller?.frame).toBe(frame);
    expect(controller?.pluginLoadPlaceholder).toBe(false);
    expect(controller?.body.querySelector('[role="alert"]')).toBeNull();
    expect(mountWidgetTile).toHaveBeenCalledTimes(1);

    const mountedHandle = mountWidgetTile.mock.results[0]?.value as {dispose: ReturnType<typeof vi.fn>};

    removeTileController('widget-retry:1');

    expect(mountedHandle.dispose).toHaveBeenCalledTimes(1);
  });

  it.each(
    [
      ['blocked', 'This plugin runs code that mndw blocks for security. Update the plugin or contact its author.'],
      ['error', null],
      ['timeout', null],
    ] as const,
  )('shows the blocked-load reason only for %s failures', (failureKind, reason) => {
    const entry = widgetPlugin('failed-kind', noop).entry;

    replacePluginLoadStates([entry]);
    setPluginLoadState(entry.name, 'failed', failureKind);
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);

    const controller = ensureTileController(
      pluginContextServices,
      pluginRegistry,
      entry.name,
      'failed-kind:1',
      vi.fn(),
    );
    const notice = controller?.body.querySelector<HTMLElement>('[role="alert"]');
    const reasonLine = notice?.querySelector('.mndw-grid-tile__notice-reason')?.textContent ?? null;

    expect(notice?.querySelector('h3')?.textContent).toBe('Plugin “failed-kind” failed to load');
    expect(reasonLine).toBe(reason);
  });

  it('replaces the blocked-load reason when a retry fails for another reason', () => {
    const entry = widgetPlugin('blocked-retry', noop).entry;

    replacePluginLoadStates([entry]);
    setPluginLoadState(entry.name, 'failed', 'blocked');
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);

    const controller = ensureTileController(
      pluginContextServices,
      pluginRegistry,
      entry.name,
      'blocked-retry:1',
      vi.fn(),
    );

    expect(controller?.body.querySelector('.mndw-grid-tile__notice-reason')).not.toBeNull();

    setPluginLoadState(entry.name, 'failed', 'error');
    refreshPluginLoadPlaceholders(pluginContextServices, pluginRegistry);

    expect(controller?.body.querySelector('.mndw-grid-tile__notice-reason')).toBeNull();
  });

  it('ignores a second retry click while the first retry is still running', async () => {
    let finishRetry: ((loaded: boolean) => void) | undefined;

    replacePluginLoadStates([widgetPlugin('retry', noop).entry]);
    setPluginLoadState('retry', 'failed');
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);
    retryPluginLoad.mockImplementation(() =>
      new Promise<boolean>((resolve) => {
        finishRetry = resolve;
      })
    );

    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'retry', 'retry:1', vi.fn());
    const retryButton = controller?.body.querySelector<MndwButton>('.mndw-grid-tile__retry');

    retryButton?.click();
    retryButton?.click();

    expect(retryPluginLoad).toHaveBeenCalledTimes(1);
    expect(retryButton?.disabled).toBe(true);
    expect(retryButton?.getAttribute('aria-busy')).toBe('true');

    finishRetry?.(false);
    await Promise.resolve();
    await Promise.resolve();
  });

  it('shows a disabled plugin by its list name, in the current language', async () => {
    replacePluginLoadStates([localizedWidget('localized')]);
    setPluginLoadListOutcome('ok');
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);

    const controller = ensureTileController(
      pluginContextServices,
      pluginRegistry,
      'localized',
      'localized:1',
      vi.fn(),
    );
    const title = (): string | undefined =>
      controller?.frame.querySelector('.mndw-grid-tile__title')?.textContent ?? undefined;

    try {
      expect(title()).toBe('English name');

      await hostServices.locale.setLocale('ru');

      expect(title()).toBe('Русское имя');
    } finally {
      await hostServices.locale.setLocale('en');
    }
  });

  it('follows a locale switch on a placeholder after its plugin stops running', async () => {
    const entry = localizedWidget('stopping');
    const disabled = {...entry, enabled: false};
    const plugin: LoadedPlugin = {entry, module: {createInstance: () => noop()}};

    replacePluginLoadStates([entry]);
    setPluginLoadState('stopping', 'loaded');
    setPluginLoadListOutcome('ok');
    vi.mocked(pluginRegistry).get.mockReturnValue(plugin);

    const controller = ensureTileController(
      pluginContextServices,
      pluginRegistry,
      'stopping',
      'stopping:1',
      vi.fn(),
    );
    const title = (): string | undefined =>
      controller?.frame.querySelector('.mndw-grid-tile__title')?.textContent ?? undefined;

    try {
      expect(title()).toBe('Manifest label');

      replacePluginLoadStates([disabled]);
      vi.mocked(pluginRegistry).get.mockReturnValue(undefined);
      refreshPluginLoadPlaceholders(pluginContextServices, pluginRegistry);

      expect(controller?.pluginUnavailablePlaceholder).toBe(true);

      await hostServices.locale.setLocale('ru');

      expect(title()).toBe('Русское имя');
    } finally {
      await hostServices.locale.setLocale('en');
    }
  });

  it('unmounts a removed widget into a removable placeholder without retry', async () => {
    const plugin = widgetPlugin(
      'vanishing',
      (container) => {
        container.textContent = 'Mounted widget';

        return noop();
      },
    );
    const onRemove = vi.fn();

    replacePluginLoadStates([plugin.entry]);
    setPluginLoadState('vanishing', 'loaded');
    setPluginLoadListOutcome('ok');
    vi.mocked(pluginRegistry).get.mockReturnValue(plugin);

    const controller = ensureTileController(
      pluginContextServices,
      pluginRegistry,
      'vanishing',
      'vanishing:1',
      onRemove,
    );

    await controller?.handle.whenReady();

    const mountedHandle = mountWidgetTile.mock.results[0]?.value as {dispose: ReturnType<typeof vi.fn>};

    replacePluginLoadStates([]);
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);
    refreshPluginLoadPlaceholders(pluginContextServices, pluginRegistry);

    expect(mountedHandle.dispose).toHaveBeenCalledWith({clearStorage: false, closeReason: 'plugin-unmount'});
    expect(controller?.body.textContent).toContain('Plugin removed or disabled');
    // The notice goes into the plugin container, which stays the body's only child.
    expect(controller?.mount.querySelector('.mndw-grid-tile__notice--plugin-unavailable')).not.toBeNull();
    expect(controller?.body.firstElementChild).toBe(controller?.mount);
    expect(controller?.body.childElementCount).toBe(1);
    expect(controller?.body.querySelector('.mndw-grid-tile__retry')).toBeNull();

    const removeButton = controller?.body.querySelector<MndwButton>('.mndw-grid-tile__remove-unavailable');

    expect(removeButton?.tagName).toBe('MNDW-BUTTON');
    expect(removeButton?.variant).toBe('secondary');
    expect(removeButton?.textContent).toBe('Remove');

    removeButton?.click();

    expect(onRemove).toHaveBeenCalledWith('widget-vanishing:1');
  });

  it('shows a mount failure and retries with a fresh context', async () => {
    const contexts: PluginContext[] = [];
    const handles: Array<{dispose: ReturnType<typeof vi.fn>}> = [];
    const retryResize = vi.fn();

    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin(
      'mount-retry',
      (container, context) => {
        contexts.push(context);

        if (contexts.length === 1) {
          return Promise.reject(new Error('initialization failed'));
        }

        container.textContent = 'Mounted after retry';

        return {unmount: vi.fn(), onResize: retryResize};
      },
    ));
    mountWidgetTile.mockImplementation((body: HTMLElement, plugin: LoadedPlugin, context: unknown) => {
      const result = plugin.module.createInstance(body, (context as {context: PluginContext}).context);
      let mounted: PluginInstance | null = null;
      const ready = Promise.resolve(result).then(
        (instance) => {
          mounted = instance;

          return true;
        },
        () => {
          body.textContent = 'Error loading widget';

          return false;
        },
      );
      const dispose = vi.fn();
      const handle = {
        getMounted: vi.fn(() => mounted === null ? null : {instance: mounted}),
        whenReady: vi.fn(() => ready),
        dispose,
      };

      handles.push(handle);

      return handle;
    });

    const id = addGridWidget('mount-retry');
    const controller = getTileController(id);

    await Promise.resolve();
    await Promise.resolve();

    const notice = controller?.body.querySelector<HTMLElement>('[role="alert"]');
    const retryButton = notice?.querySelector<MndwButton>('.mndw-grid-tile__retry');
    const firstContext = mountWidgetTile.mock.calls[0]?.[2];

    expect(notice?.querySelector('h3')?.textContent).toBe('Plugin “mount-retry” failed to load');
    expect(retryButton?.textContent).toBe('Retry');

    retryButton?.click();
    await Promise.resolve();
    await Promise.resolve();

    expect(controller?.body.textContent).toBe('Mounted after retry');
    expect(mountWidgetTile).toHaveBeenCalledTimes(2);
    expect(contexts[1]).not.toBe(contexts[0]);
    expect(handles[0]?.dispose).toHaveBeenCalledOnce();
    expect(mountWidgetTile.mock.calls[1]?.[2]).not.toBe(firstContext);
    expect(retryResize).toHaveBeenCalledOnce();
    expect(retryResize).toHaveBeenCalledWith({w: 4, h: 2});
  });

  it('uses sandbox retry for failed plugin placeholders in sandbox mode', async () => {
    vi.stubGlobal('__MNDW_SANDBOX__', 'virtual');
    replacePluginLoadStates([widgetPlugin('sandbox-retry', noop).entry]);
    setPluginLoadState('sandbox-retry', 'failed');
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);

    const controller = ensureTileController(
      pluginContextServices,
      pluginRegistry,
      'sandbox-retry',
      'sandbox-retry:1',
      vi.fn(),
    );
    const retryButton = controller?.body.querySelector<MndwButton>('.mndw-grid-tile__retry');

    retryButton?.click();
    await Promise.resolve();

    expect(retrySandboxPlugin).toHaveBeenCalledWith('sandbox-retry');
    expect(retryPluginLoad).not.toHaveBeenCalled();
    removeTileController('widget-sandbox-retry:1');
  });

  it('hydrates concurrent retries once per tile and disposes each mounted handle once', async () => {
    const entry = widgetPlugin('retry', noop).entry;
    let finishRetry: ((loaded: boolean) => void) | undefined;
    const retryResult = new Promise<boolean>((resolve) => {
      finishRetry = resolve;
    });

    replacePluginLoadStates([entry]);
    setPluginLoadState('retry', 'failed');
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);
    retryPluginLoad.mockReturnValue(retryResult);

    const first = ensureTileController(pluginContextServices, pluginRegistry, 'retry', 'retry:1', vi.fn());
    const second = ensureTileController(pluginContextServices, pluginRegistry, 'retry', 'retry:2', vi.fn());

    first?.body.querySelector<MndwButton>('.mndw-grid-tile__retry')?.click();
    second?.body.querySelector<MndwButton>('.mndw-grid-tile__retry')?.click();
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('retry', noop));
    setPluginLoadState('retry', 'loaded');
    refreshPluginLoadPlaceholders(pluginContextServices, pluginRegistry);

    expect(mountWidgetTile).toHaveBeenCalledTimes(2);

    finishRetry?.(true);
    await Promise.resolve();
    await Promise.resolve();

    expect(mountWidgetTile).toHaveBeenCalledTimes(2);

    const firstHandle = mountWidgetTile.mock.results[0]?.value as {dispose: ReturnType<typeof vi.fn>};
    const secondHandle = mountWidgetTile.mock.results[1]?.value as {dispose: ReturnType<typeof vi.fn>};

    removeTileController('widget-retry:1');
    removeTileController('widget-retry:2');

    expect(firstHandle.dispose).toHaveBeenCalledTimes(1);
    expect(secondHandle.dispose).toHaveBeenCalledTimes(1);
  });

  it('routes failed tile removal through the dashboard callback', () => {
    replacePluginLoadStates([widgetPlugin('retry', noop).entry]);
    setPluginLoadState('retry', 'failed');
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);

    const onRemove = vi.fn();
    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'retry', 'retry:4', onRemove);

    controller?.body.querySelector<MndwButton>('.mndw-grid-tile__remove-failed')?.click();

    expect(onRemove).toHaveBeenCalledWith('widget-retry:4');
  });

  it('passes the tile title setter to the mounted widget context', () => {
    let capturedContext: unknown = null;

    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic', noop));
    vi.mocked(mountWidgetTile).mockImplementation((_body: HTMLElement, _plugin: unknown, ctx: unknown) => {
      capturedContext = ctx;

      return {
        getMounted: vi.fn(() => null),
        whenReady: vi.fn(() => Promise.resolve(false)),
        dispose: vi.fn(),
      };
    });

    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'traffic', 'traffic:1', vi.fn());
    const context = (capturedContext as {
      context: {
        setTileTitle: (title: string) => void;
        tile: {setTitle: (title: string) => void};
      };
    }).context;

    expect(context.setTileTitle).toBe(context.tile.setTitle);

    context.setTileTitle('eth0');
    expect(controller?.frame.querySelector('.mndw-grid-tile__title')?.textContent).toBe('eth0');
  });

  it('passes a fresh tile header context through the shared remount factory', async () => {
    const plugin = widgetPlugin(
      'traffic',
      (_container, context) => ({
        unmount: vi.fn(),
        context,
      } as unknown as PluginInstance),
    );

    vi.mocked(pluginRegistry).get.mockReturnValue(plugin);

    const id = addGridWidget('traffic');
    const controller = getTileController(id);

    if (controller === undefined) {
      throw new Error('tile controller was not registered');
    }

    const firstContext = mountWidgetTile.mock.calls[0]?.[2] as {
      context: {
        tile: {setActions(actions: readonly {id: string; icon: string; label: string; onClick: () => void}[]): void};
      };
    };

    firstContext.context.tile.setActions([
      {id: 'settings', icon: 'settings', label: 'Settings', onClick: vi.fn()},
    ]);

    expect(controller.header.element.querySelectorAll('mndw-button')).toHaveLength(1);

    await remountWidgetTiles(pluginContextServices, pluginRegistry, 'traffic', plugin, plugin);

    const secondContext = mountWidgetTile.mock.calls[1]?.[2] as {
      context: {
        tile: {setActions(actions: readonly {id: string; icon: string; label: string; onClick: () => void}[]): void};
      };
    };

    expect(secondContext.context.tile).toBeDefined();
    expect(controller.header.element.querySelectorAll('mndw-button')).toHaveLength(0);

    secondContext.context.tile.setActions([
      {id: 'refresh', icon: 'refresh-cw', label: 'Refresh', onClick: vi.fn()},
    ]);

    expect(
      [...controller.header.element.querySelectorAll('mndw-button')].map((button) => button.getAttribute('aria-label')),
    )
      .toEqual(['Refresh']);
  });

  it('close control routes to onRemoveRequest with the tile id', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('clock', noop));

    const onRemove = vi.fn();
    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'clock', 'clock:1', onRemove);

    controller?.frame.querySelector<HTMLButtonElement>('.mndw-grid-tile__close')?.click();

    expect(onRemove).toHaveBeenCalledWith('widget-clock:1');
  });

  it('removeTileController disposes with storage clearing and detaches the frame', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic', noop));

    const controller = ensureTileController(pluginContextServices, pluginRegistry, 'traffic', 'traffic:1', vi.fn());

    document.body.appendChild(controller?.frame ?? document.createElement('div'));
    removeTileController('widget-traffic:1');

    expect(controller?.handle.dispose).toHaveBeenCalledWith({
      clearStorage: true,
      closeReason: 'plugin-unmount',
    });
    expect(controller?.frame.isConnected).toBe(false);
    expect(getTileController('widget-traffic:1')).toBeUndefined();
  });

  it('destroyAllTiles disposes every controller with host-navigation options', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic', noop));

    const first = ensureTileController(pluginContextServices, pluginRegistry, 'traffic', 'traffic:1', vi.fn());
    const second = ensureTileController(pluginContextServices, pluginRegistry, 'traffic', 'traffic:2', vi.fn());

    expect(first?.body.style.overscrollBehavior).toBe('contain');

    destroyAllTiles('host-navigation');

    expect(first?.handle.dispose).toHaveBeenCalledWith({
      clearStorage: false,
      closeReason: 'host-navigation',
    });
    expect(second?.handle.dispose).toHaveBeenCalledWith({
      clearStorage: false,
      closeReason: 'host-navigation',
    });
    // Leaving the dashboard detaches every body's drawn bar: its own overscroll-behavior is back.
    expect(first?.body.style.overscrollBehavior).toBe('');
    expect(second?.body.style.overscrollBehavior).toBe('');
  });

  it('remountWidgetTiles preserves controllers on success and rolls back on failure', async () => {
    const beforeResize = vi.fn();
    const afterResize = vi.fn();
    const before = widgetPlugin(
      'traffic',
      (container) => {
        container.textContent = 'before';

        return {unmount: vi.fn(), onResize: beforeResize};
      },
    );
    const after = widgetPlugin(
      'traffic',
      (container) => {
        container.textContent = 'after';

        return {unmount: vi.fn(), onResize: afterResize};
      },
    );

    vi.mocked(pluginRegistry).get.mockReturnValue(before);

    const id = addGridWidget('traffic');
    const controller = getTileController(id);

    await controller?.handle.whenReady();
    await Promise.resolve();
    expect(beforeResize).toHaveBeenCalledWith({w: 4, h: 2});

    const ok = await remountWidgetTiles(
      pluginContextServices,
      pluginRegistry,
      'traffic',
      after,
      before,
    );

    expect(ok).toBe(true);
    expect(controller?.body.textContent).toBe('after');
    // The hot-reloaded module mounts into the same plugin container, never into the body that draws the bar.
    expect(mountWidgetTile).toHaveBeenLastCalledWith(
      controller?.mount,
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
    expect(getTileController('widget-traffic:1')).toBe(controller);
    expect(afterResize).toHaveBeenCalledOnce();
    expect(afterResize).toHaveBeenCalledWith({w: 4, h: 2});

    const failing = widgetPlugin(
      'traffic',
      () => {
        throw new Error('boom');
      },
    );
    const rollback = await remountWidgetTiles(
      pluginContextServices,
      pluginRegistry,
      'traffic',
      failing,
      labelledWidget('traffic', 'restored'),
    );

    expect(rollback).toBe(false);
    expect(controller?.body.textContent).toBe('restored');
  });

  describe('tile size', () => {
    /** A connected container measures 400×300, a detached one 0×0, as in a browser. */
    function measureConnectedAs(size: {width: number; height: number}): void {
      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
        return (this.isConnected ? size : {width: 0, height: 0}) as DOMRect;
      });
    }

    function recordingWidget(name: string, seen: unknown[]): LoadedPlugin {
      return widgetPlugin(
        name,
        (container, context) => {
          const tile = (context as {tile: {size: unknown}}).tile;

          seen.push({connected: container.isConnected, size: tile.size, widthAttr: container.dataset.mndwTileWidth});

          return noop();
        },
      );
    }

    it('lets createInstance see a connected container with its measured size on desktop', () => {
      const seen: unknown[] = [];

      measureConnectedAs({width: 400, height: 300});
      vi.mocked(pluginRegistry).get.mockReturnValue(recordingWidget('clock', seen));
      addGridWidget('clock');

      expect(seen).toEqual([
        {
          connected: true,
          size: {
            layout: 'grid',
            width: 400,
            height: 300,
            widthClass: 'medium',
            heightClass: 'medium',
            grid: {w: 4, h: 2},
          },
          widthAttr: 'medium',
        },
      ]);
    });

    it('lets createInstance see a connected container with no height and no grid on mobile', () => {
      const seen: unknown[] = [];
      const shell = document.createElement('div');

      document.body.append(shell);
      measureConnectedAs({width: 340, height: 900});
      vi.mocked(pluginRegistry).get.mockReturnValue(recordingWidget('clock', seen));
      ensureTileController(
        pluginContextServices,
        pluginRegistry,
        'clock',
        'clock:1',
        vi.fn(),
        undefined,
        {
          layout: 'mobile',
          attach: (frame) => shell.append(frame),
        },
      );

      expect(seen).toEqual([
        {
          connected: true,
          size: {
            layout: 'mobile',
            width: 340,
            height: null,
            widthClass: 'narrow',
            heightClass: 'auto',
            grid: null,
          },
          widthAttr: 'narrow',
        },
      ]);
    });

    it('follows grid resizes and drops the grid size when the mobile renderer takes over', () => {
      measureConnectedAs({width: 400, height: 300});
      vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('clock', noop));

      const id = addGridWidget('clock');
      const controller = getTileController(id);

      resizeWidgetTile(id, {w: 6, h: 3});

      expect(controller?.sizeSource.getSize().grid).toEqual({w: 6, h: 3});

      clearWidgetTileGridSize(id);

      expect(controller?.sizeSource.getSize().grid).toBeNull();
    });

    it('gives a hot-reloaded instance the current size of the container', async () => {
      const seen: unknown[] = [];

      measureConnectedAs({width: 400, height: 300});
      vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('clock', noop));
      addGridWidget('clock');
      measureConnectedAs({width: 300, height: 300});

      await remountWidgetTiles(
        pluginContextServices,
        pluginRegistry,
        'clock',
        recordingWidget('clock', seen),
        widgetPlugin('clock', noop),
      );

      expect(seen).toMatchObject([{size: {width: 300, widthClass: 'narrow'}, widthAttr: 'narrow'}]);
    });

    it('stops observing the container when the tile is removed', () => {
      TestResizeObserver.reset();
      vi.stubGlobal('ResizeObserver', TestResizeObserver);
      vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('clock', noop));

      const controller = getTileController(addGridWidget('clock'));

      expect(controller).toBeDefined();
      expect(TestResizeObserver.observing(controller?.mount as HTMLElement)).toBeDefined();

      removeTileController('widget-clock:1');

      expect(() => TestResizeObserver.observing(controller?.mount as HTMLElement)).toThrow();
    });
  });
});
