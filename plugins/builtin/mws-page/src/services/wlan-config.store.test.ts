import {TestBed} from '@angular/core/testing';
import type {Ticker, TickerTick} from '@mndw/sdk';
import {Subject} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {loadFixture} from '../fixtures/load';
import {PLUGIN_TIMERS, RCI_MANAGER} from '../tokens';
import {
  WLAN_CONFIG_REFRESH_INTERVAL_MS,
  WLAN_CONFIG_RETRY_DELAY_MS,
  WLAN_CONFIG_STALE_LIMIT_MS,
  WlanConfigStore,
} from './wlan-config.store';

interface FakeTicker extends Ticker {
  readonly start: ReturnType<typeof vi.fn>;
  readonly destroy: ReturnType<typeof vi.fn>;
  fire(): void;
}

function fakeTicker(): FakeTicker {
  const ticks = new Subject<TickerTick>();

  return {
    start: vi.fn(),
    setInterval: vi.fn(),
    stop: vi.fn(),
    tick$: ticks.asObservable(),
    destroy: vi.fn(),
    fire: () => ticks.next({timestamp: Date.now(), drift: 0}),
  };
}

const wlanAnswer = (): unknown => loadFixture('show-sc-mws-wlan.json');
const interfaceAnswer = (): unknown => loadFixture('show-sc-interface-radius.json');

describe('WlanConfigStore', () => {
  let query: ReturnType<typeof vi.fn>;
  let ticker: FakeTicker;

  beforeEach(() => {
    TestBed.resetTestingModule();

    ticker = fakeTicker();
    query = vi.fn(() => Promise.resolve([wlanAnswer(), interfaceAnswer()]));

    TestBed.configureTestingModule({
      providers: [
        WlanConfigStore,
        {provide: RCI_MANAGER, useValue: {query}},
        {provide: PLUGIN_TIMERS, useValue: {createTicker: () => ticker}},
      ],
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  const makeStore = (): WlanConfigStore => TestBed.inject(WlanConfigStore);

  it('loads the networks and the RADIUS segments in one batch when it starts', async () => {
    const store = makeStore();

    expect(store.state()).toBe('idle');
    expect(store.security()).toBeNull();

    store.start();

    expect(store.state()).toBe('loading');
    await vi.waitFor(() => expect(store.state()).toBe('ready'));

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toEqual([{path: 'show.sc.mws.wlan'}, {path: 'show.sc.interface'}]);
    expect(store.security()?.networks.map((network) => network.id)).toEqual([
      'DEFAULT__',
      'Guest__',
      'Office__',
      'Open__',
    ]);
    expect([...store.security()?.radiusSegments ?? []]).toEqual(['Bridge2']);
  });

  it('reads again every five minutes', async () => {
    const store = makeStore();

    store.start();
    await vi.waitFor(() => expect(store.state()).toBe('ready'));

    expect(WLAN_CONFIG_REFRESH_INTERVAL_MS).toBe(300_000);
    expect(ticker.start).toHaveBeenCalledExactlyOnceWith(300_000);

    ticker.fire();
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
  });

  it('starts only once', async () => {
    const store = makeStore();

    store.start();
    store.start();
    await vi.waitFor(() => expect(store.state()).toBe('ready'));

    expect(query).toHaveBeenCalledTimes(1);
    expect(ticker.start).toHaveBeenCalledTimes(1);
  });

  it('does nothing on refresh before it is started', () => {
    makeStore().refresh();

    expect(query).not.toHaveBeenCalled();
  });

  it('reads again on refresh, for example after an extender saved its settings', async () => {
    const store = makeStore();

    store.start();
    await vi.waitFor(() => expect(store.state()).toBe('ready'));

    store.refresh();
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
  });

  it('runs one more read after the one in flight when a refresh is asked meanwhile', async () => {
    const releases: (() => void)[] = [];

    query.mockImplementation(() =>
      new Promise((resolve) => {
        releases.push(() => resolve([wlanAnswer(), interfaceAnswer()]));
      })
    );

    const store = makeStore();

    store.start();
    store.refresh();
    store.refresh();
    expect(query).toHaveBeenCalledTimes(1);

    releases[0]?.();
    await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(2));
    releases[1]?.();
    await vi.waitFor(() => expect(store.state()).toBe('ready'));

    expect(query).toHaveBeenCalledTimes(2);
  });

  it('becomes unknown when the read fails, and recovers on the next read', async () => {
    query.mockRejectedValueOnce(new Error('offline'));

    const store = makeStore();

    store.start();
    await vi.waitFor(() => expect(store.state()).toBe('unknown'));
    expect(store.security()).toBeNull();

    ticker.fire();
    await vi.waitFor(() => expect(store.state()).toBe('ready'));
    expect(store.security()).not.toBeNull();
  });

  describe('when a re-read fails', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    async function started(): Promise<WlanConfigStore> {
      const store = makeStore();

      store.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.state()).toBe('ready');

      return store;
    }

    it('keeps the last good networks while the last success is under 15 minutes old', async () => {
      const store = await started();
      const good = store.security();

      query.mockRejectedValue(new Error('offline'));
      await vi.advanceTimersByTimeAsync(WLAN_CONFIG_REFRESH_INTERVAL_MS);
      ticker.fire();
      await vi.advanceTimersByTimeAsync(0);

      expect(query.mock.calls.length).toBeGreaterThan(1);
      expect(store.state()).toBe('ready');
      expect(store.security()).toBe(good);

      await vi.advanceTimersByTimeAsync(WLAN_CONFIG_REFRESH_INTERVAL_MS);
      ticker.fire();
      await vi.advanceTimersByTimeAsync(0);

      expect(store.state()).toBe('ready');
      expect(store.security()).toBe(good);
    });

    it('drops them once 15 minutes have passed without a good read', async () => {
      const store = await started();

      query.mockRejectedValue(new Error('offline'));

      for (let tick = 0; tick < 3; tick += 1) {
        await vi.advanceTimersByTimeAsync(WLAN_CONFIG_REFRESH_INTERVAL_MS);
        ticker.fire();
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(WLAN_CONFIG_STALE_LIMIT_MS).toBe(15 * 60_000);
      expect(store.state()).toBe('unknown');
      expect(store.security()).toBeNull();
    });

    it('takes the limit from the last success, not from the first failure', async () => {
      const store = await started();

      query.mockRejectedValue(new Error('offline'));
      await vi.advanceTimersByTimeAsync(WLAN_CONFIG_REFRESH_INTERVAL_MS * 2);
      ticker.fire();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.state()).toBe('ready');

      query.mockResolvedValue([wlanAnswer(), interfaceAnswer()]);
      ticker.fire();
      await vi.advanceTimersByTimeAsync(0);
      query.mockRejectedValue(new Error('offline'));
      await vi.advanceTimersByTimeAsync(WLAN_CONFIG_REFRESH_INTERVAL_MS * 2);
      ticker.fire();
      await vi.advanceTimersByTimeAsync(0);

      expect(store.state()).toBe('ready');
    });

    it('tries once more after 30 seconds, and recovers when that read works', async () => {
      const store = await started();

      query.mockRejectedValueOnce(new Error('offline'));
      store.refresh();
      await vi.advanceTimersByTimeAsync(0);
      expect(query).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(WLAN_CONFIG_RETRY_DELAY_MS - 1);
      expect(query).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(1);
      expect(query).toHaveBeenCalledTimes(3);
      expect(store.state()).toBe('ready');
    });

    it('retries only once, then waits for the next refresh', async () => {
      const store = await started();

      query.mockRejectedValue(new Error('offline'));
      store.refresh();
      await vi.advanceTimersByTimeAsync(WLAN_CONFIG_RETRY_DELAY_MS * 4);

      expect(query).toHaveBeenCalledTimes(3);
    });

    it('also retries a first read that failed, and shows unknown meanwhile', async () => {
      query.mockRejectedValueOnce(new Error('offline'));

      const store = makeStore();

      store.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.state()).toBe('unknown');
      expect(store.security()).toBeNull();

      await vi.advanceTimersByTimeAsync(WLAN_CONFIG_RETRY_DELAY_MS);
      expect(store.state()).toBe('ready');
    });

    it('does not retry after the page is gone', async () => {
      query.mockRejectedValueOnce(new Error('offline'));

      const store = makeStore();

      store.start();
      await vi.advanceTimersByTimeAsync(0);
      TestBed.resetTestingModule();
      await vi.advanceTimersByTimeAsync(WLAN_CONFIG_RETRY_DELAY_MS * 2);

      expect(query).toHaveBeenCalledTimes(1);
      expect(store.state()).toBe('unknown');
    });
  });

  it('destroys its ticker with the store', async () => {
    const store = makeStore();

    store.start();
    await vi.waitFor(() => expect(store.state()).toBe('ready'));
    expect(ticker.destroy).not.toHaveBeenCalled();

    TestBed.resetTestingModule();

    expect(ticker.destroy).toHaveBeenCalledOnce();
  });

  it.each([
    ['an error answer for the networks', [{status: 'error', message: 'denied'}, {}]],
    ['an error answer for the interfaces', [{}, {error: 'denied'}]],
    ['a missing answer', [undefined, {}]],
    ['a null answer', [{}, null]],
    ['a short batch', [{}]],
    ['a batch that is not a list', {}],
    ['networks that are not objects', [{DEFAULT__: 'text'}, {}]],
    ['interfaces that are not an object', [{}, 'text']],
  ])('becomes unknown on %s', async (_name, answer) => {
    query.mockResolvedValue(answer);

    const store = makeStore();

    store.start();
    await vi.waitFor(() => expect(store.state()).toBe('unknown'));

    expect(store.security()).toBeNull();
  });

  it('treats an empty answer as no networks, not as a failure', async () => {
    query.mockResolvedValue([{}, {}]);

    const store = makeStore();

    store.start();
    await vi.waitFor(() => expect(store.state()).toBe('ready'));

    expect(store.security()?.networks).toEqual([]);
  });

  it('keeps no key value of the raw answers in what it exposes', async () => {
    const store = makeStore();

    store.start();
    await vi.waitFor(() => expect(store.state()).toBe('ready'));

    const exposed = JSON.stringify({
      networks: store.security()?.networks,
      radius: [...store.security()?.radiusSegments ?? []],
      state: store.state(),
    });

    expect(exposed).not.toMatch(/fake-(psk|ft|secret)-value/u);
  });

  it('ignores the answer of a read that finishes after the page is gone', async () => {
    let release: () => void = () => undefined;

    query.mockImplementation(() =>
      new Promise((resolve) => {
        release = () => resolve([wlanAnswer(), interfaceAnswer()]);
      })
    );

    const store = makeStore();

    store.start();
    TestBed.resetTestingModule();
    release();
    await Promise.resolve();
    await Promise.resolve();

    expect(store.security()).toBeNull();
    expect(store.state()).toBe('loading');
  });
});
