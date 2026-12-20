import {afterEach, describe, expect, it} from 'vitest';
import type {PageListEntry} from './plugin-types.js';
import {getPluginLoadState, replacePluginLoadStates} from './plugin-load-state.svelte.js';

const pageEntry: PageListEntry = {
  name: 'page-tile',
  type: 'page',
  version: '1.0.0',
  label: 'Page Tile',
  entry: 'index.js',
  source: 'builtin',
  approval: 'approved',
  enabled: true,
  route: '/page-tile',
  widget: {size: {w: 3, h: 2, minW: 2, minH: 2}},
  backend: {routes: {}},
};

describe('plugin load state', () => {
  afterEach(() => {
    replacePluginLoadStates([]);
  });

  it('keeps tile size for a page entry that declares a tile', () => {
    replacePluginLoadStates([pageEntry]);

    expect(getPluginLoadState('page-tile')).toMatchObject({
      type: 'page',
      route: '/page-tile',
      size: {w: 3, h: 2, minW: 2, minH: 2},
    });
  });
});
