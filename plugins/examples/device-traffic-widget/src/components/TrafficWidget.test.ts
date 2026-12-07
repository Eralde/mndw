// @vitest-environment happy-dom
import {flushSync, mount, settled, unmount} from 'svelte';
import type {PluginContext, PluginStorage, RciQuery} from '@mndw/sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';
import {of} from 'rxjs';
import TrafficWidget from './TrafficWidget.svelte';

let app: ReturnType<typeof mount> | null = null;
let host: HTMLElement;
const pluginContexts: Array<{unmount(): void}> = [];

function storageWithSelectedDevice(): PluginStorage & {
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
  delete: ReturnType<typeof vi.fn>;
} {
  return {
    get: vi.fn((key: string) => Promise.resolve(key === 'selected-mac' ? 'AA' : '2')),
    set: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    keys: vi.fn().mockResolvedValue([]),
  } as unknown as PluginStorage & {
    get: ReturnType<typeof vi.fn>;
    set: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
}

async function flush(): Promise<void> {
  await settled();
  flushSync();
  await Promise.resolve();
  await settled();
  flushSync();
}

afterEach(() => {
  if (app !== null) {
    void unmount(app);
    app = null;
  }

  for (const fixture of pluginContexts) {
    fixture.unmount();
  }

  pluginContexts.length = 0;
  host?.remove();
});

describe('TrafficWidget shared controls', () => {
  it('uses segmented controls and button for detail and settings actions', async () => {
    const queue = vi.fn((query: RciQuery) => {
      if (query.path === 'show.device-list') {
        return of({host: [{mac: 'AA', name: 'Router', hostname: 'router', active: true}]});
      }

      if (query.path === 'show.clock.date') {
        return of({year: 2026, month: 8, day: 1, hour: 12, min: 0, sec: 0, msec: 0});
      }

      if (query.path === 'show.ip.hotspot.chart') {
        const attribute = (query.data as {attributes?: string} | undefined)?.attributes;

        return of({bar: [{
          mac: 'AA',
          bars: [{
            attribute,
            data: attribute === 'sumspeed'
              ? [{t: 10, v: 100}, {t: 20, v: 200}]
              : attribute === 'txspeed'
              ? [{t: 10, v: 300}]
              : [{t: 10, v: 150}],
          }],
        }]});
      }

      return of({bar: []});
    });
    const storage = storageWithSelectedDevice();
    const openSettings = vi.fn();
    const i18n = createTestI18n(enCatalog);
    const fixture = createTestPluginContext({
      device: {rci: {queue: queue as never}},
      storage: {instance: storage},
      i18n,
    });
    const ctx = {
      ...fixture.context,
      overlay: {...fixture.context.overlay, open: openSettings},
    } as unknown as PluginContext;

    pluginContexts.push(fixture);

    host = document.createElement('div');
    document.body.append(host);
    app = mount(TrafficWidget, {target: host, props: {ctx}});
    await flush();

    await vi.waitFor(() => expect(host.querySelector('mndw-segmented')).not.toBeNull());

    const chart = host.querySelector('mndw-bar-chart') as
      | (HTMLElement & {
        points?: Array<{time: number; value: number}>;
        valueLabel?: string;
        valueFormatter?: (value: number) => string;
        valueDomain?: {min: number; max: number};
      })
      | null;

    expect(chart).not.toBeNull();
    expect(chart?.points?.map((point) => point.value)).toEqual([100, 200]);
    expect(chart?.getAttribute('aria-label')).toBe('Device traffic history');
    expect(chart?.valueLabel).toBe('Values');
    expect(chart?.valueFormatter?.(1500)).toBe('1.5 Kb/s');
    expect(chart?.valueDomain).toEqual({min: 0, max: 5000});
    expect(host.querySelector('.traffic-summary')?.textContent).toContain('↓ 150 b/s ↑ 300 b/s');

    // The chart redraws its labels only when the property changes, so the switch must hand it a new function.
    const formatterBefore = chart?.valueFormatter;

    i18n.setLocale('ru', ruCatalog);
    flushSync();

    expect(chart?.valueFormatter).not.toBe(formatterBefore);
    expect(chart?.valueFormatter?.(1500)).toBe('1,5 кбит/с');
    expect(host.querySelector('.traffic-summary')?.textContent).toContain('↓ 150 бит/с ↑ 300 бит/с');
    i18n.setLocale('en', enCatalog);
    flushSync();

    expect(host.querySelectorAll('button')).toHaveLength(0);
    expect(host.querySelectorAll('mndw-segment')).toHaveLength(4);
    expect(host.querySelector('mndw-button')).not.toBeNull();

    host.querySelector<HTMLElement>('mndw-button')?.click();
    expect(openSettings).toHaveBeenCalledOnce();

    const segmented = host.querySelector<HTMLElement & {value: string}>('mndw-segmented');

    if (segmented === null) {
      throw new Error('detail segmented control was not rendered');
    }

    segmented.value = '3';
    segmented.dispatchEvent(new Event('change', {bubbles: true}));
    await flush();

    expect(storage.set).toHaveBeenCalledWith('detail', '3');
  });

  it('updates the host tile title when locale changes without drawing an internal title', async () => {
    const i18n = createTestI18n(enCatalog);
    const queue = vi.fn(() => of({host: []}));
    const storage = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn().mockResolvedValue(undefined),
      keys: vi.fn().mockResolvedValue([]),
    } as unknown as PluginStorage;
    const fixture = createTestPluginContext({
      device: {rci: {queue: queue as never}},
      storage: {instance: storage},
      i18n,
    });

    pluginContexts.push(fixture);

    host = document.createElement('div');
    document.body.append(host);
    app = mount(TrafficWidget, {target: host, props: {ctx: fixture.context}});
    await flush();

    expect(fixture.tileTitles.at(-1)).toBe(enCatalog.title);
    expect(host.querySelector('.empty-state__heading')).toBeNull();

    i18n.setLocale('ru', ruCatalog);
    flushSync();

    expect(fixture.tileTitles.at(-1)).toBe(ruCatalog.title);
    expect(host.querySelector('.empty-state__heading')).toBeNull();
  });
});
