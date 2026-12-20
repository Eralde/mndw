import {describe, expect, it} from 'vitest';
import type {PageListEntry, WidgetListEntry} from './plugin-types.js';
import type {PluginLoadState} from './plugin-load-state.svelte.js';
import {hasTile, tileSizeOf} from './plugin-surfaces.js';

const widgetSize = {w: 3, h: 2, minW: 2, minH: 2};

const widgetEntry: WidgetListEntry = {
  name: 'widget',
  type: 'widget',
  version: '1.0.0',
  label: 'Widget',
  entry: 'index.js',
  source: 'builtin',
  approval: 'approved',
  enabled: true,
  size: widgetSize,
  backend: {routes: {}},
};

const pageEntry: PageListEntry = {
  name: 'page',
  type: 'page',
  version: '1.0.0',
  label: 'Page',
  entry: 'index.js',
  source: 'builtin',
  approval: 'approved',
  enabled: true,
  route: '/page',
  backend: {routes: {}},
};

function loadState(type: PluginLoadState['type'], size?: PluginLoadState['size']): PluginLoadState {
  return {
    runnable: true,
    status: 'loaded',
    type,
    version: '1.0.0',
    label: 'Plugin',
    ...(size === undefined ? {} : {size}),
  };
}

describe('plugin surfaces', () => {
  it('gets tile size from widget and page list entries', () => {
    const pageWithTile: PageListEntry = {...pageEntry, widget: {size: widgetSize}};

    expect(tileSizeOf(widgetEntry)).toEqual(widgetSize);
    expect(tileSizeOf(pageWithTile)).toEqual(widgetSize);
    expect(tileSizeOf(pageEntry)).toBeUndefined();
    expect(hasTile(widgetEntry)).toBe(true);
    expect(hasTile(pageWithTile)).toBe(true);
    expect(hasTile(pageEntry)).toBe(false);
  });

  it('gets tile size from load states', () => {
    const widgetState = loadState('widget', widgetSize);
    const pageWithTileState = loadState('page', widgetSize);
    const pageState = loadState('page');

    expect(tileSizeOf(widgetState)).toEqual(widgetSize);
    expect(tileSizeOf(pageWithTileState)).toEqual(widgetSize);
    expect(tileSizeOf(pageState)).toBeUndefined();
    expect(hasTile(widgetState)).toBe(true);
    expect(hasTile(pageWithTileState)).toBe(true);
    expect(hasTile(pageState)).toBe(false);
  });
});
