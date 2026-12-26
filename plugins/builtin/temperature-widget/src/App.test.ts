// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {type App as VueApp, createApp, nextTick} from 'vue';
import type {PluginStorage, PluginTelemetry, TelemetryGathering} from '@mndw/sdk';
import {type TestPluginContext, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import App from './App.vue';

// One slot of the daemon's history grid.
const REFRESH_MS = 3 * 60_000;

const appSource = readFileSync(join(import.meta.dirname, 'App.vue'), 'utf8');

let host: HTMLElement;
let app: VueApp | null = null;
let fixture: TestPluginContext | null = null;

interface StaleNoticeState {
  tone: string | null;
  liveRole: string | null;
  action: string | null;
}

function staleNoticeState(notice: Element | null | undefined): StaleNoticeState {
  return {
    tone: notice?.getAttribute('tone') ?? null,
    liveRole: notice?.shadowRoot?.querySelector('[part="message"]')?.getAttribute('role') ?? null,
    action: notice?.querySelector('mndw-button')?.getAttribute('slot') ?? null,
  };
}

const supportedSnapshot = (
  start: number,
  end: number,
  options: {gatheringEnabled?: boolean; sessionConfigured?: boolean} = {},
) => {
  return {
    keys: {
      temp: {
        supported: true,
        unit: 'celsius' as const,
        points: [{time: start, value: 50}, {time: end, value: 52}],
        segments: [{data: [{time: start, value: 50}, {time: end, value: 52}]}],
        bands: [],
        valueDomain: {min: 45, max: 55},
      },
    },
    gathering: {enabled: options.gatheringEnabled ?? true},
    sessionConfigured: options.sessionConfigured ?? true,
  };
};

function createGatheringStream(): {
  gathering$: PluginTelemetry['gathering$'];
  emit(enabled: boolean): void;
} {
  const observers = new Set<(value: TelemetryGathering) => void>();
  const source = {
    subscribe: (
      observer: ((value: TelemetryGathering) => void) | {next(value: TelemetryGathering): void},
    ): {unsubscribe(): void} => {
      const listener = typeof observer === 'function' ? observer : (value: TelemetryGathering) => observer.next(value);

      observers.add(listener);

      return {
        unsubscribe: (): void => {
          observers.delete(listener);
        },
      };
    },
    pipe: (..._operators: unknown[]): unknown => source,
  };

  return {
    gathering$: source as unknown as PluginTelemetry['gathering$'],
    emit: (enabled): void => {
      for (const observer of [...observers]) {
        observer({enabled});
      }
    },
  };
}

type Sample = readonly [time: number, value: number | null];

const projectedSeries = (samples: readonly Sample[], options: {supported?: boolean; band?: boolean} = {}) => {
  const points = samples.map(([time, value]) => ({time, value: value ?? Number.NaN}));
  const known = points.filter((point) => Number.isFinite(point.value));

  return {
    supported: options.supported ?? true,
    unit: 'celsius' as const,
    points,
    segments: known.length === 0 ? [] : [{data: known}],
    bands: options.band === true
      ? [{id: 'range-0', data: [{time: 1000, min: 1, max: 2}], color: 'accent' as const}]
      : [],
    valueDomain: {min: Math.min(...known.map((point) => point.value), 0), max: 60},
  };
};

const CURRENT_CLOCK = {state: 'anchored', historyEndMs: 2000, historyCurrent: true, replayPending: false} as const;

const radioSnapshot = (
  keys: Record<string, ReturnType<typeof projectedSeries>>,
  clock: object | undefined = CURRENT_CLOCK,
) => ({keys, clock, gathering: {enabled: true}, sessionConfigured: true});

const allSeries = {
  temp: projectedSeries([[1000, 50], [2000, 52.4]], {band: true}),
  temp_wifi24: projectedSeries([[1000, 40], [2000, 41.6]]),
  temp_wifi5: projectedSeries([[1000, 44], [2000, null]]),
};

const chartOf = (): HTMLElement & {series: {id: string; label: string; color: string}[]; bands: unknown[]} => {
  const chart = host.querySelector('mndw-line-chart');

  if (chart === null) {
    throw new Error('line chart was not rendered');
  }

  return chart as never;
};

const legendTexts = (): string[] => {
  return [...host.querySelectorAll('.legend__item')].map((item) =>
    item.textContent?.replace(/\s+/gu, ' ').trim() ?? ''
  );
};

afterEach(() => {
  app?.unmount();

  app = null;

  fixture?.unmount();

  fixture = null;

  host?.remove();
  vi.useRealTimers();
});

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve();
  }

  await nextTick();
}

async function openSettings(testContext: TestPluginContext): Promise<HTMLElement> {
  testContext.tile.actions[0]?.onClick?.();
  await flushPromises();

  const layer = testContext.overlay.openLayers[0];

  if (layer === undefined) {
    throw new Error('settings dialog was not opened');
  }

  return layer.contentElement;
}

function mountApp(
  overrides: {
    telemetry?: Partial<PluginTelemetry>;
    storage?: {instance: PluginStorage};
    i18n?: ReturnType<typeof createTestI18n>;
  } = {},
): TestPluginContext {
  host = document.createElement('div');
  host.style.height = '190px';

  document.body.append(host);

  fixture = createTestPluginContext({
    i18n: overrides.i18n ?? createTestI18n({
      'title': 'Temperature',
      'series.cpu': 'CPU',
      'series.wifi24': 'Wi-Fi 2.4 GHz',
      'series.wifi5': 'Wi-Fi 5 GHz',
      'legend.outdated': 'outdated',
      'settings': 'Temperature settings',
      'settings.series': 'Show on chart',
      'loading': 'Loading…',
      'empty': 'Gathering data…',
      'error': 'Error',
      'stale.message': 'Not updated since {time}',
      'stale.retry': 'Retry',
      'unsupported': 'Unsupported',
      'range-1h': '1H',
      'range-3h': '3H',
      'range-1d': '1D',
      'range-7d': '7D',
      'range-30d': '30D',
      'history-range': 'History range',
      'history-catching-up': 'Catching up…',
      'history-historical': 'Historical',
      'telemetry-note.off-with-data': 'Telemetry collection is off. The chart shows data up to {time}.',
      'telemetry-note.off': 'Telemetry collection is off.',
      'telemetry-note.link': 'Turn it on in settings',
      'telemetry-note.no-session': 'Turn on background router access in settings to collect telemetry.',
      'telemetry-note.session-link': 'Open settings',
    }),
    telemetry: {
      fetchProjected: vi.fn().mockResolvedValue(supportedSnapshot(1000, 2000)),
      ...overrides.telemetry,
    },
    storage: overrides.storage,
  });

  fixture.context.navigation.href = (): string => '/settings/general';

  app = createApp(App, {ctx: fixture.context});

  app.mount(host);

  return fixture;
}

describe('App', () => {
  it('keeps stale chart data, retries immediately, and restarts the refresh interval', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2025, 10, 15, 9, 42));

    let resolveRetry: ((value: ReturnType<typeof supportedSnapshot>) => void) | undefined;
    const retryRequest = new Promise<ReturnType<typeof supportedSnapshot>>((resolve) => {
      resolveRetry = resolve;
    });
    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(supportedSnapshot(1000, 2000))
      .mockRejectedValueOnce(new Error('scheduled refresh failed'))
      .mockRejectedValueOnce(new Error('retry failed'))
      .mockImplementationOnce(() => retryRequest)
      .mockResolvedValue(supportedSnapshot(3000, 4000));

    mountApp({telemetry: {fetchProjected}});
    await flushPromises();

    vi.advanceTimersByTime(REFRESH_MS);
    await flushPromises();

    const notice = host.querySelector<HTMLElement>('.app__stale');

    expect(staleNoticeState(notice)).toEqual({tone: 'warning', liveRole: 'status', action: 'actions'});
    expect(notice?.textContent).toContain('Not updated since 09:42');
    expect(host.querySelector('mndw-line-chart')).not.toBeNull();

    host.querySelector<HTMLElement>('.app__stale mndw-button')?.click();
    await flushPromises();

    expect(fetchProjected).toHaveBeenCalledTimes(3);
    expect(host.querySelector('.app__stale')?.textContent).toContain('Not updated since 09:42');

    const retryButton = host.querySelector<HTMLElement>('.app__stale mndw-button');

    retryButton?.click();
    await nextTick();

    expect(fetchProjected).toHaveBeenCalledTimes(4);
    expect(retryButton?.hasAttribute('disabled')).toBe(true);
    expect(retryButton?.getAttribute('aria-busy')).toBe('true');

    resolveRetry?.(supportedSnapshot(3000, 4000));
    await flushPromises();

    expect(host.querySelector('.app__stale')).toBeNull();
    expect(host.querySelector('mndw-line-chart')).not.toBeNull();

    vi.advanceTimersByTime(REFRESH_MS - 1);
    await flushPromises();
    expect(fetchProjected).toHaveBeenCalledTimes(4);

    vi.advanceTimersByTime(1);
    await flushPromises();
    expect(fetchProjected).toHaveBeenCalledTimes(5);
  });

  it('offers Retry from the initial error view and recovers', async () => {
    vi.useFakeTimers();

    const fetchProjected = vi.fn()
      .mockRejectedValueOnce(new Error('initial load failed'))
      .mockResolvedValue(supportedSnapshot(1000, 2000));

    mountApp({telemetry: {fetchProjected}});
    await flushPromises();

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Error');

    const retryButton = host.querySelector<HTMLElement>('[role="alert"] mndw-button');

    expect(retryButton).not.toBeNull();

    if (retryButton === null) {
      throw new Error('Retry button was not rendered');
    }

    expect(retryButton.textContent).toContain('Retry');
    retryButton.click();
    await nextTick();

    expect(fetchProjected).toHaveBeenCalledTimes(2);
    expect(retryButton.hasAttribute('disabled')).toBe(true);
    expect(retryButton.getAttribute('aria-busy')).toBe('true');

    await flushPromises();

    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('mndw-line-chart')).not.toBeNull();
  });

  it('includes the date when the last successful refresh was not today', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2025, 10, 15, 23, 40));

    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(supportedSnapshot(1000, 2000))
      .mockRejectedValue(new Error('scheduled refresh failed'));

    mountApp({telemetry: {fetchProjected}});
    await flushPromises();

    vi.advanceTimersByTime(REFRESH_MS);
    await flushPromises();

    expect(host.querySelector('.app__stale')?.textContent).toContain('23:40');
    expect(host.querySelector('.app__stale')?.textContent).not.toContain('2025');

    vi.setSystemTime(new Date(2025, 10, 16, 0, 5));
    vi.advanceTimersByTime(REFRESH_MS);
    await flushPromises();

    const notice = host.querySelector('.app__stale');

    expect(notice?.textContent).toContain('2025');
    expect(notice?.textContent).toContain('23:40');
  });

  it('ignores an in-flight Retry after switching ranges', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2025, 10, 15, 9, 42));

    let resolveRetry: ((value: ReturnType<typeof supportedSnapshot>) => void) | undefined;
    const retryRequest = new Promise<ReturnType<typeof supportedSnapshot>>((resolve) => {
      resolveRetry = resolve;
    });
    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(supportedSnapshot(1000, 2000))
      .mockRejectedValueOnce(new Error('scheduled refresh failed'))
      .mockImplementationOnce(() => retryRequest)
      .mockResolvedValueOnce(supportedSnapshot(3000, 4000));

    mountApp({telemetry: {fetchProjected}});
    await flushPromises();

    vi.advanceTimersByTime(REFRESH_MS);
    await flushPromises();

    host.querySelector<HTMLElement>('.app__stale mndw-button')?.click();
    await nextTick();

    const retrySignal = fetchProjected.mock.calls[2]?.[1]?.signal;
    const segmented = host.querySelector<HTMLElement & {value: string}>('mndw-segmented');

    if (segmented === null) {
      throw new Error('range segmented control was not rendered');
    }

    segmented.value = '7d';

    segmented.dispatchEvent(new Event('change', {bubbles: true}));
    await flushPromises();

    expect(retrySignal?.aborted).toBe(true);
    expect(fetchProjected).toHaveBeenLastCalledWith('7d', expect.any(Object));

    resolveRetry?.(supportedSnapshot(9000, 10_000));
    await flushPromises();

    const chart = host.querySelector<HTMLElement & {domain?: {start: number; end: number}}>('mndw-line-chart');

    expect(chart?.domain).toEqual({start: 3000, end: 4000});
  });

  it('aborts an in-flight Retry when unmounted', async () => {
    vi.useFakeTimers();

    let resolveRetry: ((value: ReturnType<typeof supportedSnapshot>) => void) | undefined;
    const retryRequest = new Promise<ReturnType<typeof supportedSnapshot>>((resolve) => {
      resolveRetry = resolve;
    });
    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(supportedSnapshot(1000, 2000))
      .mockRejectedValueOnce(new Error('scheduled refresh failed'))
      .mockImplementationOnce(() => retryRequest);

    mountApp({telemetry: {fetchProjected}});
    await flushPromises();

    vi.advanceTimersByTime(REFRESH_MS);
    await flushPromises();

    host.querySelector<HTMLElement>('.app__stale mndw-button')?.click();
    await nextTick();

    const retrySignal = fetchProjected.mock.calls[2]?.[1]?.signal;

    app?.unmount();

    app = null;

    fixture?.unmount();

    fixture = null;

    expect(retrySignal?.aborted).toBe(true);

    resolveRetry?.(supportedSnapshot(3000, 4000));
    await flushPromises();

    expect(host.querySelector('.app')).toBeNull();
  });

  it('calls fetchProjected with default range on mount', async () => {
    const fetchProjected = vi.fn().mockResolvedValue(supportedSnapshot(1000, 2000));

    mountApp({telemetry: {fetchProjected}});
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchProjected).toHaveBeenCalledWith('1d', expect.any(Object));
  });

  it('renders mndw-line-chart with domain prop after data loads', async () => {
    mountApp();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const chart = host.querySelector('mndw-line-chart') as
      | HTMLElement & {
        domain?: {start: number; end: number};
      }
      | null;

    if (chart === null) {
      throw new Error('line chart was not rendered');
    }

    expect(chart.domain).toEqual({start: 1000, end: 2000});
  });

  it('keeps chart layout bounded inside a dashboard tile', async () => {
    mountApp();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const appElement = host.querySelector<HTMLElement>('.app');
    const rangeScroll = host.querySelector<HTMLElement>('.range-scroll');
    const chartWrapper = host.querySelector<HTMLElement>('.chart-wrapper');
    const chart = host.querySelector<HTMLElement>('mndw-line-chart');

    if (appElement === null || rangeScroll === null || chartWrapper === null || chart === null) {
      throw new Error('chart layout was not rendered');
    }

    expect(getComputedStyle(appElement).height).toBe('100%');
    expect(getComputedStyle(appElement).minHeight).toBe('0');
    expect(getComputedStyle(rangeScroll).flexShrink).toBe('0');
    expect(rangeScroll.shadowRoot?.querySelector<HTMLElement>('.layer')?.hidden).toBe(false);
    expect(appSource).toMatch(
      /\.range-scroll\s*\{[^}]*padding-block-end: calc\(0\.25rem \+ var\(--mndw-scrollbar-gutter, 0px\)\);/su,
    );
    expect(appSource).toMatch(
      /\.range-scroll\s*\{[^}]*margin-block-end: calc\(0\.5rem - var\(--mndw-scrollbar-gutter, 0px\)\);/su,
    );
    expect(getComputedStyle(chartWrapper).display).toBe('flex');
    expect(getComputedStyle(chartWrapper).flexGrow).toBe('1');
    expect(getComputedStyle(chartWrapper).minHeight).toBe('0');
    expect(getComputedStyle(chart).height).toBe('100%');
  });

  it('gives the chart the height range strip and legend leave, so the legend never overlaps it', async () => {
    mountApp({telemetry: {fetchProjected: vi.fn().mockResolvedValue(radioSnapshot(allSeries))}});
    await flushPromises();

    const wrapper = host.querySelector<HTMLElement>('.chart-wrapper');
    const box = host.querySelector<HTMLElement>('.chart-box');
    const legend = host.querySelector<HTMLElement>('.legend');

    if (wrapper === null || box === null || legend === null) {
      throw new Error('chart layout was not rendered');
    }

    // The chart lives in a box that flexes and shrinks; the legend is its sibling and never shrinks.
    expect([...wrapper.children].filter((child) => !child.matches('.app__sr-only')).map((child) => child.className))
      .toEqual(['chart-box', 'legend']);
    expect(box.contains(chartOf())).toBe(true);
    expect(box.contains(legend)).toBe(false);
    expect(getComputedStyle(box).flexShrink).toBe('1');
    expect(getComputedStyle(box).position).toBe('relative');
    expect(getComputedStyle(chartOf()).position).toBe('absolute');
    expect(getComputedStyle(legend).flexShrink).toBe('0');
    // The chart's frame has its own 7.5rem floor, which would run over the legend in a short tile.
    expect(appSource).toMatch(
      /mndw-line-chart::part\(container\),\s*mndw-line-chart::part\(empty\)\s*\{[^}]*min-height: 0;/su,
    );
  });

  it('marks the default range selected and follows later range changes', async () => {
    mountApp();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(host.querySelector('mndw-segment[value="1d"]')?.getAttribute('aria-checked')).toBe('true');
    expect(host.querySelector('mndw-segment[value="7d"]')?.getAttribute('aria-checked')).toBe('false');

    const segmented = host.querySelector<HTMLElement & {value: string}>('mndw-segmented');

    if (segmented === null) {
      throw new Error('range segmented control was not rendered');
    }

    segmented.value = '7d';

    segmented.dispatchEvent(new Event('change', {bubbles: true}));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(host.querySelector('mndw-segment[value="1d"]')?.getAttribute('aria-checked')).toBe('false');
    expect(host.querySelector('mndw-segment[value="7d"]')?.getAttribute('aria-checked')).toBe('true');
  });

  it('switching range calls fetchProjected with the new range', async () => {
    const fetchProjected = vi.fn().mockResolvedValue(supportedSnapshot(1000, 2000));

    mountApp({telemetry: {fetchProjected}});
    await new Promise((resolve) => setTimeout(resolve, 10));

    const segmented = host.querySelector<HTMLElement & {value: string}>('mndw-segmented');

    if (segmented === null) {
      throw new Error('range segmented control was not rendered');
    }

    segmented.value = '7d';

    segmented.dispatchEvent(new Event('change', {bubbles: true}));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchProjected).toHaveBeenCalledWith('7d', expect.any(Object));
  });

  it('swaps the range strip for a select when the tile is too narrow for it, and back', async () => {
    const tile = mountApp();

    await flushPromises();

    expect(host.querySelector('mndw-segmented')).not.toBeNull();
    expect(host.querySelector('mndw-select')).toBeNull();

    tile.setTileSize({width: 240});
    await nextTick();

    const select = host.querySelector<HTMLElement & {label: string; value: string}>('mndw-select');

    expect(host.querySelector('mndw-segmented')).toBeNull();
    expect(select?.label).toBe('History range');
    expect(select?.value).toBe('1d');
    expect([...host.querySelectorAll('mndw-option')].map((option) => option.textContent?.trim())).toEqual([
      '1H',
      '3H',
      '1D',
      '7D',
      '30D',
    ]);

    tile.setTileSize({width: 400});
    await nextTick();

    expect(host.querySelector('mndw-select')).toBeNull();
    expect(host.querySelector('mndw-segmented')).not.toBeNull();
  });

  it('keeps the strip in the mobile layout when the list is wide enough and uses the select when it is not', async () => {
    const tile = mountApp();

    await flushPromises();

    tile.setTileSize({layout: 'mobile', width: 336});
    await nextTick();

    expect(host.querySelector('mndw-segmented')).not.toBeNull();

    tile.setTileSize({width: 230});
    await nextTick();

    expect(host.querySelector('mndw-select')).not.toBeNull();
  });

  it('changes the range from the select like from a segment, with one fetch', async () => {
    const fetchProjected = vi.fn().mockResolvedValue(supportedSnapshot(1000, 2000));
    const tile = mountApp({telemetry: {fetchProjected}});

    await flushPromises();
    tile.setTileSize({width: 240});
    await nextTick();

    const select = host.querySelector<HTMLElement & {value: string}>('mndw-select');

    if (select === null) {
      throw new Error('range select was not rendered');
    }

    select.value = '7d';

    select.dispatchEvent(new Event('change', {bubbles: true}));
    await flushPromises();

    expect(fetchProjected).toHaveBeenCalledTimes(2);
    expect(fetchProjected).toHaveBeenLastCalledWith('7d', expect.any(Object));

    tile.setTileSize({width: 480});
    await nextTick();

    expect(host.querySelector('mndw-segment[value="7d"]')?.getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the previous chart mounted and marks it busy while the new range loads', async () => {
    let resolveSecond: ((value: unknown) => void) | undefined;
    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(supportedSnapshot(1000, 2000))
      .mockImplementationOnce(() =>
        new Promise((resolve) => {
          resolveSecond = resolve;
        })
      );

    mountApp({telemetry: {fetchProjected}});
    await new Promise((resolve) => setTimeout(resolve, 10));

    const previousChart = host.querySelector('mndw-line-chart');

    const segmented = host.querySelector<HTMLElement & {value: string}>('mndw-segmented');

    if (segmented === null) {
      throw new Error('range segmented control was not rendered');
    }

    segmented.value = '7d';

    segmented.dispatchEvent(new Event('change', {bubbles: true}));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(host.querySelector('mndw-line-chart')).toBe(previousChart);
    expect(host.querySelector('.chart-wrapper')?.getAttribute('aria-busy')).toBe('true');
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Loading…');
    expect(getComputedStyle(previousChart as HTMLElement).opacity).toBe('0.55');

    resolveSecond?.(supportedSnapshot(3000, 4000));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(host.querySelector('mndw-line-chart')).not.toBeNull();
  });

  it('shows unsupported state without rendering a chart', async () => {
    const fetchProjected = vi.fn().mockResolvedValue({
      keys: {
        temp: {
          supported: false,
          unit: 'celsius',
          points: [],
          segments: [],
          bands: [],
        },
      },
      gathering: {enabled: true},
    });

    mountApp({telemetry: {fetchProjected}});
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(host.querySelector('mndw-line-chart')).toBeNull();
    expect(host.querySelector('.app__message[role="status"]')?.textContent).toContain('Unsupported');
  });

  it.each([
    {replayPending: false, label: 'Historical'},
    {replayPending: true, label: 'Catching up…'},
  ])('renders the chart with a "$label" marker when history is not current', async ({replayPending, label}) => {
    const fetchProjected = vi.fn().mockResolvedValue({
      ...supportedSnapshot(1000, 2000),
      clock: {state: 'unanchored', historyEndMs: 2000, historyCurrent: false, replayPending},
    });

    mountApp({telemetry: {fetchProjected}});
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(host.querySelector('mndw-line-chart')).not.toBeNull();
    expect(host.querySelector('[data-testid="history-status"]')?.textContent?.trim()).toBe(label);
  });

  it('shows no history marker when history is current', async () => {
    const fetchProjected = vi.fn().mockResolvedValue({
      ...supportedSnapshot(1000, 2000),
      clock: {state: 'anchored', historyEndMs: 2000, historyCurrent: true, replayPending: false},
    });

    mountApp({telemetry: {fetchProjected}});
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(host.querySelector('mndw-line-chart')).not.toBeNull();
    expect(host.querySelector('[data-testid="history-status"]')).toBeNull();
  });

  it('keeps the chart visible when gathering is off and shows the formatted last point time', async () => {
    const end = new Date(2025, 10, 8, 9, 42).getTime();
    const fetchProjected = vi.fn().mockResolvedValue(
      supportedSnapshot(1000, end, {gatheringEnabled: false}),
    );

    mountApp({telemetry: {fetchProjected}});
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(host.querySelector('mndw-line-chart')).not.toBeNull();
    expect(host.querySelector('.telemetry-note')?.textContent).toContain(
      'Telemetry collection is off. The chart shows data up to 08.11 09:42.',
    );
  });

  it('links the telemetry note to general settings through host navigation', async () => {
    const testContext = mountApp({
      telemetry: {fetchProjected: vi.fn().mockResolvedValue(supportedSnapshot(1000, 2000, {gatheringEnabled: false}))},
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    const link = host.querySelector<HTMLAnchorElement>('.telemetry-note a');

    expect(link?.getAttribute('href')).toBe('/settings/general');

    if (link === null) {
      throw new Error('Settings link was not rendered');
    }

    link.dispatchEvent(new MouseEvent('click', {bubbles: true, cancelable: true}));

    expect(testContext.navigationCalls).toEqual([{kind: 'settings', tab: 'general'}]);
  });

  it('refetches the selected range and follows gathering stream changes immediately', async () => {
    const gathering = createGatheringStream();
    const fetchProjected = vi.fn().mockResolvedValue(supportedSnapshot(1000, 2000));

    mountApp({telemetry: {fetchProjected, gathering$: gathering.gathering$}});
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchProjected).toHaveBeenCalledTimes(1);

    gathering.emit(false);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchProjected).toHaveBeenCalledTimes(2);
    expect(host.querySelector('.telemetry-note')?.textContent).toContain('Telemetry collection is off.');

    gathering.emit(true);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchProjected).toHaveBeenCalledTimes(3);
    expect(host.querySelector('.telemetry-note')).toBeNull();
  });

  it('adds a Settings link to the existing long-range session requirement', async () => {
    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(supportedSnapshot(1000, 2000))
      .mockResolvedValueOnce(supportedSnapshot(1000, 2000, {sessionConfigured: false}));

    mountApp({telemetry: {fetchProjected}});
    await new Promise((resolve) => setTimeout(resolve, 10));

    const segmented = host.querySelector<HTMLElement & {value: string}>('mndw-segmented');

    if (segmented === null) {
      throw new Error('range segmented control was not rendered');
    }

    segmented.value = '7d';

    segmented.dispatchEvent(new Event('change', {bubbles: true}));
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(host.querySelector('.telemetry-note')?.textContent).toContain(
      'Turn on background router access in settings to collect telemetry.',
    );
    expect(host.querySelector<HTMLAnchorElement>('.telemetry-note a')?.getAttribute('href')).toBe('/settings/general');
  });

  it('updates the host tile title after a locale switch and keeps history status in the body', async () => {
    const i18n = createTestI18n({title: 'Temperature'});
    const {tileTitles} = mountApp({
      i18n,
      telemetry: {
        fetchProjected: vi.fn().mockResolvedValue({
          ...supportedSnapshot(1000, 2000),
          clock: {state: 'unanchored', historyEndMs: 2000, historyCurrent: false, replayPending: false},
        }),
      },
    });

    await flushPromises();

    expect(tileTitles.at(-1)).toBe('Temperature');
    expect(host.querySelector('.app__header')).toBeNull();
    expect(host.querySelector('[data-testid="history-status"]')).not.toBeNull();

    i18n.setLocale('ru', {title: 'Температура'});
    await nextTick();

    expect(tileTitles.at(-1)).toBe('Температура');
  });

  it('draws one line per supported series with its color and a legend of whole-degree values', async () => {
    mountApp({telemetry: {fetchProjected: vi.fn().mockResolvedValue(radioSnapshot(allSeries))}});
    await flushPromises();

    expect(chartOf().series.map(({id, label, color}) => ({id, label, color}))).toEqual([
      {id: 'cpu', label: 'CPU', color: 'accent'},
      {id: 'wifi24', label: 'Wi-Fi 2.4 GHz', color: 'success'},
      {id: 'wifi5', label: 'Wi-Fi 5 GHz', color: 'warning'},
    ]);
    expect(legendTexts()).toEqual(['CPU 52°C', 'Wi-Fi 2.4 GHz 42°C', 'Wi-Fi 5 GHz 44°C outdated']);
  });

  it('keeps the CPU-only tile when the daemon publishes no radio keys', async () => {
    const testContext = mountApp({
      telemetry: {fetchProjected: vi.fn().mockResolvedValue(radioSnapshot({temp: allSeries.temp}))},
    });

    await flushPromises();

    expect(chartOf().series.map(({id}) => id)).toEqual(['cpu']);
    expect(legendTexts()).toEqual(['CPU 52°C']);
    expect(testContext.tile.actions).toEqual([]);
  });

  it('draws the min/max band only for a single line, in that line\'s color', async () => {
    const fetchProjected = vi.fn().mockResolvedValue(radioSnapshot(allSeries));
    const testContext = mountApp({telemetry: {fetchProjected}});

    await flushPromises();
    expect(chartOf().bands).toEqual([]);

    const dialog = await openSettings(testContext);

    for (const box of dialog.querySelectorAll<HTMLElement & {checked: boolean}>('mndw-checkbox')) {
      if (box.textContent?.includes('Wi-Fi')) {
        box.checked = false;

        box.dispatchEvent(new Event('change'));
        await flushPromises();
      }
    }

    expect(chartOf().series.map(({id}) => id)).toEqual(['cpu']);
    expect(chartOf().bands).toEqual([{id: 'range-0', data: [{time: 1000, min: 1, max: 2}], color: 'accent'}]);
  });

  it('marks only a series whose newest known point is older than the newest slot, and only when history is current', async () => {
    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(radioSnapshot(allSeries))
      .mockResolvedValueOnce(radioSnapshot(allSeries, {...CURRENT_CLOCK, historyCurrent: false}))
      .mockResolvedValueOnce(radioSnapshot({
        ...allSeries,
        temp_wifi5: projectedSeries([[1000, null], [2000, null]]),
      }));

    vi.useFakeTimers();
    mountApp({telemetry: {fetchProjected}});
    await flushPromises();
    expect(legendTexts()[2]).toBe('Wi-Fi 5 GHz 44°C outdated');
    expect(legendTexts().filter((text) => text.includes('outdated'))).toHaveLength(1);

    vi.advanceTimersByTime(REFRESH_MS);
    await flushPromises();
    expect(legendTexts()).toEqual(['CPU 52°C', 'Wi-Fi 2.4 GHz 42°C', 'Wi-Fi 5 GHz 44°C']);

    vi.advanceTimersByTime(REFRESH_MS);
    await flushPromises();
    expect(legendTexts()[2]).toBe('Wi-Fi 5 GHz — outdated');
  });

  it('keeps the CPU line and names each radio without a sample yet, as after a fresh install', async () => {
    const noSamples = projectedSeries([[1000, null], [2000, null]]);

    mountApp({
      telemetry: {
        fetchProjected: vi.fn().mockResolvedValue(
          radioSnapshot({temp: allSeries.temp, temp_wifi24: noSamples, temp_wifi5: noSamples}),
        ),
      },
    });
    await flushPromises();

    expect(chartOf().series.map(({id}) => id)).toEqual(['cpu', 'wifi24', 'wifi5']);
    expect(legendTexts()).toEqual(['CPU 52°C', 'Wi-Fi 2.4 GHz — outdated', 'Wi-Fi 5 GHz — outdated']);
    expect(host.querySelector('.app__message')).toBeNull();
    expect(chartOf().domain).toEqual({start: 1000, end: 2000});
  });

  it('shows the unsupported message only when no series is supported', async () => {
    const unsupported = projectedSeries([], {supported: false});
    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(radioSnapshot({temp: unsupported, temp_wifi24: allSeries.temp_wifi24}))
      .mockResolvedValueOnce(radioSnapshot({temp: unsupported, temp_wifi24: unsupported}));

    vi.useFakeTimers();
    mountApp({telemetry: {fetchProjected}});
    await flushPromises();

    expect(chartOf().series.map(({id}) => id)).toEqual(['wifi24']);
    expect(host.querySelector('.app__message[role="status"]')).toBeNull();

    vi.advanceTimersByTime(REFRESH_MS);
    await flushPromises();

    expect(host.querySelector('mndw-line-chart')).toBeNull();
    expect(host.querySelector('.app__message[role="status"]')?.textContent).toContain('Unsupported');
  });

  it('unions the value domains of the shown lines', async () => {
    mountApp({
      telemetry: {
        fetchProjected: vi.fn().mockResolvedValue(radioSnapshot({
          temp: allSeries.temp,
          temp_wifi5: {...allSeries.temp_wifi5, valueDomain: {min: 30, max: 80}},
        })),
      },
    });
    await flushPromises();

    expect((chartOf() as unknown as {valueDomain: unknown}).valueDomain).toEqual({min: 0, max: 80});
  });

  it('offers only supported series in settings, saves the hidden set and keeps the last one checked', async () => {
    const testContext = mountApp({
      telemetry: {
        fetchProjected: vi.fn().mockResolvedValue(
          radioSnapshot({temp: allSeries.temp, temp_wifi5: allSeries.temp_wifi5}),
        ),
      },
    });

    await flushPromises();

    const dialog = await openSettings(testContext);
    const boxes = [...dialog.querySelectorAll<HTMLElement & {checked: boolean; disabled: boolean}>('mndw-checkbox')];

    expect(dialog.querySelector('legend')?.textContent).toBe('Show on chart');
    expect(boxes.map((box) => box.textContent?.trim())).toEqual(['CPU', 'Wi-Fi 5 GHz']);

    const [cpuBox] = boxes;

    if (cpuBox === undefined) {
      throw new Error('CPU checkbox was not rendered');
    }

    cpuBox.checked = false;

    cpuBox.dispatchEvent(new Event('change'));
    await flushPromises();

    expect(await testContext.context.storage.instance.get('hidden-series')).toBe('["cpu"]');
    expect(chartOf().series.map(({id}) => id)).toEqual(['wifi5']);
    expect(boxes.map((box) => box.disabled)).toEqual([false, true]);
  });

  it('restores the hidden set from instance storage', async () => {
    const stored = new Map([['hidden-series', '["cpu","bogus"]']]);

    mountApp({
      telemetry: {fetchProjected: vi.fn().mockResolvedValue(radioSnapshot(allSeries))},
      storage: {
        instance: {
          get: (key: string) => Promise.resolve(stored.get(key) ?? null),
          set: () => Promise.resolve(),
          delete: () => Promise.resolve(),
          keys: () => Promise.resolve([...stored.keys()]),
        },
      },
    });
    await flushPromises();

    expect(chartOf().series.map(({id}) => id)).toEqual(['wifi24', 'wifi5']);
  });

  it('keeps a choice made before the stored hidden set arrives', async () => {
    let resolveStored: ((raw: string | null) => void) | undefined;
    const stored = new Promise<string | null>((resolve) => {
      resolveStored = resolve;
    });
    const testContext = mountApp({
      telemetry: {fetchProjected: vi.fn().mockResolvedValue(radioSnapshot(allSeries))},
      storage: {
        instance: {
          get: () => stored,
          set: () => Promise.resolve(),
          delete: () => Promise.resolve(),
          keys: () => Promise.resolve([]),
        },
      },
    });

    await flushPromises();

    const dialog = await openSettings(testContext);
    const wifiBox = [...dialog.querySelectorAll<HTMLElement & {checked: boolean}>('mndw-checkbox')]
      .find((box) => box.textContent?.includes('2.4'));

    if (wifiBox === undefined) {
      throw new Error('2.4 GHz checkbox was not rendered');
    }

    wifiBox.checked = false;

    wifiBox.dispatchEvent(new Event('change'));
    resolveStored?.('["cpu"]');
    await flushPromises();

    expect(chartOf().series.map(({id}) => id)).toEqual(['cpu', 'wifi5']);
  });
});
