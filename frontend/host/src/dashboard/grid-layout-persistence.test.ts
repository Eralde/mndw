// @vitest-environment happy-dom
/* eslint id-blacklist: 0 */
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
  type DashboardLayout,
  type PersistedGridTile,
  compareTileIds,
  loadDashboardLayout,
  parseWidgetTileId,
  placeTileBelowLayout,
  saveDashboardLayout,
} from './grid-layout-persistence.js';

const GRID_LAYOUT_KEY = 'mndw:dashboard:grid-layout';

const widgetSize = (pluginName: string) => {
  if (pluginName === 'weather') {
    return {w: 4, h: 3, minW: 3, minH: 2};
  }

  if (pluginName === 'clock') {
    return {w: 2, h: 1};
  }

  if (pluginName === 'temperature-widget') {
    return {w: 6, h: 4, minW: 4, minH: 4};
  }

  return undefined;
};

const renamedPluginEntries = [{name: 'temperature-widget', renamedFrom: ['cpu-temp-widget']}];

const loadWithRenamedPlugin = (listOutcome: 'pending' | 'ok' | 'failed' = 'ok') => {
  return loadDashboardLayout(
    widgetSize,
    {
      listOutcome,
      getPlugin: () => undefined,
      entries: renamedPluginEntries,
    },
  );
};

describe('grid layout persistence', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it.each([
    ['widget-weather:1', {pluginName: 'weather', counter: 1}],
    ['widget-weather-forecast:42', {pluginName: 'weather-forecast', counter: 42}],
    ['widget-weather:01', null],
    ['widget-weather:0', null],
    ['widget-weather:-1', null],
    ['widget-weather:1.5', null],
    [`widget-weather:${Number.MAX_SAFE_INTEGER + 1}`, null],
    ['widget-:1', null],
    ['weather:1', null],
  ])('parses valid widget tile IDs and rejects aliases', (tileId, expected) => {
    expect(parseWidgetTileId(tileId)).toEqual(expected);
  });
});

describe('dashboard layout', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('orders tile ids by plugin name then numeric counter', () => {
    expect(compareTileIds('widget-a:2', 'widget-a:10')).toBeLessThan(0);
    expect(compareTileIds('widget-b:1', 'widget-a:9')).toBeGreaterThan(0);
    expect(compareTileIds('widget-a:3', 'widget-a:3')).toBe(0);
  });

  it('derives mobileOrder by y, x, then id when the new object has no order', () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [
          {id: 'widget-clock:1', x: 4, y: 0, w: 2, h: 1},
          {id: 'widget-weather:1', x: 0, y: 2, w: 4, h: 3},
          {id: 'widget-clock:10', x: 4, y: 4, w: 2, h: 1},
          {id: 'widget-clock:2', x: 4, y: 4, w: 2, h: 1},
        ],
      }),
    );

    const layout = loadDashboardLayout(widgetSize);

    expect(layout?.tiles).toHaveLength(4);
    expect(layout?.mobileOrder).toEqual([
      'widget-clock:1',
      'widget-weather:1',
      'widget-clock:2',
      'widget-clock:10',
    ]);
  });

  it('loads the new object and preserves its mobileOrder over derived order', () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [
          {id: 'widget-clock:1', x: 0, y: 0, w: 2, h: 1},
          {id: 'widget-weather:1', x: 0, y: 2, w: 4, h: 3},
        ],
        mobileOrder: ['widget-weather:1', 'widget-clock:1'],
      }),
    );

    expect(loadDashboardLayout(widgetSize)?.mobileOrder)
      .toEqual(['widget-weather:1', 'widget-clock:1']);
  });

  it('migrates the old layout and plugin storage, keeps old keys, and writes its marker last', () => {
    const oldInstanceKey = 'mndw:plugin:cpu-temp-widget:instance:cpu-temp-widget:1:hidden-series';
    const oldSharedKey = 'mndw:plugin:cpu-temp-widget:shared:display-mode';
    const setItem = vi.spyOn(localStorage, 'setItem');

    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [{id: 'widget-cpu-temp-widget:1', x: 2, y: 3, w: 6, h: 4}],
        mobileOrder: ['widget-cpu-temp-widget:1'],
      }),
    );
    localStorage.setItem(oldInstanceKey, '["cpu","wifi24"]');
    localStorage.setItem(oldSharedKey, 'compact');
    localStorage.setItem('mndw:plugin:cpu-temp-widget:counter', '1');
    setItem.mockClear();

    const layout = loadWithRenamedPlugin();

    expect(layout).toEqual({
      tiles: [{id: 'widget-temperature-widget:1', x: 2, y: 3, w: 6, h: 4}],
      mobileOrder: ['widget-temperature-widget:1'],
    });
    expect(localStorage.getItem('mndw:plugin:temperature-widget:instance:temperature-widget:1:hidden-series'))
      .toBe('["cpu","wifi24"]');
    expect(localStorage.getItem('mndw:plugin:temperature-widget:shared:display-mode')).toBe('compact');
    expect(localStorage.getItem('mndw:plugin:temperature-widget:counter')).toBe('1');
    expect(localStorage.getItem(oldInstanceKey)).toBe('["cpu","wifi24"]');
    expect(localStorage.getItem(oldSharedKey)).toBe('compact');
    expect(setItem.mock.calls.at(-1)?.[0])
      .toBe('mndw:migration:plugin-rename:cpu-temp-widget:temperature-widget');
  });

  it('does not change storage on a second rename migration run', () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [{id: 'widget-cpu-temp-widget:1', x: 0, y: 0, w: 6, h: 4}],
        mobileOrder: ['widget-cpu-temp-widget:1'],
      }),
    );

    loadWithRenamedPlugin();

    const snapshot = Array.from(
      {length: localStorage.length},
      (_, index) => {
        const key = localStorage.key(index) ?? '';

        return [key, localStorage.getItem(key)];
      },
    ).sort(([left], [right]) => String(left).localeCompare(String(right)));
    const setItem = vi.spyOn(localStorage, 'setItem');

    loadWithRenamedPlugin();

    const after = Array.from(
      {length: localStorage.length},
      (_, index) => {
        const key = localStorage.key(index) ?? '';

        return [key, localStorage.getItem(key)];
      },
    ).sort(([left], [right]) => String(left).localeCompare(String(right)));

    expect(after).toEqual(snapshot);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('keeps new-name tiles and moves colliding old instances to a fresh counter', () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [
          {id: 'widget-cpu-temp-widget:1', x: 0, y: 0, w: 6, h: 4},
          {id: 'widget-temperature-widget:1', x: 6, y: 0, w: 6, h: 4},
        ],
        mobileOrder: ['widget-temperature-widget:1', 'widget-cpu-temp-widget:1'],
      }),
    );
    localStorage.setItem('mndw:plugin:cpu-temp-widget:instance:cpu-temp-widget:1:hidden-series', '["cpu"]');
    localStorage.setItem('mndw:plugin:temperature-widget:instance:temperature-widget:1:hidden-series', '["wifi5"]');
    localStorage.setItem('mndw:plugin:cpu-temp-widget:shared:display-mode', 'old');
    localStorage.setItem('mndw:plugin:temperature-widget:shared:display-mode', 'new');

    const layout = loadWithRenamedPlugin();

    expect(layout).toEqual({
      tiles: [
        {id: 'widget-temperature-widget:2', x: 0, y: 0, w: 6, h: 4},
        {id: 'widget-temperature-widget:1', x: 6, y: 0, w: 6, h: 4},
      ],
      mobileOrder: ['widget-temperature-widget:1', 'widget-temperature-widget:2'],
    });
    expect(localStorage.getItem('mndw:plugin:temperature-widget:instance:temperature-widget:2:hidden-series'))
      .toBe('["cpu"]');
    expect(localStorage.getItem('mndw:plugin:temperature-widget:instance:temperature-widget:1:hidden-series'))
      .toBe('["wifi5"]');
    expect(localStorage.getItem('mndw:plugin:temperature-widget:shared:display-mode')).toBe('new');
    expect(localStorage.getItem('mndw:plugin:temperature-widget:counter')).toBe('2');
  });

  it('keeps migrated mobile order when it differs from desktop order', () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [
          {id: 'widget-clock:1', x: 0, y: 0, w: 2, h: 1},
          {id: 'widget-cpu-temp-widget:1', x: 0, y: 4, w: 6, h: 4},
        ],
        mobileOrder: ['widget-cpu-temp-widget:1', 'widget-clock:1'],
      }),
    );

    const layout = loadWithRenamedPlugin();
    const stored = JSON.parse(localStorage.getItem(GRID_LAYOUT_KEY) ?? '{}') as {mobileOrder?: unknown};

    expect(layout?.tiles.map((tile) => tile.id)).toEqual(['widget-clock:1', 'widget-temperature-widget:1']);
    expect(layout?.mobileOrder).toEqual(['widget-temperature-widget:1', 'widget-clock:1']);
    expect(stored.mobileOrder).toEqual(['widget-temperature-widget:1', 'widget-clock:1']);
  });

  it('loads the old layout without a marker when a storage write fails mid-migration', () => {
    const oldInstanceKey = 'mndw:plugin:cpu-temp-widget:instance:cpu-temp-widget:1:hidden-series';
    const newInstanceKey = 'mndw:plugin:temperature-widget:instance:temperature-widget:1:hidden-series';
    const newCounterKey = 'mndw:plugin:temperature-widget:counter';
    const markerKey = 'mndw:migration:plugin-rename:cpu-temp-widget:temperature-widget';

    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [{id: 'widget-cpu-temp-widget:1', x: 1, y: 2, w: 6, h: 4}],
        mobileOrder: ['widget-cpu-temp-widget:1'],
      }),
    );
    localStorage.setItem(oldInstanceKey, '["cpu"]');

    const originalSetItem = localStorage.setItem.bind(localStorage);
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === newCounterKey) {
        throw new DOMException('storage quota exceeded', 'QuotaExceededError');
      }

      originalSetItem(key, value);
    });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const firstLayout = loadWithRenamedPlugin();

    expect(firstLayout?.tiles).toEqual([{id: 'widget-cpu-temp-widget:1', x: 1, y: 2, w: 6, h: 4}]);
    expect(localStorage.getItem(newInstanceKey)).toBe('["cpu"]');
    expect(localStorage.getItem(markerKey)).toBeNull();

    setItem.mockRestore();
    consoleError.mockRestore();

    const retryLayout = loadWithRenamedPlugin();

    expect(retryLayout?.tiles).toEqual([{id: 'widget-temperature-widget:1', x: 1, y: 2, w: 6, h: 4}]);
    expect(retryLayout?.tiles.some((tile) => tile.id === 'widget-temperature-widget:2')).toBe(false);
    expect(localStorage.getItem(markerKey)).toBe('done');
  });

  it('waits for a successful plugin list before migrating or writing a marker', () => {
    const original = JSON.stringify({
      tiles: [{id: 'widget-cpu-temp-widget:1', x: 0, y: 0, w: 6, h: 4}],
      mobileOrder: ['widget-cpu-temp-widget:1'],
    });

    localStorage.setItem(GRID_LAYOUT_KEY, original);

    loadWithRenamedPlugin('failed');

    expect(localStorage.getItem(GRID_LAYOUT_KEY)).toBe(original);
    expect(localStorage.getItem('mndw:migration:plugin-rename:cpu-temp-widget:temperature-widget')).toBeNull();
  });

  it('reconciles mobileOrder: drops stale, duplicate, and non-string ids, appends missing', () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [
          {id: 'widget-clock:1', x: 0, y: 0, w: 2, h: 1},
          {id: 'widget-weather:1', x: 0, y: 2, w: 4, h: 3},
        ],
        mobileOrder: ['widget-gone:1', 'widget-clock:1', 'widget-clock:1', 42],
      }),
    );

    expect(loadDashboardLayout(widgetSize)?.mobileOrder)
      .toEqual(['widget-clock:1', 'widget-weather:1']);
  });

  it.each([
    JSON.stringify({tiles: 'nope', mobileOrder: []}),
    JSON.stringify({version: 2, tiles: [], mobileOrder: []}),
    '{}',
    'null',
    '"layout"',
    '[]',
  ])('clears malformed stored shapes: %s', (stored) => {
    localStorage.setItem(GRID_LAYOUT_KEY, stored);

    expect(loadDashboardLayout(widgetSize)).toBeNull();
    expect(localStorage.getItem(GRID_LAYOUT_KEY)).toBeNull();
  });

  it('warns when malformed JSON is cleared', () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    localStorage.setItem(GRID_LAYOUT_KEY, '{');

    expect(loadDashboardLayout(widgetSize)).toBeNull();
    expect(consoleWarn).toHaveBeenCalledWith(
      '[mndw] Failed to parse dashboard layout, discarding:',
      expect.any(SyntaxError),
    );
  });

  it('warns when a malformed root is cleared', () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    localStorage.setItem(GRID_LAYOUT_KEY, '{}');

    expect(loadDashboardLayout(widgetSize)).toBeNull();
    expect(consoleWarn).toHaveBeenCalledWith('[mndw] Malformed dashboard layout, discarding');
  });

  it('skips invalid tiles and normalizes valid tiles without rewriting storage', () => {
    const storedLayout = {
      tiles: [
        {id: 'widget-weather:1', x: 10, y: 2, w: 1, h: 1, extra: 'discarded'},
        {id: 'widget-weather:1', x: 0, y: 0, w: 4, h: 3},
        {id: 'not-a-widget', x: 0, y: 0, w: 4, h: 3},
        {id: 'widget-clock:1', x: 1.5, y: 0, w: 2, h: 1},
        {id: 'widget-clock:2', x: -1, y: 0, w: 2, h: 1},
        {id: 'widget-clock:3', x: 0, y: 0, w: 0, h: 1},
        {id: 'widget-missing:1', x: 0, y: 0, w: 2, h: 1},
        {id: 'widget-clock:4', x: 11, y: 3, w: 4, h: 0},
      ],
    };
    const serialized = JSON.stringify(storedLayout);

    localStorage.setItem(GRID_LAYOUT_KEY, serialized);

    const setItem = vi.spyOn(localStorage, 'setItem');

    expect(loadDashboardLayout(widgetSize)).toEqual({
      tiles: [{id: 'widget-weather:1', x: 9, y: 2, w: 3, h: 2}],
      mobileOrder: ['widget-weather:1'],
    });
    expect(localStorage.getItem(GRID_LAYOUT_KEY)).toBe(serialized);
    expect(setItem).not.toHaveBeenCalled();
  });

  it('keeps failed runnable tiles at their stored dimensions for placeholders', () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [{id: 'widget-weather:1', x: 10, y: 2, w: 2, h: 1}],
        mobileOrder: ['widget-weather:1'],
      }),
    );

    const layout = loadDashboardLayout(
      widgetSize,
      {
        listOutcome: 'ok',
        getPlugin: (name) =>
          name === 'weather'
            ? {runnable: true, status: 'failed', type: 'widget', version: '1.0.0', label: 'weather',
              size: {w: 4, h: 3, minW: 3, minH: 2}}
            : undefined,
      },
    );

    expect(layout).toEqual({
      tiles: [{id: 'widget-weather:1', x: 10, y: 2, w: 2, h: 1}],
      mobileOrder: ['widget-weather:1'],
    });
  });

  it('restores a page tile from its page load state and preserves its saved geometry', () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [{id: 'widget-backup:3', x: 7, y: 4, w: 3, h: 2}],
        mobileOrder: ['widget-backup:3'],
      }),
    );

    const layout = loadDashboardLayout(
      () => undefined,
      {
        listOutcome: 'ok',
        getPlugin: (name) =>
          name === 'backup'
            ? {
              runnable: true,
              status: 'loaded',
              type: 'page',
              version: '1.0.0',
              label: 'Backup',
              size: {w: 3, h: 2, minW: 2, minH: 2},
              route: '/backup',
            }
            : undefined,
      },
    );

    expect(layout).toEqual({
      tiles: [{id: 'widget-backup:3', x: 7, y: 4, w: 3, h: 2}],
      mobileOrder: ['widget-backup:3'],
    });
  });

  it('preserves dormant tiles and their mobile positions alongside visible tiles', () => {
    const stored = {
      tiles: [
        {id: 'widget-weather:1', x: 0, y: 0, w: 4, h: 3},
        {id: 'widget-clock:7', x: 5, y: 2, w: 2, h: 1},
      ],
      mobileOrder: ['widget-clock:7', 'widget-weather:1'],
    };

    localStorage.setItem(GRID_LAYOUT_KEY, JSON.stringify(stored));

    const resolvePlugin = (name: string) =>
      name === 'clock'
        ? {runnable: false, status: 'not-runnable' as const, type: 'widget' as const, version: '1.0.0', label: 'clock',
          size: {w: 2, h: 1}}
        : name === 'weather'
        ? {runnable: true, status: 'loaded' as const, type: 'widget' as const, version: '1.0.0', label: 'weather',
          size: {w: 4, h: 3}}
        : undefined;
    const layout = loadDashboardLayout(widgetSize, {listOutcome: 'ok', getPlugin: resolvePlugin});

    expect(layout).toEqual(stored);

    const dormantTile = layout?.tiles.find((tile) => tile.id === 'widget-clock:7');

    if (dormantTile === undefined) {
      throw new Error('expected dormant tile to remain in the layout');
    }

    saveDashboardLayout({
      tiles: [
        {id: 'widget-weather:1', x: 1, y: 0, w: 4, h: 3},
        dormantTile,
      ],
      mobileOrder: layout?.mobileOrder ?? [],
    });

    expect(JSON.parse(localStorage.getItem(GRID_LAYOUT_KEY) ?? '')).toEqual({
      tiles: [
        {id: 'widget-weather:1', x: 1, y: 0, w: 4, h: 3},
        {id: 'widget-clock:7', x: 5, y: 2, w: 2, h: 1},
      ],
      mobileOrder: ['widget-clock:7', 'widget-weather:1'],
    });
  });

  it('preserves removed plugin tiles and their saved geometry after a successful list', () => {
    const stored = {
      tiles: [
        {id: 'widget-weather:1', x: 0, y: 0, w: 4, h: 3},
        {id: 'widget-gone:2', x: 0, y: 3, w: 4, h: 3},
      ],
      mobileOrder: ['widget-gone:2', 'widget-weather:1'],
    };
    const serialized = JSON.stringify(stored);

    localStorage.setItem(GRID_LAYOUT_KEY, serialized);

    expect(loadDashboardLayout(
      widgetSize,
      {
        listOutcome: 'ok',
        getPlugin: (name) =>
          name === 'weather'
            ? {runnable: true, status: 'loaded', type: 'widget', version: '1.0.0', label: 'weather', size: {w: 4, h: 3}}
            : undefined,
      },
    )).toEqual({
      tiles: stored.tiles,
      mobileOrder: stored.mobileOrder,
    });
    expect(localStorage.getItem(GRID_LAYOUT_KEY)).toBe(serialized);
  });

  it('returns stored layout unchanged while the plugin list failed', () => {
    const stored = {
      tiles: [{id: 'widget-missing:1', x: 8, y: 4, w: 2, h: 1}],
      mobileOrder: ['widget-missing:1'],
    };
    const serialized = JSON.stringify(stored);

    localStorage.setItem(GRID_LAYOUT_KEY, serialized);

    const getPlugin = vi.fn();

    expect(loadDashboardLayout(widgetSize, {listOutcome: 'failed', getPlugin})).toEqual(stored);
    expect(getPlugin).not.toHaveBeenCalled();
    expect(localStorage.getItem(GRID_LAYOUT_KEY)).toBe(serialized);
  });

  it('clamps restored dimensions to plugin minimums and the twelve-column grid', () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [
          {id: 'widget-weather:1', x: 11, y: 0, w: 20, h: 1},
          {id: 'widget-clock:1', x: 10, y: 1, w: 3, h: 1},
        ],
      }),
    );

    expect(loadDashboardLayout(widgetSize)).toEqual({
      tiles: [
        {id: 'widget-weather:1', x: 0, y: 0, w: 12, h: 2},
        {id: 'widget-clock:1', x: 9, y: 1, w: 3, h: 1},
      ],
      mobileOrder: ['widget-weather:1', 'widget-clock:1'],
    });
  });

  it('skips tiles with negative or fractional row positions', () => {
    localStorage.setItem(
      GRID_LAYOUT_KEY,
      JSON.stringify({
        tiles: [
          {id: 'widget-weather:1', x: 0, y: -1, w: 4, h: 3},
          {id: 'widget-weather:2', x: 0, y: 1.5, w: 4, h: 3},
          {id: 'widget-weather:3', x: 0, y: 1, w: 4, h: 3},
        ],
      }),
    );

    expect(loadDashboardLayout(widgetSize)).toEqual({
      tiles: [{id: 'widget-weather:3', x: 0, y: 1, w: 4, h: 3}],
      mobileOrder: ['widget-weather:3'],
    });
  });

  it('saves the new object with only persisted fields', () => {
    const layout: DashboardLayout = {
      tiles: [{id: 'widget-weather:1', x: 1, y: 2, w: 4, h: 3}],
      mobileOrder: ['widget-weather:1'],
    };
    const tileWithRuntimeState = {...layout.tiles[0], content: 'runtime state'};

    expect(saveDashboardLayout({
      ...layout,
      tiles: [tileWithRuntimeState as PersistedGridTile],
    })).toBe(true);

    expect(JSON.parse(localStorage.getItem(GRID_LAYOUT_KEY) ?? '')).toEqual(layout);
  });

  it('places a mobile-added tile below the existing desktop layout', () => {
    const tiles: PersistedGridTile[] = [
      {id: 'widget-clock:1', x: 0, y: 0, w: 2, h: 1},
      {id: 'widget-weather:1', x: 4, y: 1, w: 4, h: 3},
    ];

    expect(placeTileBelowLayout(tiles, {w: 4, h: 3, minW: 3, minH: 2}))
      .toEqual({x: 0, y: 4, w: 4, h: 3});
    expect(placeTileBelowLayout([], {w: 2, h: 1})).toEqual({x: 0, y: 0, w: 2, h: 1});
  });

  it('logs storage failures', () => {
    const error = new Error('storage denied');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.spyOn(localStorage, 'getItem').mockImplementation(() => {
      throw error;
    });

    expect(loadDashboardLayout(widgetSize)).toBeNull();
    expect(consoleError).toHaveBeenCalledWith('[mndw] Failed to load dashboard layout:', error);

    vi.restoreAllMocks();

    const saveError = new Error('save denied');
    const saveConsoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw saveError;
    });

    expect(saveDashboardLayout({
      tiles: [{id: 'widget-weather:1', x: 0, y: 0, w: 4, h: 3}],
      mobileOrder: ['widget-weather:1'],
    })).toBe(false);
    expect(saveConsoleError).toHaveBeenCalledWith('[mndw] Failed to save dashboard layout:', saveError);
  });
});
