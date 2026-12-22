// @vitest-environment happy-dom
import type {
  HostTarget,
  PluginContext,
  PluginRciManager,
  ProjectedSnapshot,
  RciQuery,
  TelemetryGathering,
  TickerTick,
} from '@mndw/sdk';
import {type TestPluginContext, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createApp, nextTick} from 'vue';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {Observable, Subject, forkJoin, of, throwError} from 'rxjs';

import App from './App.vue';
import enCatalog from '../i18n/en.json';
import ruCatalog from '../i18n/ru.json';

class FakeResizeObserver {
  public observe(_element: Element): void {}

  public unobserve(_element: Element): void {}

  public disconnect(): void {}
}

const identification = {servicetag: 'ST', serial: 'SN', mac: 'AA:BB', hwid: 'HW', cid: 'CID'};
const system = {model: 'Keenetic Giga', uptime: 61, cpuload: 27, memtotal: 1000, memory: '610/1024'};
const projectionEnd = 1_800_000_000_000;
const projectionStart = projectionEnd - 7 * 24 * 60 * 60 * 1000;

const projectedTelemetrySnapshot = (end = projectionEnd): ProjectedSnapshot => {
  const start = end - 7 * 24 * 60 * 60 * 1000;

  return {
    keys: {
      cpu: {
        label: 'CPU',
        supported: true,
        unit: 'percent',
        points: [{time: start, value: Number.NaN}, {time: end, value: 25}],
        segments: [{data: [{time: end, value: 25}]}],
        bands: [{id: 'range-0', data: [{time: end, min: 20, max: 30}], color: 'accent'}],
        valueDomain: {min: 0, max: 100},
      },
      ram: {
        label: 'RAM',
        supported: true,
        unit: 'percent',
        points: [{time: start, value: Number.NaN}, {time: end, value: 45}],
        segments: [{data: [{time: end, value: 45}]}],
        bands: [{id: 'range-0', data: [{time: end, min: 40, max: 50}], color: 'accent'}],
        valueDomain: {min: 0, max: 100},
      },
    },
    gathering: {enabled: true},
    sessionConfigured: true,
  };
};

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

function successfulResponse(query: RciQuery): Observable<unknown> {
  switch (query.path) {
    case 'show.identification':
      return of(identification);
    case 'show.system':
      return of(system);
    case 'show.system.rrd.cpu':
      return of({data: [{t: '1', v: 21}]});
    case 'show.system.rrd.memory':
      return of({data: [{t: 1, v: 620}]});
    default:
      return throwError(() => new Error(`unexpected query: ${query.path}`));
  }
}

type WidgetTestContext = PluginContext & {navigationCalls: HostTarget[]};

const pluginContextFixtures: TestPluginContext[] = [];

function createContext(
  queue: (query: RciQuery) => Observable<unknown>,
  i18n = createTestI18n(enCatalog),
  projected: ProjectedSnapshot = projectedTelemetrySnapshot(),
  tickerFactory?: PluginContext['timers']['createTicker'],
  gathering$?: Observable<TelemetryGathering>,
  setTileTitle?: PluginContext['setTileTitle'],
): WidgetTestContext {
  const fixture = createTestPluginContext({
    i18n,
    appearance: {theme: 'dark'},
    telemetry: gathering$ === undefined ? {} : {gathering$},
    ...(tickerFactory === undefined ? {} : {timers: {createTicker: tickerFactory}}),
    device: {rci: {
      queue: (query: RciQuery | RciQuery[]) =>
        Array.isArray(query)
          ? forkJoin(query.map((item) => queue(item)))
          : queue(query),
    } as unknown as Partial<PluginRciManager>},
  });

  pluginContextFixtures.push(fixture);

  const context = Object.create(null) as Record<string, unknown>;
  const descriptors = Object.getOwnPropertyDescriptors(fixture.context);

  for (const descriptor of Object.values(descriptors)) {
    descriptor.configurable = true;
  }

  Object.defineProperties(context, descriptors);
  Object.defineProperties(context, {
    device: {enumerable: true, value: {
      ...fixture.context.device,
      info: {...fixture.context.device.info, model: 'Keenetic Giga', firmwareVersion: '1.0.0'},
    }},
    navigation: {enumerable: true, value: fixture.context.navigation},
    navigationCalls: {enumerable: false, value: fixture.navigationCalls},
    telemetry: {enumerable: true, value: {
      ...fixture.context.telemetry,
      fetchProjected: vi.fn().mockResolvedValue(projected),
    }},
    ...(setTileTitle === undefined ? {} : {setTileTitle: {enumerable: true, value: setTileTitle}}),
  });

  const widgetContext = Object.freeze(context) as unknown as WidgetTestContext;

  widgetContext.navigation.href = (target): string | undefined => {
    return target.kind === 'settings' && target.tab === 'general' ? '/settings/general' : undefined;
  };

  return widgetContext;
}

function tileFixture(ctx: PluginContext): TestPluginContext {
  const found = pluginContextFixtures.find((candidate) => candidate.context.tile === ctx.tile);

  if (found === undefined) {
    throw new Error('no test fixture for this context');
  }

  return found;
}

function unmountPluginContextFixtures(): void {
  for (const fixture of pluginContextFixtures) {
    fixture.unmount();
  }
}

function mountWidget(
  queue: (query: RciQuery) => Observable<unknown>,
  i18n = createTestI18n(enCatalog),
  projected: ProjectedSnapshot = projectedTelemetrySnapshot(),
): ReturnType<typeof createApp> {
  const host = document.createElement('div');

  document.body.append(host);

  const app = createApp(App, {ctx: createContext(queue, i18n, projected)});

  app.mount(host);

  return app;
}

function mountWidgetContext(ctx: PluginContext): {app: ReturnType<typeof createApp>; host: HTMLElement} {
  const host = document.createElement('div');

  document.body.append(host);

  const app = createApp(App, {ctx});

  app.mount(host);

  return {app, host};
}

async function flushPromises(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve();
  }

  await nextTick();
}

function changeRange(root: ParentNode, range: string): void {
  const segmented = root.querySelector<HTMLElement & {value: string}>('mndw-segmented');

  if (segmented === null) {
    throw new Error('range segmented control was not rendered');
  }

  segmented.value = range;
  segmented.dispatchEvent(new Event('change', {bubbles: true}));
}

function getRangeSegment(root: ParentNode, range: string): Element | null {
  return root.querySelector(`mndw-segment[value="${range}"]`);
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
});

afterEach(() => {
  unmountPluginContextFixtures();
  pluginContextFixtures.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('App', () => {
  it('uses background router access wording for extended-history setup in both locales', () => {
    expect(enCatalog['session-required']).toBe(
      'Turn on background router access in settings to view extended history.',
    );
    expect(ruCatalog['session-required']).toBe(
      'Чтобы просматривать расширенную историю, включите фоновый доступ к роутеру в настройках.',
    );
  });

  it('marks the default range selected and follows later range changes', async () => {
    const app = mountWidget(successfulResponse);

    await flushPromises();

    expect(getRangeSegment(document, '3m')?.getAttribute('aria-checked')).toBe('true');
    expect(getRangeSegment(document, '1h')?.getAttribute('aria-checked')).toBe('false');

    changeRange(document, '1h');
    await flushPromises();

    expect(getRangeSegment(document, '3m')?.getAttribute('aria-checked')).toBe('false');
    expect(getRangeSegment(document, '1h')?.getAttribute('aria-checked')).toBe('true');

    app.unmount();
  });

  it('scrolls the content under a fixed header inside a scroll area that shows a thumb', async () => {
    const app = mountWidget(successfulResponse);

    await flushPromises();

    const area = document.querySelector('.app > mndw-scroll-area');

    expect(area).not.toBeNull();
    expect(area?.querySelector('.app__loads')).not.toBeNull();
    expect(area?.querySelector('.app__identity')).not.toBeNull();
    expect(area?.querySelector('.app__header')).toBeNull();
    expect(document.querySelector('.app > .app__header')).not.toBeNull();

    app.unmount();
  });

  // happy-dom has no layout, so the rule is read from the stylesheet: a root that only has a minimum height grows with
  // its content and leaves the scrolling to the tile body, whose scrollbar the OS may hide.
  it('gives the root the tile height instead of a minimum, so the scroll area owns the overflow', () => {
    const source = readFileSync(join(import.meta.dirname, 'App.vue'), 'utf8');
    const root = /\n\.app\s*\{([^}]*)\}/.exec(source)?.[1] ?? '';

    expect(root).toMatch(/(?<!min-|max-)height:\s*100%/);
    expect(root).not.toMatch(/min-height:\s*100%/);
  });

  // The scroll area runs through the root's and the tile body's padding, so its bar sits on the tile's edge; the body
  // gives the same width back, so the content does not move.
  it('stretches the scroll area to the tile edge and keeps the content in place', () => {
    const source = readFileSync(join(import.meta.dirname, 'App.vue'), 'utf8');
    const rule = (selector: string): string => new RegExp(`\\n${selector}\\s*\\{([^}]*)\\}`).exec(source)?.[1] ?? '';
    const stretch = 'var(--app-inset) + var(--mndw-tile-inset, 0px)';

    expect(rule('\\.app')).toContain('padding: var(--app-inset);');
    expect(rule('\\.app__scroll')).toContain(`margin-inline-end: calc(-1 * (${stretch}));`);
    expect(rule('\\.app__body')).toContain(`padding-inline-end: calc(var(--mndw-scrollbar-gutter, 0px) + ${stretch});`);
    expect(source).not.toContain('var(--mndw-scrollbar-size)');
    expect(rule('\\.range-scroll')).toContain('margin-block-end: calc(-1 * var(--mndw-scrollbar-gutter, 0px));');
  });

  it('keeps settings access without drawing the widget title', async () => {
    const i18n = createTestI18n(enCatalog);
    const setTileTitle = vi.fn();
    const ctx = createContext(
      () => new Observable<unknown>(() => {}),
      i18n,
      undefined,
      undefined,
      undefined,
      setTileTitle,
    );
    const {app, host} = mountWidgetContext(ctx);

    expect(host.querySelector('.app__header > span')).toBeNull();
    expect(host.querySelector('.app__header .range-scroll')).not.toBeNull();
    expect(host.querySelector('.app__header mndw-button')).toBeNull();
    expect(tileFixture(ctx).tile.actions.map((action) => action.label)).toEqual([
      enCatalog.settings,
      enCatalog['fit-height'],
    ]);
    expect(setTileTitle).toHaveBeenLastCalledWith(enCatalog.title);
    i18n.setLocale('ru', ruCatalog);
    await nextTick();

    expect(tileFixture(ctx).tile.actions.map((action) => action.label)).toEqual([
      ruCatalog.settings,
      ruCatalog['fit-height'],
    ]);
    expect(setTileTitle).toHaveBeenLastCalledWith(ruCatalog.title);
    app.unmount();
  });

  it('opens the settings dialog and fits the tile height from the header actions', async () => {
    const ctx = createContext(successfulResponse);
    const {app} = mountWidgetContext(ctx);

    await flushPromises();
    tileFixture(ctx).tile.click('settings');

    expect(tileFixture(ctx).overlay.layers).toHaveLength(1);
    expect(tileFixture(ctx).tile.fitHeightCalls).toBe(0);

    tileFixture(ctx).tile.click('fit-height');

    expect(tileFixture(ctx).tile.fitHeightCalls).toBe(1);
    expect(tileFixture(ctx).tile.actions.find((action) => action.id === 'fit-height')?.icon).toBe('unfold-vertical');

    app.unmount();
  });

  it.each([
    ['loading', () => new Observable<unknown>(() => {})],
    ['error', () => throwError(() => new Error('failed'))],
  ])('keeps the header controls visible and disables the range while %s', async (_state, queue) => {
    const ctx = createContext(queue);
    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();

    expect(host.querySelector('.app__header .range-scroll')).not.toBeNull();
    expect(host.querySelector('mndw-segmented')?.hasAttribute('disabled')).toBe(true);
    expect(tileFixture(ctx).tile.actions.map((action) => action.id)).toEqual(['settings', 'fit-height']);
    expect(host.querySelector(_state === 'loading' ? '.app__loading' : '[role="alert"]')).not.toBeNull();

    app.unmount();
  });

  it('renders uptime, current load values, and both charts after a successful mount', async () => {
    const app = mountWidget(successfulResponse);

    await flushPromises();

    expect(document.body.textContent).toContain('1 minute, 1 second');
    expect(document.body.textContent).toContain('CPU');
    expect(document.body.textContent).toContain('27%');
    expect(document.body.textContent).toContain('RAM');
    expect(document.body.textContent).toContain('61%');
    expect(document.querySelectorAll('.load-bar-chart')).toHaveLength(2);

    app.unmount();
  });

  it('formats the uptime in the host language and follows a locale switch', async () => {
    const i18n = createTestI18n(enCatalog);
    const app = mountWidget(successfulResponse, i18n);

    await flushPromises();

    expect(document.body.textContent).toContain('1 minute, 1 second');

    i18n.setLocale('ru', ruCatalog);
    await nextTick();

    expect(document.body.textContent).toContain('1 минута 1 секунда');
    expect(document.body.textContent).not.toContain('1 minute');

    app.unmount();
  });

  it('renders identity labels in one grid and lets the header range fill free width', async () => {
    const app = mountWidget(successfulResponse);

    await flushPromises();

    const rangeScroll = document.querySelector<HTMLElement>('.range-scroll');
    const identity = document.querySelector<HTMLElement>('.app__identity');
    const identityGrid = identity?.querySelector<HTMLElement>('.app__grid');
    const identityLabels = identity?.querySelectorAll('.app__label, .copy-field__label');
    const middleDivider = identity?.querySelector<HTMLElement>('.app__divider--span');

    expect(rangeScroll === null ? '' : getComputedStyle(rangeScroll).flexGrow).toBe('1');
    expect(rangeScroll === null ? '' : getComputedStyle(rangeScroll).minWidth).toBe('0');
    expect(rangeScroll === null ? '' : getComputedStyle(rangeScroll).overflowX).toBe('auto');
    expect(rangeScroll?.shadowRoot?.querySelector<HTMLElement>('.layer')?.hidden).toBe(false);
    expect(identity?.querySelectorAll('.app__grid')).toHaveLength(1);
    expect(identityLabels).toHaveLength(8);
    expect([...identityLabels ?? []].every((label) => label.closest('.app__grid') === identityGrid)).toBe(true);
    expect(middleDivider?.parentElement).toBe(identityGrid);
    expect(middleDivider?.classList.contains('app__divider--span')).toBe(true);
    expect(middleDivider === undefined || middleDivider === null ? '' : getComputedStyle(middleDivider).alignSelf).toBe(
      'stretch',
    );

    app.unmount();
  });

  it('loads only selected live history and shows chart loading while changing range', async () => {
    const queries: RciQuery[] = [];
    const oneHourCpu = new Subject<unknown>();
    const oneHourMemory = new Subject<unknown>();
    const queue = vi.fn((query: RciQuery): Observable<unknown> => {
      queries.push(query);

      const detail = (query.data as {detail?: number} | undefined)?.detail;

      if (detail === 1 && query.path === 'show.system.rrd.cpu') {
        return oneHourCpu.asObservable();
      }

      if (detail === 1 && query.path === 'show.system.rrd.memory') {
        return oneHourMemory.asObservable();
      }

      return successfulResponse(query);
    });
    const app = mountWidget(queue);

    await flushPromises();

    expect(queries.filter((query) => query.path.startsWith('show.system.rrd.'))).toEqual([
      {path: 'show.system.rrd.cpu', data: {detail: 0, attribute: 'avg'}},
      {path: 'show.system.rrd.memory', data: {detail: 0, attribute: 'used'}},
    ]);

    const previousCharts = [...document.querySelectorAll('mndw-sparkline')] as Array<HTMLElement & {
      points?: unknown[];
    }>;
    const previousCpuPoints = previousCharts[0]?.points;

    changeRange(document, '1h');
    await flushPromises();

    expect(document.querySelector('mndw-sparkline')).toBe(previousCharts[0]);
    expect(previousCharts[0]?.points).toEqual(previousCpuPoints);
    expect(document.querySelectorAll('[data-testid="history-loading"]')).toHaveLength(2);
    expect(document.querySelector('.load-bar-chart__chart')?.getAttribute('aria-busy')).toBe('true');
    expect(queries.slice(-2)).toEqual([
      {path: 'show.system.rrd.cpu', data: {detail: 1, attribute: 'avg'}},
      {path: 'show.system.rrd.memory', data: {detail: 1, attribute: 'used'}},
    ]);

    oneHourCpu.next({data: [{t: 2, v: 24}]});
    oneHourCpu.complete();
    oneHourMemory.next({data: [{t: 2, v: 450}]});
    oneHourMemory.complete();
    await flushPromises();

    expect(document.querySelectorAll('[data-testid="history-loading"]')).toHaveLength(0);
    expect(document.querySelectorAll('mndw-sparkline')).toHaveLength(2);

    app.unmount();
  });

  it('ignores a late response for a previously selected live range', async () => {
    const pending = {
      oneHour: {cpu: new Subject<unknown>(), memory: new Subject<unknown>()},
      threeHours: {cpu: new Subject<unknown>(), memory: new Subject<unknown>()},
    };
    const queue = vi.fn((query: RciQuery): Observable<unknown> => {
      const detail = (query.data as {detail?: number} | undefined)?.detail;
      const pendingRange = detail === 1 ? pending.oneHour : detail === 2 ? pending.threeHours : null;

      if (pendingRange !== null && query.path === 'show.system.rrd.cpu') {
        return pendingRange.cpu.asObservable();
      }

      if (pendingRange !== null && query.path === 'show.system.rrd.memory') {
        return pendingRange.memory.asObservable();
      }

      return successfulResponse(query);
    });
    const app = mountWidget(queue);

    await flushPromises();

    changeRange(document, '1h');
    await flushPromises();
    changeRange(document, '3h');
    await flushPromises();

    pending.oneHour.cpu.next({data: [{t: 2, v: 24}]});
    pending.oneHour.cpu.complete();
    pending.oneHour.memory.next({data: [{t: 2, v: 450}]});
    pending.oneHour.memory.complete();
    await flushPromises();

    expect(document.querySelectorAll('[data-testid="history-loading"]')).toHaveLength(2);

    pending.threeHours.cpu.next({data: [{t: 3, v: 26}]});
    pending.threeHours.cpu.complete();
    pending.threeHours.memory.next({data: [{t: 3, v: 475}]});
    pending.threeHours.memory.complete();
    await flushPromises();

    expect(document.querySelectorAll('[data-testid="history-loading"]')).toHaveLength(0);
    app.unmount();
  });

  it('recovers from an initial failure on the next 30-second refresh', async () => {
    let systemAttempts = 0;
    const queue = (query: RciQuery): Observable<unknown> => {
      if (query.path === 'show.system') {
        systemAttempts += 1;

        return systemAttempts === 1
          ? throwError(() => new Error('initial failure'))
          : of(system);
      }

      return successfulResponse(query);
    };
    const app = mountWidget(queue);

    await flushPromises();

    expect(document.querySelector('.mndw-alert--danger')).not.toBeNull();

    vi.advanceTimersByTime(30_000);
    await flushPromises();

    expect(document.querySelector('.mndw-alert--danger')).toBeNull();
    expect(document.body.textContent).toContain('Keenetic Giga');

    app.unmount();
  });

  it('shows stale data with estimated uptime and retries without delaying the next refresh', async () => {
    vi.setSystemTime(new Date(2025, 10, 15, 9, 42));

    let systemAttempts = 0;
    const pendingRetry = new Subject<unknown>();
    const queue = (query: RciQuery): Observable<unknown> => {
      if (query.path === 'show.system') {
        systemAttempts += 1;

        if (systemAttempts === 2) {
          return throwError(() => new Error('scheduled refresh failed'));
        }

        if (systemAttempts === 3) {
          return throwError(() => new Error('retry failed'));
        }

        if (systemAttempts === 4) {
          return pendingRetry.asObservable();
        }
      }

      return successfulResponse(query);
    };
    const app = mountWidget(queue);

    await flushPromises();
    vi.advanceTimersByTime(30_000);
    await flushPromises();

    const notice = document.querySelector<HTMLElement>('.app__stale');
    const uptimeLabel = [...document.querySelectorAll('.app__label')].find((label) =>
      label.textContent?.includes('Uptime')
    );
    const uptimeValue = uptimeLabel?.nextElementSibling;

    expect(staleNoticeState(notice)).toEqual({tone: 'warning', liveRole: 'status', action: 'actions'});
    expect(notice?.textContent).toContain('Not updated since 09:42');
    expect(notice?.textContent).toContain('Retry');
    expect(document.body.textContent).toContain('Keenetic Giga');
    expect(uptimeValue?.textContent).toContain('≈');
    expect(uptimeValue?.getAttribute('title')).toBe('Estimated, not confirmed by the router');

    expect(notice?.localName).toBe('mndw-status-notice');

    notice?.querySelector<HTMLElement>('mndw-button')?.click();
    await flushPromises();

    expect(systemAttempts).toBe(3);
    expect(document.querySelector('.app__stale')?.textContent).toContain('Not updated since 09:42');

    document.querySelector<HTMLElement>('.app__stale mndw-button')?.click();
    await nextTick();

    const retryButton = document.querySelector<HTMLElement>('.app__stale mndw-button');

    expect(systemAttempts).toBe(4);
    expect(retryButton?.hasAttribute('disabled')).toBe(true);
    expect(retryButton?.getAttribute('aria-busy')).toBe('true');

    pendingRetry.next(system);
    pendingRetry.complete();
    await flushPromises();

    expect(document.querySelector('.app__stale')).toBeNull();
    expect(uptimeValue?.textContent).not.toContain('≈');
    expect(uptimeValue?.hasAttribute('title')).toBe(false);

    vi.advanceTimersByTime(30_000 - 1);
    await flushPromises();
    expect(systemAttempts).toBe(4);

    vi.advanceTimersByTime(1);
    await flushPromises();
    expect(systemAttempts).toBe(5);

    app.unmount();
  });

  it('shows and retries stale live data while a durable projection stays fresh', async () => {
    vi.setSystemTime(new Date(2025, 10, 15, 10, 0));

    let systemAttempts = 0;
    const queue = (query: RciQuery): Observable<unknown> => {
      if (query.path === 'show.system') {
        systemAttempts += 1;

        if (systemAttempts > 1) {
          return throwError(() => new Error('live refresh failed'));
        }
      }

      return successfulResponse(query);
    };
    const fetchProjected = vi.fn().mockResolvedValue(projectedTelemetrySnapshot());
    const ctx = createContext(queue);

    (ctx.telemetry as unknown as {fetchProjected: typeof fetchProjected}).fetchProjected = fetchProjected;

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();
    changeRange(host, '7d');
    await flushPromises();
    vi.advanceTimersByTime(30_000);
    await flushPromises();

    expect(host.querySelector('.app__stale')?.textContent).toContain('Not updated since 10:00');
    expect(host.querySelectorAll('.load-bar-chart')).toHaveLength(2);

    host.querySelector<HTMLElement>('.app__stale mndw-button')?.click();
    await flushPromises();

    expect(systemAttempts).toBe(3);
    expect(fetchProjected).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.app__stale')?.textContent).toContain('Not updated since 10:00');

    app.unmount();
    host.remove();
  });

  it('retries both stale sources and keeps the oldest stale time until both settle', async () => {
    vi.setSystemTime(new Date(2025, 10, 15, 10, 0));

    let resolveInitialProjection: ((snapshot: ProjectedSnapshot) => void) | undefined;
    const initialProjection = new Promise<ProjectedSnapshot>((resolve) => {
      resolveInitialProjection = resolve;
    });
    let resolveProjectionRetry: ((snapshot: ProjectedSnapshot) => void) | undefined;
    const projectionRetry = new Promise<ProjectedSnapshot>((resolve) => {
      resolveProjectionRetry = resolve;
    });
    const fetchProjected = vi.fn()
      .mockImplementationOnce(() => initialProjection)
      .mockRejectedValueOnce(new Error('scheduled projection failed'))
      .mockImplementationOnce(() => projectionRetry);
    let systemAttempts = 0;
    let retryStarted = false;
    const pendingLiveRetry = new Subject<unknown>();
    const queue = (query: RciQuery): Observable<unknown> => {
      if (query.path === 'show.system') {
        systemAttempts += 1;

        if (retryStarted) {
          return pendingLiveRetry.asObservable();
        }

        if (systemAttempts > 1) {
          return throwError(() => new Error('scheduled live refresh failed'));
        }
      }

      return successfulResponse(query);
    };
    const ctx = createContext(queue);

    (ctx.telemetry as unknown as {fetchProjected: typeof fetchProjected}).fetchProjected = fetchProjected;

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();
    changeRange(host, '7d');
    await flushPromises();
    vi.advanceTimersByTime(30_000);
    await flushPromises();

    vi.setSystemTime(new Date(2025, 10, 15, 10, 5));
    resolveInitialProjection?.(projectedTelemetrySnapshot());
    await flushPromises();

    vi.advanceTimersByTime(15 * 60_000);
    await flushPromises();

    const notice = host.querySelector<HTMLElement>('.app__stale');

    expect(notice?.textContent).toContain('Not updated since 10:00');
    expect(notice?.textContent).not.toContain('10:05');
    expect(fetchProjected).toHaveBeenCalledTimes(2);

    const previousAttempts = systemAttempts;

    retryStarted = true;
    notice?.querySelector<HTMLElement>('mndw-button')?.click();
    await flushPromises();

    const retryButton = host.querySelector<HTMLElement>('.app__stale mndw-button');

    expect(systemAttempts).toBe(previousAttempts + 1);
    expect(fetchProjected).toHaveBeenCalledTimes(3);
    expect(retryButton?.hasAttribute('disabled')).toBe(true);

    resolveProjectionRetry?.(projectedTelemetrySnapshot());
    await flushPromises();

    expect(host.querySelector('.app__stale')?.textContent).toContain('Not updated since 10:00');
    expect(host.querySelector('.app__stale mndw-button')?.hasAttribute('disabled')).toBe(true);

    pendingLiveRetry.error(new Error('live Retry failed'));
    await flushPromises();

    expect(host.querySelector('.app__stale')?.textContent).toContain('Not updated since 10:00');
    expect(host.querySelector('.app__stale mndw-button')?.hasAttribute('disabled')).toBe(false);

    app.unmount();
    host.remove();
  });

  it('keeps a live stale notice after switching to a fresh durable range', async () => {
    vi.setSystemTime(new Date(2025, 10, 15, 9, 42));

    let systemAttempts = 0;
    const queue = (query: RciQuery): Observable<unknown> => {
      if (query.path === 'show.system') {
        systemAttempts += 1;

        if (systemAttempts > 1) {
          return throwError(() => new Error('live refresh failed'));
        }
      }

      return successfulResponse(query);
    };
    const {app, host} = mountWidgetContext(createContext(queue));

    await flushPromises();
    vi.advanceTimersByTime(30_000);
    await flushPromises();

    expect(host.querySelector('.app__stale')?.textContent).toContain('Not updated since 09:42');

    changeRange(host, '7d');
    await flushPromises();

    expect(host.querySelectorAll('.load-bar-chart')).toHaveLength(2);
    expect(host.querySelector('.app__stale')?.textContent).toContain('Not updated since 09:42');

    app.unmount();
    host.remove();
  });

  it('tracks durable projection freshness separately from live refreshes', async () => {
    vi.setSystemTime(new Date(2025, 10, 15, 10, 0));

    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(projectedTelemetrySnapshot())
      .mockRejectedValueOnce(new Error('scheduled projection failed'))
      .mockResolvedValue(projectedTelemetrySnapshot());
    const ctx = createContext(successfulResponse);

    (ctx.telemetry as unknown as {fetchProjected: typeof fetchProjected}).fetchProjected = fetchProjected;

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();
    changeRange(host, '7d');
    await flushPromises();

    vi.advanceTimersByTime(15 * 60_000);
    await flushPromises();

    const notice = host.querySelector<HTMLElement>('.app__stale');
    const uptimeLabel = [...host.querySelectorAll('.app__label')].find((label) =>
      label.textContent?.includes('Uptime')
    );
    const uptimeValue = uptimeLabel?.nextElementSibling;

    expect(staleNoticeState(notice)).toEqual({tone: 'warning', liveRole: 'status', action: 'actions'});
    expect(notice?.textContent).toContain('Not updated since 10:00');
    expect(host.querySelectorAll('.load-bar-chart')).toHaveLength(2);
    expect(uptimeValue?.textContent).not.toContain('≈');

    vi.advanceTimersByTime(30_000);
    await flushPromises();

    expect(host.querySelector('.app__stale')?.textContent).toContain('Not updated since 10:00');

    host.querySelector<HTMLElement>('.app__stale mndw-button')?.click();
    await flushPromises();

    expect(fetchProjected).toHaveBeenLastCalledWith('7d', expect.objectContaining({signal: expect.any(AbortSignal)}));
    expect(host.querySelector('.app__stale')).toBeNull();

    app.unmount();
    host.remove();
  });

  it('ignores an in-flight projection Retry after switching durable ranges', async () => {
    vi.setSystemTime(new Date(2025, 10, 15, 9, 42));

    let resolveRetry: ((value: ProjectedSnapshot) => void) | undefined;
    const retryRequest = new Promise<ProjectedSnapshot>((resolve) => {
      resolveRetry = resolve;
    });
    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(projectedTelemetrySnapshot())
      .mockRejectedValueOnce(new Error('scheduled projection failed'))
      .mockImplementationOnce(() => retryRequest)
      .mockResolvedValueOnce(projectedTelemetrySnapshot(projectionEnd + 1_000));
    const ctx = createContext(successfulResponse);

    (ctx.telemetry as unknown as {fetchProjected: typeof fetchProjected}).fetchProjected = fetchProjected;

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();
    changeRange(host, '7d');
    await flushPromises();
    vi.advanceTimersByTime(15 * 60_000);
    await flushPromises();

    host.querySelector<HTMLElement>('.app__stale mndw-button')?.click();
    await flushPromises();

    const retrySignal = fetchProjected.mock.calls[2]?.[1]?.signal;

    expect(fetchProjected).toHaveBeenCalledTimes(3);

    changeRange(host, '30d');
    await flushPromises();

    expect(retrySignal?.aborted).toBe(true);
    expect(fetchProjected).toHaveBeenLastCalledWith('30d', expect.objectContaining({signal: expect.any(AbortSignal)}));

    resolveRetry?.(projectedTelemetrySnapshot(9_000));
    await flushPromises();

    const charts = [...host.querySelectorAll('mndw-sparkline')] as Array<HTMLElement & {timeDomain?: unknown}>;
    const expectedDomain = {start: projectionEnd + 1_000 - 7 * 24 * 60 * 60 * 1000, end: projectionEnd + 1_000};

    expect(getRangeSegment(host, '30d')?.getAttribute('aria-checked')).toBe('true');
    expect(charts[0]?.timeDomain).toEqual(expectedDomain);
    expect(charts[1]?.timeDomain).toEqual(expectedDomain);

    app.unmount();
    host.remove();
  });

  it('aborts an in-flight projection Retry when unmounted', async () => {
    let resolveRetry: ((value: ProjectedSnapshot) => void) | undefined;
    const retryRequest = new Promise<ProjectedSnapshot>((resolve) => {
      resolveRetry = resolve;
    });
    const fetchProjected = vi.fn()
      .mockResolvedValueOnce(projectedTelemetrySnapshot())
      .mockRejectedValueOnce(new Error('scheduled projection failed'))
      .mockImplementationOnce(() => retryRequest);
    const ctx = createContext(successfulResponse);

    (ctx.telemetry as unknown as {fetchProjected: typeof fetchProjected}).fetchProjected = fetchProjected;

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();
    changeRange(host, '7d');
    await flushPromises();
    vi.advanceTimersByTime(15 * 60_000);
    await flushPromises();

    host.querySelector<HTMLElement>('.app__stale mndw-button')?.click();
    await flushPromises();

    const retrySignal = fetchProjected.mock.calls[2]?.[1]?.signal;

    expect(fetchProjected).toHaveBeenCalledTimes(3);
    app.unmount();
    unmountPluginContextFixtures();
    expect(retrySignal?.aborted).toBe(true);

    resolveRetry?.(projectedTelemetrySnapshot(9_000));
    await flushPromises();

    expect(host.querySelector('.app')).toBeNull();
    host.remove();
  });

  it('adds the date to an existing live stale notice after midnight', async () => {
    vi.setSystemTime(new Date(2025, 10, 15, 23, 40));

    let systemAttempts = 0;
    const queue = (query: RciQuery): Observable<unknown> => {
      if (query.path === 'show.system') {
        systemAttempts += 1;

        if (systemAttempts > 1) {
          return throwError(() => new Error('scheduled refresh failed'));
        }
      }

      return successfulResponse(query);
    };
    const {app, host} = mountWidgetContext(createContext(queue));

    await flushPromises();
    vi.advanceTimersByTime(30_000);
    await flushPromises();

    expect(host.querySelector('.app__stale')?.textContent).toContain('23:40');
    expect(host.querySelector('.app__stale')?.textContent).not.toContain('2025');

    vi.setSystemTime(new Date(2025, 10, 16, 0, 5));
    vi.advanceTimersByTime(30_000);
    await flushPromises();

    expect(host.querySelector('.app__stale')?.textContent).toContain('2025');

    app.unmount();
    host.remove();
  });

  it('uses LoadBarChart for CPU and RAM in durable ranges', async () => {
    const ctx = createContext(successfulResponse, createTestI18n(enCatalog), projectedTelemetrySnapshot());
    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();

    changeRange(document, '7d');
    await flushPromises();

    expect(document.querySelectorAll('.load-bar-chart')).toHaveLength(2);

    const charts = [...host.querySelectorAll('mndw-sparkline')] as Array<HTMLElement & {
      timeDomain?: unknown;
    }>;

    expect(charts[0]?.timeDomain).toEqual({start: projectionStart, end: projectionEnd});
    expect(charts[1]?.timeDomain).toEqual({start: projectionStart, end: projectionEnd});
    await Promise.all(charts.map(async (chart) => {
      await (chart as HTMLElement & {updateComplete?: Promise<unknown>}).updateComplete;
    }));
    expect(charts[0]?.shadowRoot?.querySelectorAll('rect.bar')).toHaveLength(1);
    expect(charts[1]?.shadowRoot?.querySelectorAll('rect.bar')).toHaveLength(1);

    changeRange(document, '30d');
    await flushPromises();

    expect(document.querySelectorAll('.load-bar-chart')).toHaveLength(2);
    app.unmount();
    host.remove();
  });

  it.each(['7d', '30d'])('shows the telemetry note only for %s when collection is off', async (range) => {
    const snapshot = {...projectedTelemetrySnapshot(), gathering: {enabled: false}};
    const ctx = createContext(successfulResponse, createTestI18n(enCatalog), snapshot);
    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();
    expect(host.querySelector('.telemetry-note')).toBeNull();

    changeRange(host, range);
    await flushPromises();

    const note = host.querySelector<HTMLElement>('.telemetry-note');
    const expectedTime = createTestI18n(enCatalog).formatDate(
      new Date(projectionEnd),
      {month: 'short', day: 'numeric'},
    );
    const link = note?.querySelector<HTMLAnchorElement>('a');

    expect(note?.getAttribute('role')).toBe('status');
    expect(note?.textContent).toContain(`The chart shows data up to ${expectedTime}.`);
    expect(link?.getAttribute('href')).toBe('/settings/general');

    const click = new MouseEvent('click', {bubbles: true, cancelable: true});

    link?.dispatchEvent(click);

    expect(click.defaultPrevented).toBe(true);
    expect(ctx.navigationCalls).toEqual([{kind: 'settings', tab: 'general'}]);

    app.unmount();
    host.remove();
  });

  it('does not show the telemetry note on live ranges', async () => {
    const snapshot = {...projectedTelemetrySnapshot(), gathering: {enabled: false}};
    const {app, host} = mountWidgetContext(createContext(successfulResponse, createTestI18n(enCatalog), snapshot));

    await flushPromises();

    for (const range of ['3m', '1h', '3h', '1d']) {
      changeRange(host, range);
      await flushPromises();
      expect(host.querySelector('.telemetry-note')).toBeNull();
    }

    app.unmount();
    host.remove();
  });

  it('shows session setup guidance and the Settings link when no persistent session is configured', async () => {
    const snapshot = {...projectedTelemetrySnapshot(), gathering: {enabled: true}, sessionConfigured: false};
    const ctx = createContext(successfulResponse, createTestI18n(enCatalog), snapshot);
    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();
    changeRange(host, '7d');
    await flushPromises();

    expect(host.querySelector('.telemetry-note')?.textContent)
      .toContain('Turn on background router access in settings to collect telemetry.');
    expect(host.querySelector('.telemetry-note a')?.getAttribute('href')).toBe('/settings/general');

    app.unmount();
    host.remove();
  });

  it('uses gathering stream updates over snapshot state and refetches the selected range', async () => {
    const gathering = new Subject<TelemetryGathering>();
    const snapshot = {...projectedTelemetrySnapshot(), gathering: {enabled: false}};
    const ctx = createContext(
      successfulResponse,
      createTestI18n(enCatalog),
      snapshot,
      undefined,
      gathering.asObservable(),
    );
    const fetchProjected = vi.spyOn(ctx.telemetry, 'fetchProjected');
    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();
    changeRange(host, '7d');
    await flushPromises();

    expect(host.querySelector('.telemetry-note')).not.toBeNull();
    expect(fetchProjected).toHaveBeenCalledTimes(1);

    gathering.next({enabled: true});
    await flushPromises();

    expect(host.querySelector('.telemetry-note')).toBeNull();
    expect(fetchProjected).toHaveBeenCalledTimes(2);

    gathering.next({enabled: false});
    await flushPromises();

    expect(host.querySelector('.telemetry-note')).not.toBeNull();
    expect(fetchProjected).toHaveBeenCalledTimes(3);

    app.unmount();
    host.remove();
  });

  it('shows the telemetry note from the gathering stream when the projection request fails', async () => {
    const ctx = createContext(
      successfulResponse,
      createTestI18n(enCatalog),
      projectedTelemetrySnapshot(),
      undefined,
      of({enabled: false}),
    );

    (ctx.telemetry as unknown as {fetchProjected: () => Promise<never>}).fetchProjected = vi.fn()
      .mockRejectedValue(new Error('projection unavailable'));

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();
    expect(host.querySelector('.telemetry-note')).toBeNull();

    changeRange(host, '7d');
    await flushPromises();

    const note = host.querySelector<HTMLElement>('.telemetry-note');

    expect(note?.textContent).toContain('Telemetry collection is off.');
    expect(note?.textContent).not.toContain('The chart shows data up to');
    expect(note?.querySelector('a')?.getAttribute('href')).toBe('/settings/general');

    app.unmount();
    host.remove();
  });

  it('does not show the telemetry note when the projection fails and gathering state is unknown', async () => {
    const ctx = createContext(successfulResponse, createTestI18n(enCatalog), projectedTelemetrySnapshot());

    (ctx.telemetry as unknown as {fetchProjected: () => Promise<never>}).fetchProjected = vi.fn()
      .mockRejectedValue(new Error('projection unavailable'));

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();
    changeRange(host, '7d');
    await flushPromises();

    expect(host.querySelector('.telemetry-note')).toBeNull();

    app.unmount();
    host.remove();
  });

  it('keeps live refreshes on the last live detail while a durable range is selected', async () => {
    const queries: RciQuery[] = [];
    const queue = vi.fn((query: RciQuery): Observable<unknown> => {
      queries.push(query);

      return successfulResponse(query);
    });
    const app = mountWidget(queue);

    await flushPromises();

    changeRange(document, '1h');
    await flushPromises();

    changeRange(document, '7d');
    await flushPromises();
    expect(getRangeSegment(document, '7d')?.getAttribute('aria-checked')).toBe('true');

    vi.advanceTimersByTime(30_000);
    await flushPromises();

    expect(queries.slice(-2)).toEqual([
      {path: 'show.system.rrd.cpu', data: {detail: 1, attribute: 'avg'}},
      {path: 'show.system.rrd.memory', data: {detail: 1, attribute: 'used'}},
    ]);

    app.unmount();
  });

  it('does not render a temperature section', async () => {
    const app = mountWidget(successfulResponse, createTestI18n(enCatalog), projectedTelemetrySnapshot());

    await flushPromises();

    expect(document.querySelectorAll('.load-bar-chart')).toHaveLength(2);
    expect(document.body.textContent).not.toContain('Temperature');

    app.unmount();
  });

  it('cleans up timers and ticker and ignores a deferred response after unmount', async () => {
    const identificationSubject = new Subject<unknown>();
    const systemSubject = new Subject<unknown>();
    const queue = vi.fn((query: RciQuery): Observable<unknown> => {
      switch (query.path) {
        case 'show.identification':
          return identificationSubject.asObservable();
        case 'show.system':
          return systemSubject.asObservable();
        default:
          return of({data: []});
      }
    });
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    const tickerSubject = new Subject<TickerTick>();
    const ticker = {
      start: vi.fn((_intervalMs: number): void => {}),
      setInterval: vi.fn((_intervalMs: number): void => {}),
      stop: vi.fn((): void => {}),
      tick$: tickerSubject.asObservable(),
      destroy: vi.fn((): void => tickerSubject.complete()),
    };
    const tickerFactory = vi.fn(() => ticker);
    const {app} = mountWidgetContext(
      createContext(queue, createTestI18n(enCatalog), projectedTelemetrySnapshot(), tickerFactory),
    );

    await flushPromises();

    app.unmount();
    unmountPluginContextFixtures();

    const callsAtUnmount = queue.mock.calls.length;

    vi.advanceTimersByTime(30_000);
    identificationSubject.next(identification);
    identificationSubject.complete();
    systemSubject.next(system);
    systemSubject.complete();
    await flushPromises();

    expect(queue).toHaveBeenCalledTimes(callsAtUnmount);
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1);
    expect(tickerFactory).toHaveBeenCalledOnce();
    expect(tickerSubject.isStopped).toBe(true);
  });

  it('calls fetchProjected with 7d when switching to the 7d range', async () => {
    const fetchProjected = vi.fn().mockResolvedValue(projectedTelemetrySnapshot());
    const ctx = createContext(successfulResponse, createTestI18n(enCatalog));

    (ctx.telemetry as unknown as {fetchProjected: typeof fetchProjected}).fetchProjected = fetchProjected;

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();

    changeRange(host, '7d');
    await flushPromises();

    expect(fetchProjected).toHaveBeenCalledWith('7d', expect.objectContaining({signal: expect.any(AbortSignal)}));

    app.unmount();
    host.remove();
  });

  it('calls fetchProjected with 30d when switching to the 30d range', async () => {
    const fetchProjected = vi.fn().mockResolvedValue(projectedTelemetrySnapshot());
    const ctx = createContext(successfulResponse, createTestI18n(enCatalog));

    (ctx.telemetry as unknown as {fetchProjected: typeof fetchProjected}).fetchProjected = fetchProjected;

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();

    changeRange(host, '30d');
    await flushPromises();

    expect(fetchProjected).toHaveBeenCalledWith('30d', expect.objectContaining({signal: expect.any(AbortSignal)}));

    app.unmount();
    host.remove();
  });

  it('stops projected loop when switching back to a live range', async () => {
    const fetchProjected = vi.fn().mockResolvedValue(projectedTelemetrySnapshot());
    const ctx = createContext(successfulResponse, createTestI18n(enCatalog));

    (ctx.telemetry as unknown as {fetchProjected: typeof fetchProjected}).fetchProjected = fetchProjected;

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();

    changeRange(host, '7d');
    await flushPromises();

    const callCount = fetchProjected.mock.calls.length;

    changeRange(host, '3m');
    await flushPromises();

    vi.advanceTimersByTime(16 * 60_000);
    await flushPromises();

    expect(fetchProjected.mock.calls.length).toBe(callCount);

    app.unmount();
    host.remove();
  });

  it('does not render stale 7d projection as 30d while 30d fetch is in flight', async () => {
    let resolveFirst: ((value: ProjectedSnapshot) => void) | undefined;
    let resolveSecond: ((value: ProjectedSnapshot) => void) | undefined;
    const fetchProjected = vi.fn()
      .mockReturnValueOnce(
        new Promise<ProjectedSnapshot>((resolve) => {
          resolveFirst = resolve;
        }),
      )
      .mockReturnValueOnce(
        new Promise<ProjectedSnapshot>((resolve) => {
          resolveSecond = resolve;
        }),
      );
    const ctx = createContext(successfulResponse, createTestI18n(enCatalog));

    (ctx.telemetry as unknown as {fetchProjected: typeof fetchProjected}).fetchProjected = fetchProjected;

    const {app, host} = mountWidgetContext(ctx);

    await flushPromises();

    changeRange(host, '7d');
    await flushPromises();
    resolveFirst?.(projectedTelemetrySnapshot());
    await flushPromises();

    const charts = [...host.querySelectorAll('mndw-sparkline')] as Array<HTMLElement & {
      timeDomain?: unknown;
    }>;

    expect(charts[0]?.timeDomain).toEqual({start: projectionStart, end: projectionEnd});
    expect(charts[1]?.timeDomain).toEqual({start: projectionStart, end: projectionEnd});

    changeRange(host, '30d');
    await flushPromises();

    expect(charts[0]?.timeDomain).toBeUndefined();
    expect(charts[1]?.timeDomain).toBeUndefined();

    resolveSecond?.(projectedTelemetrySnapshot());
    await flushPromises();
    expect(charts[0]?.timeDomain).toEqual({start: projectionStart, end: projectionEnd});
    expect(charts[1]?.timeDomain).toEqual({start: projectionStart, end: projectionEnd});

    app.unmount();
    host.remove();
  });
});
