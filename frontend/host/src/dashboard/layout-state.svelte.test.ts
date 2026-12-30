// @vitest-environment happy-dom
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {PageListEntry, WidgetListEntry} from '../runtime/plugin-types.js';
import {
  replacePluginLoadStates,
  setPluginLoadListOutcome,
  setPluginLoadState,
} from '../runtime/plugin-load-state.svelte.js';
import {loadDashboardLayout, saveDashboardLayout} from './grid-layout-persistence.js';
import {createLayoutState} from './layout-state.svelte.js';

vi.mock('./grid-layout-persistence.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('./grid-layout-persistence.js')>(),
  loadDashboardLayout: vi.fn(),
  saveDashboardLayout: vi.fn(() => true),
}));

vi.mock('./widget-counter.js', () => ({
  getNextInstanceId: vi.fn(),
  raiseInstanceCounter: vi.fn(),
}));

const base = {
  version: '1.0.0',
  entry: 'index.js',
  source: 'builtin',
  approval: 'approved',
  enabled: true,
  backend: {routes: {}},
} as const;
const clock: WidgetListEntry = {...base, name: 'clock', label: 'clock', type: 'widget', size: {w: 4, h: 3}};
const settingsOnly: PageListEntry = {...base, name: 'pg', label: 'pg', type: 'page', route: '/pg'};

describe('layout state phone order', () => {
  beforeEach(() => {
    replacePluginLoadStates([clock, settingsOnly]);
    setPluginLoadState('clock', 'loaded');
    setPluginLoadState('pg', 'loaded');
    setPluginLoadListOutcome('ok');
    vi.mocked(saveDashboardLayout).mockClear();
    vi.mocked(loadDashboardLayout).mockReturnValue({
      tiles: [
        {id: 'widget-clock:1', x: 0, y: 0, w: 2, h: 1},
        {id: 'widget-pg:1', x: 2, y: 0, w: 2, h: 1},
        {id: 'widget-clock:2', x: 4, y: 0, w: 2, h: 1},
      ],
      mobileOrder: ['widget-clock:1', 'widget-pg:1', 'widget-clock:2'],
    });
  });

  it('reorders the visible tiles around the slot of one that is hidden', () => {
    const layout = createLayoutState({get: () => undefined}, {show: vi.fn(), dismissKey: vi.fn()});

    expect(layout.visibleMobileOrder).toEqual(['widget-clock:1', 'widget-clock:2']);

    layout.commitMobileOrder(['widget-clock:2', 'widget-clock:1']);

    expect(saveDashboardLayout).toHaveBeenCalledWith({
      tiles: expect.any(Array),
      mobileOrder: ['widget-clock:2', 'widget-pg:1', 'widget-clock:1'],
    });
  });

  it('appends a committed id the order did not have yet, once', () => {
    const layout = createLayoutState({get: () => undefined}, {show: vi.fn(), dismissKey: vi.fn()});

    layout.commitMobileOrder(['widget-clock:2', 'widget-clock:1', 'widget-clock:3', 'widget-clock:3']);

    expect(saveDashboardLayout).toHaveBeenCalledWith({
      tiles: expect.any(Array),
      mobileOrder: ['widget-clock:2', 'widget-pg:1', 'widget-clock:1', 'widget-clock:3'],
    });
  });
});
