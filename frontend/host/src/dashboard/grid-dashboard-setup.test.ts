// @vitest-environment happy-dom
/* eslint id-blacklist: 0 */
import type {GridStack, GridStackWidget} from 'gridstack';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const controllers = new Map<string, {
  id: string;
  frame: HTMLElement;
  mount: HTMLElement;
  fitHeightHandler?: () => void;
  handle: {getMounted: ReturnType<typeof vi.fn>};
  pluginName: string;
}>();

const ensureTileController = vi.hoisted(() => vi.fn());
const getTileController = vi.hoisted(() => vi.fn());
const setWidgetTileGridSize = vi.hoisted(() => vi.fn());
const notifyWidgetTileResized = vi.hoisted(() => vi.fn());

vi.mock('./tile-controller.js', () => ({
  ensureTileController,
  getTileController,
  setWidgetTileGridSize,
  notifyWidgetTileResized,
}));

vi.mock('../runtime/plugin-registry.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../runtime/plugin-registry.js')>(),
}));

vi.mock('./widget-counter.js', () => ({
  getNextInstanceId: vi.fn(),
}));

import type {PluginInstance} from '@mndw/sdk';
import {type LoadedPlugin, type PluginRegistry} from '../runtime/plugin-registry.js';
import {createHostServices} from '../host-services.js';
import type {PageListEntry, WidgetListEntry} from '../runtime/plugin-types.js';
import {
  replacePluginLoadStates,
  setPluginLoadListOutcome,
  setPluginLoadState,
} from '../runtime/plugin-load-state.svelte.js';
import {getNextInstanceId} from './widget-counter.js';
import {type RestoredTilePosition, addWidgetTile, resizeWidgetTile} from './grid-dashboard-setup.js';
import type {TilePlacement} from './tile-controller.js';

const hostServices = createHostServices({fetch: vi.fn<typeof globalThis.fetch>()});
const pluginRegistry = {get: vi.fn()} as unknown as PluginRegistry;
const pluginContextServices = {
  ...hostServices,
  navigation: () => ({
    pageTable: {baseRouteOf: () => undefined, pluginNameOf: () => undefined},
    navigate: () => undefined,
  }),
};

const emptyBackend = {routes: {}};

function widgetPlugin(name: string): LoadedPlugin {
  const entry: WidgetListEntry = {
    name,
    version: '1.0.0',
    label: name.toUpperCase(),
    entry: 'index.js',
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    backend: emptyBackend,
    type: 'widget',
    size: {w: 4, h: 3, minW: 2, minH: 2},
  };

  return {entry, module: {createInstance: () => ({unmount: vi.fn()})}};
}

function pagePlugin(name: string, widget?: PageListEntry['widget']): LoadedPlugin {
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
    ...(widget === undefined ? {} : {widget}),
  };

  return {entry, module: {createInstance: () => ({unmount: vi.fn()})}};
}

interface FakeGrid {
  grid: GridStack;
  added: GridStackWidget[];
  addWidget: ReturnType<typeof vi.fn>;
  removeWidget: ReturnType<typeof vi.fn>;
  prepareDragDrop: ReturnType<typeof vi.fn>;
}

function createFakeGrid(withContent = true): FakeGrid {
  const added: GridStackWidget[] = [];
  const addWidget = vi.fn((opts: GridStackWidget) => {
    added.push(opts);

    const el = document.createElement('div');

    el.className = 'grid-stack-item';

    if (withContent) {
      const content = document.createElement('div');

      content.className = 'grid-stack-item-content';

      el.appendChild(content);
    }

    document.body.appendChild(el);

    return el;
  });
  const removeWidget = vi.fn();
  const prepareDragDrop = vi.fn();

  return {
    grid: {addWidget, removeWidget, prepareDragDrop} as unknown as GridStack,
    added,
    addWidget,
    removeWidget,
    prepareDragDrop,
  };
}

function createController(pluginName: string, instance?: PluginInstance): {
  id: string;
  frame: HTMLElement;
  mount: HTMLElement;
  fitHeightHandler?: () => void;
  handle: {getMounted: ReturnType<typeof vi.fn>};
  pluginName: string;
} {
  const id = `widget-${pluginName}:1`;
  const frame = document.createElement('div');
  const mount = document.createElement('div');
  const handle = {getMounted: vi.fn(() => instance === undefined ? null : {instance})};
  const controller = {id, frame, mount, handle, pluginName};

  controllers.set(id, controller);

  return controller;
}

/** What the real controller does with a placement: attach its frame before the plugin would mount. */
function ensureAttaching(controller: ReturnType<typeof createController>): void {
  ensureTileController.mockImplementation((...args: unknown[]) => {
    (args[6] as TilePlacement | undefined)?.attach(controller.frame);

    return controller;
  });
}

describe('grid-dashboard-setup', () => {
  beforeEach(() => {
    controllers.clear();
    vi.mocked(pluginRegistry).get.mockReset();
    replacePluginLoadStates([]);
    setPluginLoadListOutcome('pending');
    vi.mocked(getNextInstanceId).mockReset();
    vi.mocked(getNextInstanceId).mockReturnValue('traffic:1');
    ensureTileController.mockReset();
    setWidgetTileGridSize.mockReset();
    notifyWidgetTileResized.mockReset();
    ensureTileController.mockImplementation(
      (
        _services: unknown,
        _registry: unknown,
        pluginName: string,
        _id: string,
        _remove: unknown,
        _css: unknown,
        placement?: TilePlacement,
      ) => {
        const controller = controllers.get(`widget-${pluginName}:1`) ?? createController(pluginName);

        placement?.attach(controller.frame);

        return controller;
      },
    );
    getTileController.mockReset();
    getTileController.mockImplementation((id: string) => controllers.get(id));
  });

  afterEach(() => {
    replacePluginLoadStates([]);
    setPluginLoadListOutcome('pending');
    vi.clearAllMocks();

    document.body.innerHTML = '';
  });

  it('ignores an unknown plugin', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);

    const {grid, addWidget} = createFakeGrid();

    expect(
      addWidgetTile(pluginContextServices, hostServices.pluginStylesheets, pluginRegistry, grid, 'missing', vi.fn()),
    )
      .toBeNull();
    expect(addWidget).not.toHaveBeenCalled();
  });

  it('ignores a page plugin', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(pagePlugin('settings-plugin'));

    const {grid, addWidget} = createFakeGrid();

    expect(addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'settings-plugin',
      vi.fn(),
    )).toBeNull();
    expect(addWidget).not.toHaveBeenCalled();
  });

  it('adds a page plugin tile using the widget block size', () => {
    const plugin = pagePlugin('backup', {size: {w: 3, h: 2, minW: 2, minH: 2}});

    vi.mocked(pluginRegistry).get.mockReturnValue(plugin);
    vi.mocked(getNextInstanceId).mockReturnValue('backup:1');

    const {grid, added} = createFakeGrid();
    const controller = createController('backup');

    ensureAttaching(controller);

    expect(addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'backup',
      vi.fn(),
    )).toBe('widget-backup:1');
    expect(added[0]).toEqual({
      id: 'widget-backup:1',
      x: undefined,
      y: undefined,
      w: 3,
      h: 2,
      minW: 2,
      minH: 2,
    });
    expect(ensureTileController).toHaveBeenCalledWith(
      pluginContextServices,
      pluginRegistry,
      'backup',
      'backup:1',
      expect.any(Function),
      hostServices.pluginStylesheets,
      {layout: 'grid', grid: {w: 3, h: 2}, attach: expect.any(Function)},
    );
  });

  it('restores a disabled page tile placeholder at its saved geometry', () => {
    const entry = pagePlugin('backup', {size: {w: 3, h: 2, minW: 2, minH: 2}}).entry;

    replacePluginLoadStates([entry]);
    setPluginLoadState('backup', 'not-runnable');
    setPluginLoadListOutcome('ok');
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);

    const {grid, added} = createFakeGrid();
    const controller = createController('backup');

    ensureAttaching(controller);

    expect(addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'backup',
      vi.fn(),
      {x: 7, y: 4, w: 3, h: 2, instanceId: 'backup:1'},
    )).toBe('widget-backup:1');
    expect(added[0]).toEqual({id: 'widget-backup:1', x: 7, y: 4, w: 3, h: 2});
  });

  it('forwards geometry, attaches the shared frame, and reinitializes drag handling', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic'));

    const {grid, added, prepareDragDrop} = createFakeGrid();
    const controller = createController('traffic');

    ensureAttaching(controller);

    const id = addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'traffic',
      vi.fn(),
      {
        x: 1,
        y: 2,
        w: 6,
        h: 5,
        instanceId: 'traffic:1',
      },
    );

    expect(id).toBe('widget-traffic:1');
    expect(added[0]).toEqual({
      id: 'widget-traffic:1',
      x: 1,
      y: 2,
      w: 6,
      h: 5,
      minW: 2,
      minH: 2,
    });
    expect(document.querySelector('.grid-stack-item-content')?.contains(controller.frame)).toBe(true);
    expect(controller.fitHeightHandler).toEqual(expect.any(Function));
    expect(prepareDragDrop).toHaveBeenCalledWith(expect.anything(), true);
    expect(setWidgetTileGridSize).toHaveBeenCalledWith(controller.id, {w: 6, h: 5});
  });

  it('restores a failed plugin placeholder with exact geometry and no manifest minimums', () => {
    replacePluginLoadStates([widgetPlugin('traffic').entry]);
    setPluginLoadState('traffic', 'failed');
    vi.mocked(pluginRegistry).get.mockReturnValue(undefined);

    const {grid, added} = createFakeGrid();
    const controller = createController('traffic');

    ensureAttaching(controller);

    const id = addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'traffic',
      vi.fn(),
      {
        x: 10,
        y: 5,
        w: 2,
        h: 1,
        instanceId: 'traffic:1',
      },
    );

    expect(id).toBe('widget-traffic:1');
    expect(added[0]).toEqual({id: 'widget-traffic:1', x: 10, y: 5, w: 2, h: 1});
  });

  it('uses manifest defaults and allocates a new instance for a new tile', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic'));

    const {grid, added} = createFakeGrid();

    ensureAttaching(createController('traffic'));

    expect(addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'traffic',
      vi.fn(),
    )).toBe('widget-traffic:1');
    expect(added[0]).toEqual({
      id: 'widget-traffic:1',
      x: undefined,
      y: undefined,
      w: 4,
      h: 3,
      minW: 2,
      minH: 2,
    });
    expect(getNextInstanceId).toHaveBeenCalledWith('traffic');
  });

  it('returns null and rolls back when GridStack has no content element', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic'));

    const {grid, removeWidget} = createFakeGrid(false);

    ensureAttaching(createController('traffic'));

    expect(addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'traffic',
      vi.fn(),
    )).toBeNull();
    expect(removeWidget).toHaveBeenCalledWith(expect.anything(), true, false);
    expect(ensureTileController).not.toHaveBeenCalled();
  });

  it('rolls back the grid item without a removal event when no controller is made', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic'));
    ensureTileController.mockReturnValue(null);

    const {grid, removeWidget} = createFakeGrid();

    expect(addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'traffic',
      vi.fn(),
    )).toBeNull();
    expect(removeWidget).toHaveBeenCalledWith(expect.anything(), true, false);
  });

  it('reuses an existing controller when restoring a tile', () => {
    vi.mocked(pluginRegistry).get.mockReturnValue(widgetPlugin('traffic'));

    const {grid} = createFakeGrid();
    const controller = createController('traffic');

    ensureAttaching(controller);

    const position: RestoredTilePosition = {x: 1, y: 2, w: 4, h: 3, instanceId: 'traffic:1'};

    addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'traffic',
      vi.fn(),
      position,
    );
    addWidgetTile(
      pluginContextServices,
      hostServices.pluginStylesheets,
      pluginRegistry,
      grid,
      'traffic',
      vi.fn(),
      position,
    );

    expect(ensureTileController).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll('.grid-stack-item-content')).toHaveLength(2);
    expect(document.querySelectorAll('.grid-stack-item-content')[1]?.contains(controller.frame)).toBe(true);
  });

  it('forwards GridStack resize dimensions to the tile controller', () => {
    resizeWidgetTile('widget-traffic:1', {w: 6, h: 4});

    expect(notifyWidgetTileResized).toHaveBeenCalledWith('widget-traffic:1', {w: 6, h: 4});
  });
});
