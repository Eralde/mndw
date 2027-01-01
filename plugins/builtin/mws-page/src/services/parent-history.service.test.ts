import {TestBed} from '@angular/core/testing';
import type {BackendClient, Ticker, TickerTick} from '@mndw/sdk';
import {type TestBackend, createTestBackend, testBackendErrors} from '@mndw/sdk/testing';
import {Subject} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MWSD_BACKEND, PLUGIN_TIMERS} from '../tokens';
import {
  PARENT_HISTORY_FOLLOW_UPS_MS,
  PARENT_HISTORY_POLL_INTERVAL_MS,
  PARENT_HISTORY_STALE_LIMIT_MS,
  ParentHistoryService,
} from './parent-history.service';

interface FakeTicker extends Ticker {
  readonly start: ReturnType<typeof vi.fn>;
  readonly stop: ReturnType<typeof vi.fn>;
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

const EXTENDER = '02:7d:4a:91:c3:21';
const answer = (since: number): object => ({
  state: 'ok',
  since,
  events: [],
  nodes: {[EXTENDER]: {parent: '', since: 0, recent: {samples: 0}, parents: []}},
});

const setHidden = (hidden: boolean): void => {
  Object.defineProperty(document, 'hidden', {configurable: true, value: hidden});
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('ParentHistoryService', () => {
  let ticker: FakeTicker;
  let reads: number;
  let reply: () => object | Promise<object>;
  let backend: TestBackend;

  const makeService = (client: BackendClient | null = backend): ParentHistoryService => {
    TestBed.configureTestingModule({
      providers: [
        ParentHistoryService,
        {provide: MWSD_BACKEND, useValue: client},
        {provide: PLUGIN_TIMERS, useValue: {createTicker: () => ticker}},
      ],
    });

    return TestBed.inject(ParentHistoryService);
  };
  const settle = (): Promise<void> => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-23T12:00:00Z'));
    TestBed.resetTestingModule();

    ticker = fakeTicker();
    reads = 0;
    reply = () => answer(1_790_000_000 + reads);
    backend = createTestBackend({
      history: () => {
        reads += 1;

        return reply();
      },
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    setHidden(false);
    vi.useRealTimers();
  });

  it('makes no request until somebody asks', async () => {
    const service = makeService();

    await settle();

    expect(reads).toBe(0);
    expect(service.status()).toBe('idle');
    expect(ticker.start).not.toHaveBeenCalled();
  });

  it('reads at once for the first lease, then on every tick of the minute ticker', async () => {
    const service = makeService();

    service.watch('table');
    expect(service.status()).toBe('loading');
    await settle();

    expect(service.status()).toBe('ready');
    expect(service.history()?.since).toBe(1_790_000_001);
    expect(ticker.start).toHaveBeenCalledExactlyOnceWith(PARENT_HISTORY_POLL_INTERVAL_MS);

    ticker.fire();
    await settle();

    expect(reads).toBe(2);
    expect(service.history()?.since).toBe(1_790_000_002);
  });

  it('reads again when a drawer opens, but not for a second table lease', async () => {
    const service = makeService();

    service.watch('table');
    await settle();
    service.watch('table');
    await settle();

    expect(reads).toBe(1);

    service.watch('drawer');
    await settle();

    expect(reads).toBe(2);
    expect(ticker.start).toHaveBeenCalledTimes(1);
  });

  it('does not start a second read while one is in flight', async () => {
    let release: () => void = () => undefined;

    reply = () =>
      new Promise((resolve) => {
        release = () => resolve(answer(1));
      });

    const service = makeService();

    service.watch('drawer');
    service.refresh();
    ticker.fire();
    await settle();

    expect(reads).toBe(1);

    release();
    await settle();

    expect(service.status()).toBe('ready');
  });

  it('keeps polling until the last lease ends, then stops the ticker and later ticks do nothing', async () => {
    const service = makeService();
    const endTable = service.watch('table');

    await settle();

    const endDrawer = service.watch('drawer');

    await settle();
    endDrawer();
    endDrawer();

    expect(ticker.stop).not.toHaveBeenCalled();

    endTable();
    ticker.fire();
    await settle();

    expect(ticker.stop).toHaveBeenCalledTimes(1);
    expect(reads).toBe(2);
  });

  it('drops a read that is still running when the last lease ends', async () => {
    reply = () => new Promise<object>(() => undefined);

    const service = makeService();
    const end = service.watch('drawer');

    await settle();
    end();
    await settle();

    expect(service.status()).toBe('idle');
    expect(service.history()).toBeNull();
  });

  it('stops while the page is hidden, and reads at once when it is visible again', async () => {
    const service = makeService();

    service.watch('table');
    await settle();
    setHidden(true);

    expect(ticker.stop).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(PARENT_HISTORY_POLL_INTERVAL_MS * 3);
    expect(reads).toBe(1);

    setHidden(false);
    await settle();

    expect(reads).toBe(2);
    expect(ticker.start).toHaveBeenCalledTimes(2);
  });

  describe('when the drawer\'s node changes', () => {
    it('reads at once, after 5 s and after 25 s, starts the waits anew on a new change, and does not poll faster', async () => {
      const service = makeService();
      const [first, second] = PARENT_HISTORY_FOLLOW_UPS_MS;

      expect(PARENT_HISTORY_FOLLOW_UPS_MS).toEqual([5_000, 25_000]);

      service.watch('drawer');
      await settle();
      service.nodeChanged();
      await settle();

      expect(reads).toBe(2);

      await vi.advanceTimersByTimeAsync(first - 1);

      expect(reads).toBe(2);

      await vi.advanceTimersByTimeAsync(1);

      expect(reads).toBe(3);

      // A new change after the first repeat: its own two repeats follow, and the old second one does not.
      service.nodeChanged();
      await settle();

      expect(reads).toBe(4);

      await vi.advanceTimersByTimeAsync(first);

      expect(reads).toBe(5);

      // The old second repeat would come here, 25 s after the first change; the new one is 25 s after the second.
      await vi.advanceTimersByTimeAsync(second - 2 * first);

      expect(reads).toBe(5);

      await vi.advanceTimersByTimeAsync(first);

      expect(reads).toBe(6);

      await vi.advanceTimersByTimeAsync(PARENT_HISTORY_POLL_INTERVAL_MS);

      expect(reads).toBe(6);
    });

    it('does nothing without a lease, while the page is hidden, or after the last lease ended', async () => {
      const service = makeService();

      service.nodeChanged();
      await vi.advanceTimersByTimeAsync(PARENT_HISTORY_FOLLOW_UPS_MS[1]);

      expect(reads).toBe(0);

      const end = service.watch('drawer');

      await settle();
      setHidden(true);
      service.nodeChanged();
      await vi.advanceTimersByTimeAsync(PARENT_HISTORY_FOLLOW_UPS_MS[1]);

      expect(reads).toBe(1);

      setHidden(false);
      await settle();
      service.nodeChanged();
      await settle();
      end();
      await vi.advanceTimersByTimeAsync(PARENT_HISTORY_FOLLOW_UPS_MS[1]);

      expect(reads).toBe(3);
    });

    it('leaves no follow-up pending once the service is destroyed', async () => {
      const service = makeService();

      service.watch('drawer');
      await settle();
      service.nodeChanged();
      await settle();

      expect(vi.getTimerCount()).toBeGreaterThan(0);

      TestBed.resetTestingModule();

      expect(vi.getTimerCount()).toBe(0);
    });

    it('skips the follow-up when the page became hidden meanwhile', async () => {
      const service = makeService();

      service.watch('drawer');
      await settle();
      service.nodeChanged();
      await settle();
      setHidden(true);
      await vi.advanceTimersByTimeAsync(PARENT_HISTORY_FOLLOW_UPS_MS[1]);

      expect(reads).toBe(2);
    });
  });

  it('does not start polling for a lease taken while the page is hidden until it is visible', async () => {
    const service = makeService();

    setHidden(true);
    service.watch('table');
    await settle();

    expect(reads).toBe(0);
    expect(ticker.start).not.toHaveBeenCalled();

    setHidden(false);
    await settle();

    expect(reads).toBe(1);
  });

  it('ignores a visibility change when nobody holds a lease', async () => {
    makeService();

    setHidden(true);
    setHidden(false);
    await settle();

    expect(reads).toBe(0);
    expect(ticker.start).not.toHaveBeenCalled();
  });

  it('reports extra features off without any request or timer when there is no backend', async () => {
    const service = makeService(null);

    service.watch('drawer');
    await settle();
    setHidden(true);
    setHidden(false);
    await settle();

    expect(service.status()).toBe('extra-features-off');
    expect(service.history()).toBeNull();
    expect(ticker.start).not.toHaveBeenCalled();
    expect(reads).toBe(0);
  });

  it('reports extra features off when the backend is disabled, and clears the history', async () => {
    const service = makeService();

    service.watch('drawer');
    await settle();
    expect(service.history()).not.toBeNull();

    reply = () => testBackendErrors.disabled('history');

    service.refresh();
    await settle();

    expect(service.status()).toBe('extra-features-off');
    expect(service.history()).toBeNull();
  });

  it('keeps the last good history for three minutes of failed reads, then drops it', async () => {
    const service = makeService();

    service.watch('drawer');
    await settle();

    reply = () => ({state: 'broken'});

    await vi.advanceTimersByTimeAsync(PARENT_HISTORY_STALE_LIMIT_MS - 1);
    ticker.fire();
    await settle();

    expect(service.status()).toBe('error');
    expect(service.history()?.since).toBe(1_790_000_001);

    await vi.advanceTimersByTimeAsync(1);
    ticker.fire();
    await settle();

    expect(service.status()).toBe('error');
    expect(service.history()).toBeNull();
  });

  it('recovers on retry after an error', async () => {
    reply = () => ({state: 'broken'});

    const service = makeService();

    service.watch('drawer');
    await settle();
    expect(service.status()).toBe('error');

    reply = () => answer(5);

    service.refresh();
    await settle();

    expect(service.status()).toBe('ready');
    expect(service.history()?.since).toBe(5);
  });

  it('destroys its ticker and stops reading with the page', async () => {
    const service = makeService();

    service.watch('table');
    await settle();
    TestBed.resetTestingModule();

    service.refresh();
    ticker.fire();
    await settle();

    expect(ticker.destroy).toHaveBeenCalledTimes(1);
    expect(reads).toBe(1);

    setHidden(true);
    setHidden(false);
    await settle();

    expect(reads).toBe(1);
  });
});
