import {Subject, firstValueFrom} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {SharedPollingService} from './shared-polling.service.js';

interface PollState {
  readonly value: number | null;
  readonly refreshing: boolean;
}

function fakeDocument(initialVisibility: DocumentVisibilityState = 'visible') {
  const listeners = new Set<EventListenerOrEventListenerObject>();
  let visibilityState = initialVisibility;
  const document = {
    get visibilityState(): DocumentVisibilityState {
      return visibilityState;
    },
    addEventListener: (_type: string, listener: EventListenerOrEventListenerObject): void => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject): void => {
      listeners.delete(listener);
    },
  } as Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;

  return {
    document,
    listenerCount: (): number => listeners.size,
    setVisibility: (next: DocumentVisibilityState): void => {
      visibilityState = next;

      for (const listener of listeners) {
        if (typeof listener === 'function') {
          listener(new Event('visibilitychange'));
        } else {
          listener.handleEvent(new Event('visibilitychange'));
        }
      }
    },
  };
}

function createPoller(options: {
  readonly read?: () => Promise<number>;
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  readonly now?: () => number;
} = {}) {
  let value: number | null = null;
  let refreshing = false;
  let readCount = 0;
  const session = new AbortController();
  const service = new SharedPollingService<number, PollState>({
    document: options.document,
    getSessionSignal: () => session.signal,
    now: options.now ?? Date.now,
    read: () => {
      readCount += 1;

      return options.read?.() ?? Promise.resolve(readCount);
    },
    state: () => ({value, refreshing}),
    onSessionReset: () => {
      value = null;
      refreshing = false;
    },
    onReadStart: () => {
      refreshing = true;
    },
    onReadSuccess: (next) => {
      value = next;
    },
    onReadError: (error) => error instanceof Error ? error : new Error('read failed'),
    onReadFinish: () => {
      refreshing = false;
    },
  });

  return {service, session, get value() {
    return value;
  }, get readCount() {
    return readCount;
  }};
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shared domain polling', () => {
  it('coalesces reads and polls at the fastest active pace', async () => {
    const reply = new Subject<number>();
    const harness = createPoller({read: () => firstValueFrom(reply)});
    let nested: Promise<number> | undefined;
    let refreshed = false;
    const slow = harness.service.watch({intervalMs: 20_000}).subscribe((state) => {
      if (!refreshed && state.refreshing) {
        refreshed = true;
        nested = harness.service.refresh();
      }
    });
    const fast = harness.service.watch({intervalMs: 5_000}).subscribe();
    const first = harness.service.refresh();

    await Promise.resolve();

    expect(harness.readCount).toBe(1);
    reply.next(1);
    reply.complete();
    await expect(first).resolves.toBe(1);
    await expect(nested).resolves.toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.readCount).toBe(2);
    fast.unsubscribe();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(harness.readCount).toBe(3);

    slow.unsubscribe();
  });

  it('does not publish a late result from a previous login session', async () => {
    const firstSession = new AbortController();
    let activeSession = firstSession;
    let finishOldRead: (value: number) => void = () => undefined;
    const oldRead = new Promise<number>((resolve) => {
      finishOldRead = resolve;
    });
    let value: number | null = null;
    let refreshing = false;
    const service = new SharedPollingService<number, PollState>({
      getSessionSignal: () => activeSession.signal,
      now: () => Date.now(),
      read: (session) => session === firstSession.signal ? oldRead : Promise.resolve(2),
      state: () => ({value, refreshing}),
      onSessionReset: () => {
        value = null;
        refreshing = false;
      },
      onReadStart: () => {
        refreshing = true;
      },
      onReadSuccess: (next) => {
        value = next;
      },
      onReadError: (error) => error instanceof Error ? error : new Error('read failed'),
      onReadFinish: () => {
        refreshing = false;
      },
    });
    const pendingOldRead = service.refresh();

    firstSession.abort();

    activeSession = new AbortController();

    await expect(service.refresh()).resolves.toBe(2);

    finishOldRead(1);
    await expect(pendingOldRead).resolves.toBe(1);
    expect(value).toBe(2);
    expect(refreshing).toBe(false);
  });

  it('does not publish a late error from a previous login session', async () => {
    const firstSession = new AbortController();
    let activeSession = firstSession;
    let rejectOldRead: (error: Error) => void = () => undefined;
    const oldRead = new Promise<number>((_resolve, reject) => {
      rejectOldRead = reject;
    });
    let value: number | null = null;
    let error: Error | null = null;
    const service = new SharedPollingService<number, PollState & {readonly error: Error | null}>({
      getSessionSignal: () => activeSession.signal,
      now: () => Date.now(),
      read: (session) => session === firstSession.signal ? oldRead : Promise.resolve(2),
      state: () => ({value, refreshing: false, error}),
      onSessionReset: () => {
        value = null;
        error = null;
      },
      onReadStart: () => undefined,
      onReadSuccess: (next) => {
        value = next;
      },
      onReadError: (cause) => {
        error = cause instanceof Error ? cause : new Error('read failed');

        return error;
      },
      onReadFinish: () => undefined,
    });
    const oldResult = expect(service.refresh()).rejects.toThrow('old session failed');

    firstSession.abort();

    activeSession = new AbortController();

    await expect(service.refresh()).resolves.toBe(2);
    rejectOldRead(new Error('old session failed'));
    await oldResult;

    expect(value).toBe(2);
    expect(error).toBeNull();
  });

  it.each([
    {label: 'below minimum', intervalMs: 1_000, expectedMs: 3_000},
    {label: 'above maximum', intervalMs: 600_000, expectedMs: 300_000},
  ])('clamps a watcher interval $label', async ({intervalMs, expectedMs}) => {
    const harness = createPoller();
    const subscription = harness.service.watch({intervalMs}).subscribe();

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(expectedMs - 1);
    expect(harness.readCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.readCount).toBe(2);

    subscription.unsubscribe();
  });

  it('pauses while hidden, refreshes once on return, and removes its listener after the last watcher', async () => {
    const visibility = fakeDocument();
    const harness = createPoller({document: visibility.document});
    const subscription = harness.service.watch({intervalMs: 3_000}).subscribe();

    await vi.advanceTimersByTimeAsync(0);
    expect(visibility.listenerCount()).toBe(1);
    visibility.setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(harness.readCount).toBe(1);

    visibility.setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.readCount).toBe(2);
    subscription.unsubscribe();
    expect(visibility.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not read when the first watcher subscribes while the tab is hidden', async () => {
    const visibility = fakeDocument('hidden');
    const harness = createPoller({document: visibility.document});
    const subscription = harness.service.watch({intervalMs: 3_000}).subscribe();

    await vi.advanceTimersByTimeAsync(30_000);

    expect(harness.readCount).toBe(0);
    visibility.setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.readCount).toBe(1);

    subscription.unsubscribe();
  });

  it('reads at once when the tab becomes visible before the watcher interval passes', async () => {
    const visibility = fakeDocument();
    const harness = createPoller({document: visibility.document});
    const subscription = harness.service.watch({intervalMs: 30_000}).subscribe();

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    visibility.setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(1_000);
    visibility.setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);

    expect(harness.readCount).toBe(2);
    subscription.unsubscribe();
  });

  it('caps the next delay at the fastest interval when the clock moves backwards', async () => {
    let clock = 0;
    const harness = createPoller({now: () => clock});
    const slow = harness.service.watch({intervalMs: 5_000}).subscribe();

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);

    clock = -20_000;

    const slower = harness.service.watch({intervalMs: 20_000}).subscribe();

    await vi.advanceTimersByTimeAsync(4_999);
    expect(harness.readCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.readCount).toBe(2);

    slow.unsubscribe();
    slower.unsubscribe();
  });

  it('re-plans the next read when a faster watcher joins', async () => {
    const harness = createPoller();
    const slow = harness.service.watch({intervalMs: 10_000}).subscribe();

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);

    const fast = harness.service.watch({intervalMs: 5_000}).subscribe();

    await vi.advanceTimersByTimeAsync(2_999);
    expect(harness.readCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.readCount).toBe(2);

    fast.unsubscribe();
    slow.unsubscribe();
  });

  it('keeps watcher changes anchored to the last read start', async () => {
    const harness = createPoller();
    const slow = harness.service.watch({intervalMs: 10_000}).subscribe();

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(2_000);

    const fast = harness.service.watch({intervalMs: 5_000}).subscribe();

    await vi.advanceTimersByTimeAsync(3_000);
    expect(harness.readCount).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    fast.unsubscribe();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(harness.readCount).toBe(3);

    slow.unsubscribe();
  });

  it('uses the default pace for a NaN interval', async () => {
    const harness = createPoller();
    const subscription = harness.service.watch({intervalMs: Number.NaN}).subscribe();

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(harness.readCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(harness.readCount).toBe(2);

    subscription.unsubscribe();
  });

  it('emits current state to a watcher before later updates', async () => {
    const harness = createPoller();

    await expect(harness.service.refresh()).resolves.toBe(1);

    const states: PollState[] = [];
    const subscription = harness.service.watch().subscribe((state) => states.push(state));

    expect(states[0]).toEqual({value: 1, refreshing: false});
    expect(states[1]).toEqual({value: 1, refreshing: true});
    subscription.unsubscribe();
  });

  it('publishes the empty state synchronously on logout', async () => {
    let activeSession = new AbortController();
    const firstSession = activeSession;
    let value: number | null = null;
    let refreshing = false;
    let readCount = 0;
    const service = new SharedPollingService<number, PollState>({
      getSessionSignal: () => activeSession.signal,
      now: () => Date.now(),
      read: () => {
        readCount += 1;

        return Promise.resolve(readCount);
      },
      state: () => ({value, refreshing}),
      onSessionReset: () => {
        value = null;
        refreshing = false;
      },
      onReadStart: () => {
        refreshing = true;
      },
      onReadSuccess: (next) => {
        value = next;
      },
      onReadError: (error) => error instanceof Error ? error : new Error('read failed'),
      onReadFinish: () => {
        refreshing = false;
      },
    });
    const states: PollState[] = [];
    const subscription = service.watch({intervalMs: 10_000}).subscribe((state) => states.push(state));

    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);

    activeSession = new AbortController();

    firstSession.abort();

    expect(states.at(-1)).toEqual({value: null, refreshing: false});
    expect(readCount).toBe(1);

    subscription.unsubscribe();
  });

  it('does not read immediately after logout', async () => {
    let activeSession = new AbortController();
    const firstSession = activeSession;
    let readCount = 0;
    const service = new SharedPollingService<number, PollState>({
      getSessionSignal: () => activeSession.signal,
      now: () => Date.now(),
      read: () => {
        readCount += 1;

        return Promise.resolve(readCount);
      },
      state: () => ({value: null, refreshing: false}),
      onSessionReset: () => undefined,
      onReadStart: () => undefined,
      onReadSuccess: () => undefined,
      onReadError: (cause) => cause instanceof Error ? cause : new Error('read failed'),
      onReadFinish: () => undefined,
    });
    const subscription = service.watch({intervalMs: 10_000}).subscribe();

    await vi.advanceTimersByTimeAsync(0);

    activeSession = new AbortController();

    firstSession.abort();

    expect(readCount).toBe(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(readCount).toBe(1);

    subscription.unsubscribe();
  });

  it('lets one refresh caller abort without canceling another caller', async () => {
    const reply = new Subject<number>();
    const harness = createPoller({read: () => firstValueFrom(reply)});
    const aborted = new AbortController();
    const waiting = new AbortController();
    const first = harness.service.refresh({signal: aborted.signal});
    const second = harness.service.refresh({signal: waiting.signal});

    await Promise.resolve();
    aborted.abort();

    await expect(first).rejects.toMatchObject({name: 'AbortError'});
    expect(harness.readCount).toBe(1);
    reply.next(42);
    reply.complete();
    await expect(second).resolves.toBe(42);
  });

  it('returns from the first read started after refreshAnew when reads exceed the watcher pace', async () => {
    const caller = new AbortController();
    let started = 0;
    const harness = createPoller({
      read: () => {
        const value = started + 1;

        started = value;

        return new Promise<number>((resolve) => {
          setTimeout(() => resolve(value), 4_000);
        });
      },
    });
    const subscription = harness.service.watch({intervalMs: 3_000}).subscribe();

    await vi.advanceTimersByTimeAsync(0);

    const initialRead = started;
    const requested = harness.service.refreshAnew(caller.signal).then(
      (value) => ({kind: 'resolved' as const, value}),
      () => ({kind: 'rejected' as const}),
    );
    const guard = new Promise<{kind: 'guard'}>((resolve) => {
      setTimeout(
        () => {
          caller.abort();
          resolve({kind: 'guard'});
        },
        20_000,
      );
    });
    const outcome = Promise.race([requested, guard]);

    await vi.advanceTimersByTimeAsync(20_000);

    expect(await outcome).toEqual({kind: 'resolved', value: initialRead + 1});

    subscription.unsubscribe();
    await vi.advanceTimersByTimeAsync(4_000);
  });

  it('rejects a stale refreshAnew caller after session replacement without spinning', async () => {
    let activeSession = new AbortController();
    const oldSession = activeSession;
    const oldReply = new Subject<number>();
    const newReply = new Subject<number>();
    let readCount = 0;
    const service = new SharedPollingService<number, PollState>({
      getSessionSignal: () => activeSession.signal,
      now: () => Date.now(),
      read: () => {
        readCount += 1;

        return firstValueFrom(readCount === 1 ? oldReply : newReply);
      },
      state: () => ({value: null, refreshing: false}),
      onSessionReset: () => undefined,
      onReadStart: () => undefined,
      onReadSuccess: () => undefined,
      onReadError: (error) => error instanceof Error ? error : new Error('read failed'),
      onReadFinish: () => undefined,
    });
    const oldRead = service.refresh();

    await Promise.resolve();

    const originalRefresh = service.refresh.bind(service);
    const rounds = vi.spyOn(service, 'refresh');
    let refreshRounds = 0;

    rounds.mockImplementation((options) => {
      refreshRounds += 1;

      if (refreshRounds >= 5) {
        activeSession.abort();

        return Promise.reject(new Error('refresh loop guard reached'));
      }

      return originalRefresh(options);
    });

    const staleCaller = service.refreshAnew(oldSession.signal);

    activeSession = new AbortController();

    oldSession.abort();

    const newRead = service.refresh();

    const newReadFinishes = (async (): Promise<void> => {
      for (let round = 0; round < 20; round += 1) {
        await Promise.resolve();
      }

      newReply.next(2);
      newReply.complete();
    })();

    await Promise.resolve();

    const staleOutcome = staleCaller.then(
      () => 'resolved',
      (error: unknown) => error instanceof Error ? error.name : 'unknown',
    );
    const loopGuard = new Promise<'loop guard'>((resolve) => {
      setTimeout(() => resolve('loop guard'), 100);
    });
    const staleResult = Promise.race([staleOutcome, loopGuard]);

    await vi.advanceTimersByTimeAsync(100);

    const staleResultValue = await staleResult;

    expect(refreshRounds).toBe(1);
    expect(readCount).toBe(2);

    oldReply.next(1);
    oldReply.complete();
    await Promise.all([oldRead, newRead, newReadFinishes]);
    expect(staleResultValue).toBe('AbortError');
  });
});
