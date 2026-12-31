// @vitest-environment happy-dom
import {NEVER, Observable, Subject, of, throwError} from 'rxjs';
import {flushSync, mount, settled, unmount} from 'svelte';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {OverlayConfirmOptions, PluginI18n, RciBackgroundProcess, Ticker, TickerTick} from '@mndw/sdk';
import {type TestPluginContext, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import enCatalog from '../i18n/en.json';
import type {SystemLogApi, SystemLogStream} from './system-log-api';
import type {NormalizedLogRecord} from './log-types';
import SystemLogPage from './SystemLogPage.svelte';
import systemLogPageSource from './SystemLogPage.svelte?raw';

const pluginContexts: Array<{unmount(): void}> = [];

function createIntervalTicker(): Ticker {
  const ticks = new Subject<TickerTick>();
  let intervalMs = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const stop = (): void => {
    if (timer !== undefined) {
      globalThis.clearInterval(timer);

      timer = undefined;
    }
  };

  const start = (nextIntervalMs: number): void => {
    intervalMs = nextIntervalMs;

    stop();

    timer = globalThis.setInterval(
      () => {
        ticks.next({timestamp: Date.now(), drift: 0});
      },
      intervalMs,
    );
  };

  return {
    start,
    setInterval: (nextIntervalMs): void => {
      if (timer !== undefined) {
        start(nextIntervalMs);
      } else {
        intervalMs = nextIntervalMs;
      }
    },
    stop,
    tick$: ticks.asObservable(),
    destroy: (): void => {
      stop();
      ticks.complete();
    },
  };
}

function record(id: number, text = `record ${id}`): NormalizedLogRecord {
  return {id, timestamp: 'Aug  1 12:00:00', ident: 'system', level: 'Info', label: 'Info', text};
}

function process(): {value: RciBackgroundProcess; abort: ReturnType<typeof vi.fn>} {
  const abort = vi.fn(() => true);

  return {
    value: {
      data$: NEVER,
      done$: new Subject(),
      state$: new Subject(),
      abort,
    } as unknown as RciBackgroundProcess,
    abort,
  };
}

interface StreamSession {
  stream: SystemLogStream;
  data: Subject<NormalizedLogRecord[]>;
  done: Subject<void>;
  abort: ReturnType<typeof vi.fn>;
}

function streamSession(): StreamSession {
  const data = new Subject<NormalizedLogRecord[]>();
  const done = new Subject<void>();
  const abort = vi.fn(() => true);
  const backgroundProcess = {
    data$: data.asObservable(),
    done$: done.asObservable(),
    state$: NEVER,
    abort,
  } as unknown as RciBackgroundProcess;

  return {
    stream: {process: backgroundProcess, data$: data.asObservable()},
    data,
    done,
    abort,
  };
}

function reconnectingApi(snapshot: () => Observable<NormalizedLogRecord[]> = () => NEVER): {
  api: SystemLogApi;
  sessions: StreamSession[];
  showLogOnce: ReturnType<typeof vi.fn>;
  startLogStream: ReturnType<typeof vi.fn>;
} {
  const sessions: StreamSession[] = [];
  const showLogOnce = vi.fn(snapshot);
  const startLogStream = vi.fn(() => {
    const nextSession = streamSession();

    sessions.push(nextSession);

    return nextSession.stream;
  });

  return {
    api: {showLogOnce, startLogStream, clearLog: () => of({})},
    sessions,
    showLogOnce,
    startLogStream,
  };
}

function mountLogPage(
  target: HTMLElement,
  api: SystemLogApi,
  options: {confirm?: (options: OverlayConfirmOptions) => Promise<boolean>; i18n?: PluginI18n} = {},
): {app: ReturnType<typeof mount>; page: TestPluginContext['page']} {
  const fixture = createTestPluginContext({
    kind: 'page',
    timers: {createTicker: createIntervalTicker},
    overlay: {confirm: options.confirm ?? (() => Promise.resolve(false))},
  });

  pluginContexts.push(fixture);
  document.body.appendChild(target);

  const app = mount(
    SystemLogPage,
    {
      target,
      props: {
        api,
        overlay: fixture.context.overlay,
        i18n: options.i18n ?? createTestI18n(enCatalog),
        timers: fixture.context.timers,
        page: fixture.context.page,
      },
    },
  );

  return {app, page: fixture.page};
}

function unmountPluginContexts(): void {
  for (const fixture of pluginContexts) {
    fixture.unmount();
  }

  pluginContexts.length = 0;
}

function changingI18n(): {i18n: PluginI18n; setLocale(locale: 'en' | 'ru'): void} {
  const messages = {
    en: {
      'action.download': 'Download log',
      'filter.label': 'Filters',
      'status': {connection: {connected: 'Connected'}},
    },
    ru: {
      'action.download': 'Скачать журнал',
      'filter.label': 'Фильтры',
      'status': {connection: {connected: 'Подключено'}},
    },
  };
  const i18n = createTestI18n(messages.en);

  return {
    i18n,
    setLocale: (nextLocale) => {
      i18n.setLocale(nextLocale, messages[nextLocale]);
    },
  };
}

function trackedObservable<T>(value: T, counters: {subscriptions: number; unsubscriptions: number}): Observable<T> {
  return new Observable<T>((subscriber) => {
    counters.subscriptions += 1;

    subscriber.next(value);

    return () => {
      counters.unsubscriptions += 1;
    };
  });
}

describe('SystemLogPage lifecycle', () => {
  let host: HTMLElement;

  afterEach(() => {
    unmountPluginContexts();
    host?.remove();
  });

  it('updates mounted translated controls when locale changes', () => {
    host = document.createElement('div');

    document.body.appendChild(host);

    const streamProcess = process().value;
    const api: SystemLogApi = {
      showLogOnce: () => NEVER,
      startLogStream: () => ({process: streamProcess, data$: NEVER}),
      clearLog: () => of({}),
    };
    const changing = changingI18n();
    const {app, page} = mountLogPage(host, api, {i18n: changing.i18n});

    flushSync();
    expect(page.actions[0]?.label).toBe('Download log');
    expect(host.querySelector('[data-connection-status]')?.textContent).toContain('Connected');

    changing.setLocale('ru');
    flushSync();

    expect(page.actions[0]?.label).toBe('Скачать журнал');
    expect(host.querySelector('[data-connection-status]')?.textContent).toContain('Подключено');
    expect(host.querySelector('[data-filter-panel]')?.textContent).toContain('Фильтры');
    void unmount(app);
  });

  it('subscribes to snapshot and stream and tears both down with process abort', async () => {
    host = document.createElement('div');

    document.body.appendChild(host);

    const snapshotCounters = {subscriptions: 0, unsubscriptions: 0};
    const streamCounters = {subscriptions: 0, unsubscriptions: 0};
    const streamSetup = process();
    const streamProcess = streamSetup.value;
    const api: SystemLogApi = {
      showLogOnce: () => trackedObservable([record(1)], snapshotCounters),
      startLogStream: () => ({process: streamProcess, data$: trackedObservable([record(2)], streamCounters)}),
      clearLog: () => of({}),
    };

    const {app, page} = mountLogPage(host, api);

    flushSync();
    expect(snapshotCounters.subscriptions).toBe(1);
    expect(streamCounters.subscriptions).toBe(1);
    expect(host.querySelector('[data-system-log-page]')).not.toBeNull();

    expect(host.querySelector('.system-log-page__header [data-filter-panel]')).not.toBeNull();
    expect(host.querySelector('.system-log-page > [data-filter-panel]')).toBeNull();
    expect(page.actions.map((action) => action.label)).toEqual(['Download log', 'Clear log']);
    expect(page.actions[0]?.showLabel).toBe(true);
    expect(page.actions[1]?.showLabel).toBe(true);
    expect(page.actions[0]?.danger).toBeUndefined();
    expect(page.actions[1]?.danger).toBe(true);
    expect(host.querySelector('[data-download-log]')).toBeNull();
    expect(host.querySelector('[data-clear-log]')).toBeNull();
    expect(host.textContent).not.toMatch(/refresh/i);

    await unmount(app);

    expect(snapshotCounters.unsubscriptions).toBe(1);
    expect(streamCounters.unsubscriptions).toBe(1);
    expect(streamSetup.abort).toHaveBeenCalledTimes(1);
    expect(page.actions).toEqual([]);
  });

  it('renders loaded and filtered counts and only autoscrolls when near bottom', async () => {
    host = document.createElement('div');

    document.body.appendChild(host);

    const snapshot$ = new Subject<NormalizedLogRecord[]>();
    const stream$ = new Subject<NormalizedLogRecord[]>();
    const streamProcess = process().value;
    const api: SystemLogApi = {
      showLogOnce: () => snapshot$.asObservable(),
      startLogStream: () => ({process: streamProcess, data$: stream$.asObservable()}),
      clearLog: () => of({}),
    };
    const {app, page} = mountLogPage(host, api);

    flushSync();

    const viewport = host.querySelector<HTMLElement>('[data-log-viewport]');

    expect(viewport?.getAttribute('role')).toBe('region');
    expect(viewport?.shadowRoot?.querySelector<HTMLElement>('.layer')?.hidden).toBe(false);
    expect(viewport?.querySelector(':scope > .system-log-page__rows')).not.toBeNull();
    expect(viewport?.style.getPropertyValue('overscroll-behavior')).toBe('contain');

    const scrollTo = vi.fn();
    let scrollTop = 32;
    let clientHeight = 68;
    let scrollHeight = 100;

    Object.defineProperties(
      viewport,
      {
        scrollTop: {configurable: true, get: () => scrollTop},
        clientHeight: {configurable: true, get: () => clientHeight},
        scrollHeight: {configurable: true, get: () => scrollHeight},
        scrollTo: {configurable: true, value: scrollTo},
      },
    );

    stream$.next([record(1)]);
    await settled();
    await vi.waitFor(() => expect(scrollTo).toHaveBeenCalledWith({top: 100}));
    expect(host.querySelector('[data-loaded-count]')?.textContent).toContain('1');
    expect(host.querySelector('[data-filtered-count]')?.textContent).toContain('1');
    expect(host.querySelector('[data-filter-panel]')?.textContent).toContain('Showing 1 of 1 items');

    scrollTop = 0;
    scrollHeight = 200;

    stream$.next([record(2)]);
    await settled();
    await vi.waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(1));
    expect(scrollTo).toHaveBeenCalledTimes(1);

    scrollTop = 100;
    clientHeight = 68;

    stream$.next([record(3)]);
    await settled();
    await vi.waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(2));
    expect(scrollTo).toHaveBeenCalledTimes(2);

    expect(page.actions.map((action) => action.id)).toEqual(['download', 'clear']);
    expect(host.textContent).not.toMatch(/refresh/i);

    await unmount(app);
  });

  it('stays at the end when the log gets lower, but not when the reader has scrolled up', async () => {
    const resized: (() => void)[] = [];

    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly callback: () => void;

        constructor(callback: () => void) {
          this.callback = callback;
        }

        public observe(element: Element): void {
          if (element.hasAttribute('data-log-viewport')) {
            resized.push(this.callback);
          }
        }

        public unobserve(): void {}

        public disconnect(): void {}
      },
    );

    host = document.createElement('div');

    document.body.append(host);

    const {app} = mountLogPage(host, reconnectingApi().api);

    flushSync();

    const viewport = host.querySelector<HTMLElement>('[data-log-viewport]');
    const scrollTo = vi.fn();
    let scrollTop = 60;

    Object.defineProperties(
      viewport,
      {
        scrollTop: {configurable: true, get: () => scrollTop},
        clientHeight: {configurable: true, value: 40},
        scrollHeight: {configurable: true, value: 100},
        scrollTo: {configurable: true, value: scrollTo},
      },
    );

    resized.forEach((notify) => notify());

    expect(scrollTo).toHaveBeenCalledWith({top: 100});

    scrollTo.mockClear();

    scrollTop = 0;

    viewport?.dispatchEvent(new Event('scroll'));
    resized.forEach((notify) => notify());

    expect(scrollTo).not.toHaveBeenCalled();

    await unmount(app);

    vi.unstubAllGlobals();
  });

  it.each(['touchend', 'touchcancel'])('keeps the log still under a finger and follows again on %s', async (ending) => {
    host = document.createElement('div');

    document.body.appendChild(host);

    const stream$ = new Subject<NormalizedLogRecord[]>();
    const api: SystemLogApi = {
      showLogOnce: () => of([]),
      startLogStream: () => ({process: process().value, data$: stream$.asObservable()}),
      clearLog: () => of({}),
    };
    const {app} = mountLogPage(host, api);

    flushSync();

    const viewport = host.querySelector<HTMLElement>('[data-log-viewport]');
    const scrollTo = vi.fn();

    Object.defineProperties(
      viewport,
      {
        scrollTop: {configurable: true, value: 32},
        clientHeight: {configurable: true, value: 68},
        scrollHeight: {configurable: true, value: 100},
        scrollTo: {configurable: true, value: scrollTo},
      },
    );

    viewport?.dispatchEvent(new Event('touchstart', {bubbles: true}));
    stream$.next([record(1)]);
    await settled();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(scrollTo).not.toHaveBeenCalled();

    viewport?.dispatchEvent(new Event(ending, {bubbles: true}));

    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({top: 100});

    await unmount(app);
  });

  it('clears local state only after confirmation and successful RCI response', async () => {
    host = document.createElement('div');

    document.body.appendChild(host);

    const clear$ = new Subject<unknown>();
    const stream$ = new Subject<NormalizedLogRecord[]>();
    const clearLog = vi.fn(() => clear$.asObservable());
    const streamProcess = process().value;
    const api: SystemLogApi = {
      showLogOnce: () => of([record(1, 'old')]),
      startLogStream: () => ({process: streamProcess, data$: stream$.asObservable()}),
      clearLog,
    };
    const confirm = vi.fn(() => Promise.resolve(true));
    const {app, page} = mountLogPage(host, api, {confirm});

    await settled();
    page.click('clear');
    await vi.waitFor(() => expect(clearLog).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalledWith({
      title: 'Clear system log',
      message: 'Clear all records from the device system log?',
      confirmLabel: 'Clear log',
      danger: true,
    });
    clear$.next({success: true});
    await vi.waitFor(() => expect(host.querySelector('[data-loaded-count]')?.textContent).toContain('0'));
    expect(host.querySelector('[data-loaded-count]')?.textContent).toContain('0');

    stream$.next([record(1, 'fresh after clear')]);
    await settled();
    expect(host.textContent).toContain('fresh after clear');

    await unmount(app);
  });

  it('does not call clear for cancellation and preserves records on failure', async () => {
    host = document.createElement('div');

    document.body.appendChild(host);

    const clearLog = vi.fn(() => throwError(() => new Error('clear failed')));
    const streamProcess = process().value;
    const api: SystemLogApi = {
      showLogOnce: () => of([record(1, 'preserve me')]),
      startLogStream: () => ({process: streamProcess, data$: NEVER}),
      clearLog,
    };
    const {app, page} = mountLogPage(host, api, {confirm: () => Promise.resolve(false)});

    await settled();
    page.click('clear');
    await settled();
    expect(clearLog).not.toHaveBeenCalled();
    expect(host.textContent).toContain('preserve me');
    await unmount(app);

    host = document.createElement('div');

    document.body.appendChild(host);

    const {app: failedApp, page: failedPage} = mountLogPage(host, api, {confirm: () => Promise.resolve(true)});

    await settled();
    failedPage.click('clear');
    await vi.waitFor(() => expect(host.textContent).toMatch(/clear failed/i));
    expect(host.textContent).toContain('preserve me');
    expect(host.querySelector('[data-clear-error]')?.textContent).toMatch(/clear failed/i);
    expect(host.querySelector('[data-connection-status]')?.textContent).toContain('Connected');
    await unmount(failedApp);
  });

  it('clears a prior clear failure after a later clear succeeds', async () => {
    host = document.createElement('div');

    const clearLog = vi.fn()
      .mockImplementationOnce(() => throwError(() => new Error('clear failed')))
      .mockImplementationOnce(() => of({success: true}));
    const api: SystemLogApi = {
      showLogOnce: () => NEVER,
      startLogStream: () => ({process: process().value, data$: NEVER}),
      clearLog,
    };
    const {app, page} = mountLogPage(host, api, {confirm: () => Promise.resolve(true)});

    await settled();
    page.click('clear');
    await vi.waitFor(() => expect(host.querySelector('[data-clear-error]')).not.toBeNull());
    page.click('clear');
    await vi.waitFor(() => expect(clearLog).toHaveBeenCalledTimes(2));

    expect(host.querySelector('[data-clear-error]')).toBeNull();
    await unmount(app);
  });
});

describe('SystemLogPage stream reconnection', () => {
  let host: HTMLElement;

  afterEach(() => {
    vi.useRealTimers();
    unmountPluginContexts();
    host?.remove();
  });

  it('restarts the stream and snapshot after a stream error and reconciles duplicate rows', async () => {
    vi.useFakeTimers();

    const snapshots = [
      of([record(1), record(2)]),
      of([record(1), record(2), record(3)]),
    ];
    const setup = reconnectingApi(() => snapshots.shift() ?? NEVER);

    host = document.createElement('div');

    const {app} = mountLogPage(host, setup.api);

    flushSync();
    setup.sessions[0]?.data.next([record(1), record(2)]);
    setup.sessions[0]?.data.error(new Error('stream closed'));
    flushSync();

    expect(host.querySelector('[data-reconnect-countdown]')?.textContent).toContain('1 s');

    await vi.advanceTimersByTimeAsync(1000);
    flushSync();
    setup.sessions[1]?.data.next([record(2), record(3), record(4)]);
    flushSync();

    expect(setup.startLogStream).toHaveBeenCalledTimes(2);
    expect(setup.showLogOnce).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[data-loaded-count]')?.textContent).toContain('4');
    expect(host.querySelectorAll('[data-log-id]')).toHaveLength(4);

    await unmount(app);
  });

  it('does not put the countdown or Reconnect action inside the live region', async () => {
    vi.useFakeTimers();

    const setup = reconnectingApi();

    host = document.createElement('div');

    const {app} = mountLogPage(host, setup.api);

    flushSync();
    setup.sessions[0]?.data.error(new Error('stream closed'));
    flushSync();
    vi.advanceTimersByTime(1000);
    flushSync();
    setup.sessions[1]?.data.error(new Error('stream closed again'));
    flushSync();

    const status = host.querySelector('[role="status"]');
    const countdown = host.querySelector('[data-reconnect-countdown]');

    expect(status?.querySelector('[data-reconnect]')).toBeNull();
    expect(status?.textContent?.trim()).toBe('Reconnecting');
    expect(status?.textContent).not.toContain('2 s');
    expect(countdown?.closest('[role="status"]')).toBeNull();
    expect(countdown?.textContent).toContain('2 s');

    vi.advanceTimersByTime(1000);
    flushSync();

    expect(host.querySelector('[role="status"]')).toBe(status);
    expect(status?.textContent?.trim()).toBe('Reconnecting');
    expect(host.querySelector('[data-reconnect-countdown]')?.textContent).toContain('1 s');
    expect(host.querySelector('[data-reconnect]')?.closest('[role="status"]')).toBeNull();
    await unmount(app);
  });
});

describe('SystemLogPage scrollbar contract', () => {
  it('leaves the bar to the shared scrollbar and keeps the row layout off the viewport', () => {
    expect(systemLogPageSource).not.toMatch(/::-webkit-scrollbar|scrollbar-color|scrollbar-width/u);
    expect(systemLogPageSource).not.toMatch(/\.system-log-page__viewport\s*\{[^}]*display:/su);
    expect(systemLogPageSource).toMatch(/\.system-log-page__rows\s*\{[^}]*display:\s*flex/su);
  });

  it('wraps connection content and long errors on narrow layouts', () => {
    expect(systemLogPageSource).toMatch(/\.system-log-page__connection\s*\{[^}]*flex-wrap:\s*wrap/su);
    expect(systemLogPageSource).toMatch(/\.system-log-page__connection-error\s*\{[^}]*overflow-wrap:\s*anywhere/su);
  });
});
