// @vitest-environment happy-dom
import {type RciManager, type RciQuery} from '@rci-tools/core';
import {ClientsReadError, type ClientsSnapshot} from '@mndw/sdk';
import {Subject, of, switchMap, take, throwError} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ClientsService} from './clients.service.js';

const START = Date.UTC(2026, 11, 26);
const CLIENT_MAC = '02:00:00:00:00:01';
const CLIENT_LIST = {host: [{mac: CLIENT_MAC, active: true}]};

interface Harness {
  readonly service: ClientsService;
  readonly calls: string[];
  readonly requests: Array<RciQuery | readonly RciQuery[]>;
  readonly fail: (path: string, error: Error) => void;
  readonly recover: (path: string) => void;
  readonly reply: (path: string, value: unknown) => void;
  readonly newSession: () => void;
  readonly abortSession: () => void;
  readonly hold: (gate: Subject<void> | null) => void;
}

function createHarness(options: {
  readonly mode?: string;
  readonly components?: readonly string[];
  readonly document?: Document;
} = {}): Harness {
  const calls: string[] = [];
  const requests: Array<RciQuery | readonly RciQuery[]> = [];
  const replies = new Map<string, unknown>([
    ['probe', {found: true, permitted: true}],
    ['show.device-list', CLIENT_LIST],
    ['show.system.mode', {active: options.mode ?? 'other'}],
    ['show.mws.member', []],
    ['show.sc.known.host', {Desk: {mac: CLIENT_MAC}}],
    ['show.sc.ip.dhcp.host', {host: []}],
    ['show.interface', {}],
  ]);
  const failures = new Map<string, Error>();
  let session = new AbortController();
  let gate: Subject<void> | null = null;
  const queue = vi.fn((request: RciQuery | readonly RciQuery[]) => {
    requests.push(request);

    const isBatch = Array.isArray(request);
    const queries = isBatch ? request as readonly RciQuery[] : [request as RciQuery];

    calls.push(...queries.map((query) => query.path));

    const failed = queries.find((query) => failures.has(query.path));

    if (failed !== undefined) {
      return throwError(() => failures.get(failed.path));
    }

    const values = queries.map((query) => replies.get(query.path));
    const answer = of(isBatch ? values : values[0]);

    return gate !== null && calls.filter((path) => path === 'show.device-list').length === 1
        && queries.some((query) => query.path === 'show.device-list')
      ? gate.pipe(take(1), switchMap(() => answer))
      : answer;
  });
  const execute = vi.fn((queries: readonly RciQuery[]) => {
    calls.push(...queries.map((query) => `write:${query.path}`));

    return of(queries.map(() => ({status: [{status: 'message', code: '0', message: 'ok'}]})));
  });
  const service = new ClientsService({
    rci: {queue, execute} as unknown as RciManager,
    document: options.document,
    getDeviceInfo: () => ({components: options.components ?? []}),
    getSessionSignal: () => session.signal,
    now: () => START,
  });

  return {
    service,
    calls,
    requests,
    fail: (path, error): void => {
      failures.set(path, error);
    },
    recover: (path): void => {
      failures.delete(path);
    },
    reply: (path, value): void => {
      replies.set(path, value);
    },
    newSession: (): void => {
      session = new AbortController();
    },
    abortSession: (): void => {
      session.abort();
    },
    hold: (next): void => {
      gate = next;
    },
  };
}

function count(calls: readonly string[], path: string): number {
  return calls.filter((entry) => entry === path).length;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shared clients watcher', () => {
  it('uses the fastest watcher pace, then returns to the slower pace', async () => {
    const harness = createHarness();
    const slow = harness.service.watch({intervalMs: 20_000}).subscribe();
    const fast = harness.service.watch({intervalMs: 5_000}).subscribe();

    await harness.service.refresh();
    expect(count(harness.calls, 'show.device-list')).toBe(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(count(harness.calls, 'show.device-list')).toBe(2);

    fast.unsubscribe();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(count(harness.calls, 'show.device-list')).toBe(2);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(count(harness.calls, 'show.device-list')).toBe(3);

    slow.unsubscribe();
  });

  it('shares one read with a watcher that refreshes from its state callback', async () => {
    const harness = createHarness();
    let triggered = false;
    let nested: Promise<ClientsSnapshot> | undefined;
    const subscription = harness.service.watch({intervalMs: 60_000}).subscribe((state) => {
      if (!triggered && state.refreshing) {
        triggered = true;
        nested = harness.service.refresh();
      }
    });
    const first = await harness.service.refresh();

    await expect(nested).resolves.toBe(first);
    expect(count(harness.calls, 'show.device-list')).toBe(1);
    subscription.unsubscribe();
  });

  it('keeps polling at the shared pace while short watchers come and go', async () => {
    const harness = createHarness();
    const steady = harness.service.watch({intervalMs: 10_000}).subscribe();

    await harness.service.refresh();
    expect(count(harness.calls, 'show.device-list')).toBe(1);

    for (let index = 0; index < 3; index += 1) {
      await vi.advanceTimersByTimeAsync(5_000);

      const short = harness.service.watch({intervalMs: 10_000}).subscribe();

      await vi.advanceTimersByTimeAsync(2_500);
      short.unsubscribe();
      await vi.advanceTimersByTimeAsync(2_500);
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(count(harness.calls, 'show.device-list')).toBe(4);
    steady.unsubscribe();
  });

  it('reads at once when a faster watcher joins after its interval has passed', async () => {
    const harness = createHarness();
    const slow = harness.service.watch({intervalMs: 60_000}).subscribe();

    await harness.service.refresh();
    expect(count(harness.calls, 'show.device-list')).toBe(1);
    await vi.advanceTimersByTimeAsync(10_000);

    const fast = harness.service.watch({intervalMs: 3_000}).subscribe();

    await vi.advanceTimersByTimeAsync(0);
    expect(count(harness.calls, 'show.device-list')).toBe(2);
    fast.unsubscribe();
    slow.unsubscribe();
  });

  it.each([
    {name: 'below 3 seconds', requested: 1_000, clamped: 3_000},
    {name: 'above 5 minutes', requested: 600_000, clamped: 5 * 60_000},
  ])('clamps a watcher interval $name', async ({requested, clamped}) => {
    const harness = createHarness();
    const subscription = harness.service.watch({intervalMs: requested}).subscribe();

    await harness.service.refresh();
    expect(count(harness.calls, 'show.device-list')).toBe(1);

    await vi.advanceTimersByTimeAsync(clamped - 1);
    expect(count(harness.calls, 'show.device-list')).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(count(harness.calls, 'show.device-list')).toBe(2);
    subscription.unsubscribe();
  });

  it('reads at once for the first watcher even when the last read is recent', async () => {
    const harness = createHarness();

    await harness.service.refresh();
    expect(count(harness.calls, 'show.device-list')).toBe(1);
    await vi.advanceTimersByTimeAsync(100);

    const subscription = harness.service.watch({intervalMs: 10_000}).subscribe();

    await vi.advanceTimersByTimeAsync(0);
    expect(count(harness.calls, 'show.device-list')).toBe(2);
    subscription.unsubscribe();
  });

  it('caps the next delay at the fastest interval when the clock moves back', async () => {
    const harness = createHarness();
    const first = harness.service.watch({intervalMs: 10_000}).subscribe();

    await harness.service.refresh();
    expect(count(harness.calls, 'show.device-list')).toBe(1);

    vi.setSystemTime(START - 60 * 60_000);

    const second = harness.service.watch({intervalMs: 10_000}).subscribe();

    await vi.advanceTimersByTimeAsync(9_999);
    expect(count(harness.calls, 'show.device-list')).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(count(harness.calls, 'show.device-list')).toBe(2);
    second.unsubscribe();
    first.unsubscribe();
  });

  it('keeps polling after a session is replaced during a read without reading on logout', async () => {
    const calls: string[] = [];
    const listReplies = [new Subject<unknown[]>(), new Subject<unknown[]>()];
    let listIndex = 0;
    const queue = vi.fn((request: readonly RciQuery[]) => {
      const path = request[0]?.path ?? '';

      calls.push(path);

      if (path === 'probe') {
        return of([{found: true, permitted: true}]);
      }

      if (path === 'show.device-list') {
        const reply = listReplies[listIndex];

        listIndex += 1;

        return reply ?? throwError(() => new Error('unexpected list read'));
      }

      return of([undefined]);
    });
    let session = new AbortController();
    const service = new ClientsService({
      rci: {queue} as unknown as RciManager,
      getDeviceInfo: () => ({components: []}),
      getSessionSignal: () => session.signal,
    });
    const subscription = service.watch({intervalMs: 10_000}).subscribe();

    await vi.advanceTimersByTimeAsync(0);
    expect(count(calls, 'show.device-list')).toBe(1);

    session.abort();

    session = new AbortController();

    await vi.advanceTimersByTimeAsync(9_999);
    expect(count(calls, 'show.device-list')).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(0);
    expect(count(calls, 'show.device-list')).toBe(2);

    listReplies[1]?.next([CLIENT_LIST]);
    await vi.advanceTimersByTimeAsync(0);
    subscription.unsubscribe();
    listReplies[0]?.complete();
    listReplies[1]?.complete();
  });

  it('pauses while hidden and reads once when the tab becomes visible', async () => {
    const isolatedDocument = document.implementation.createHTMLDocument();
    let visibility: DocumentVisibilityState = 'visible';

    Object.defineProperty(
      isolatedDocument,
      'visibilityState',
      {
        configurable: true,
        get: () => visibility,
      },
    );

    const harness = createHarness({document: isolatedDocument});
    const subscription = harness.service.watch({intervalMs: 3_000}).subscribe();

    await harness.service.refresh();
    expect(count(harness.calls, 'show.device-list')).toBe(1);

    visibility = 'hidden';

    isolatedDocument.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(count(harness.calls, 'show.device-list')).toBe(1);

    visibility = 'visible';

    isolatedDocument.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
    expect(count(harness.calls, 'show.device-list')).toBe(2);

    subscription.unsubscribe();
  });
});

describe('clients reads', () => {
  it('drops the previous snapshot when the auth session changes', async () => {
    const harness = createHarness();
    const first = await harness.service.refresh();

    expect(harness.service.snapshot).toBe(first);

    harness.newSession();

    expect(harness.service.snapshot).toBeNull();

    const next = await harness.service.refresh();

    expect(next).not.toBe(first);
    expect(next.readAt).toBe(START);
    expect(count(harness.calls, 'probe')).toBe(2);
    expect(count(harness.calls, 'show.device-list')).toBe(2);
  });

  it('sends nothing when the auth session has already ended', async () => {
    const harness = createHarness();

    harness.abortSession();

    await expect(harness.service.refresh()).rejects.toMatchObject({name: 'AbortError'});
    expect(harness.calls).toEqual([]);
  });

  it('keeps the last good snapshot, publishes an error, and clears it on the next good read', async () => {
    const harness = createHarness();
    const states: Array<{snapshot: unknown; error: unknown}> = [];
    const subscription = harness.service.watch({intervalMs: 60_000}).subscribe((state) => states.push(state));
    const first = await harness.service.refresh();

    harness.fail('show.device-list', new Error('device offline'));

    await expect(harness.service.refresh()).rejects.toBeInstanceOf(ClientsReadError);

    expect(harness.service.snapshot).toBe(first);
    expect(states.at(-1)).toMatchObject({snapshot: first, error: {code: 'NO_ANSWER'}});

    harness.recover('show.device-list');

    const next = await harness.service.refresh();

    expect(next).not.toBe(first);
    expect(harness.service.snapshot).toBe(next);
    expect(states.at(-1)).toMatchObject({snapshot: next, error: null});
    subscription.unsubscribe();
  });

  it('reads mesh members on a controller and moves those MACs to extenders', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});

    harness.reply('show.mws.member', [{mac: CLIENT_MAC}]);

    const snapshot = await harness.service.refresh();

    expect(count(harness.calls, 'show.mws.member')).toBe(1);
    expect(snapshot.clients).toEqual([]);
    expect(snapshot.extenders.map((client) => client.mac)).toEqual([CLIENT_MAC]);
  });

  it('asks the system mode again after a failed answer', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});

    harness.reply('show.mws.member', [{mac: CLIENT_MAC}]);
    harness.fail('show.system.mode', new Error('device busy'));

    const first = await harness.service.refresh();

    expect(first.extenders).toEqual([]);
    expect(count(harness.calls, 'show.system.mode')).toBe(1);
    expect(count(harness.calls, 'show.mws.member')).toBe(0);

    harness.recover('show.system.mode');

    const second = await harness.service.refresh();

    expect(second.extenders).toHaveLength(1);
    expect(count(harness.calls, 'show.system.mode')).toBe(2);
    expect(count(harness.calls, 'show.mws.member')).toBe(1);
  });

  it.each([
    {name: 'extender mode', mode: 'extender', components: ['mws']},
    {name: 'without the MWS component', mode: 'router', components: []},
  ])('does not request mesh members for $name', async ({mode, components}) => {
    const harness = createHarness({mode, components});

    await harness.service.refresh();
    await harness.service.refresh();

    expect(count(harness.calls, 'show.system.mode')).toBe(1);
    expect(count(harness.calls, 'show.mws.member')).toBe(0);
  });
});

describe('Wake on LAN', () => {
  it('sends nothing for an invalid MAC', async () => {
    const harness = createHarness();

    await expect(harness.service.wake('not-a-mac')).rejects.toMatchObject({code: 'INVALID_MAC'});

    expect(harness.calls).toEqual([]);
  });

  it('sends the lowercase MAC and resolves when the device accepts', async () => {
    const harness = createHarness();

    harness.reply('ip.hotspot.wake', {status: []});

    await expect(harness.service.wake('02:7D:4A:91:C3:54')).resolves.toBeUndefined();

    expect(harness.requests).toEqual([{path: 'ip.hotspot.wake', data: {mac: '02:7d:4a:91:c3:54'}}]);
  });

  it('maps a device error to REFUSED and preserves its reason', async () => {
    const harness = createHarness();

    harness.reply('ip.hotspot.wake', {status: [{status: 'error', message: 'host not found'}]});

    await expect(harness.service.wake('02:00:00:00:00:01')).rejects.toMatchObject({
      code: 'REFUSED',
      reason: 'host not found',
    });

    expect(harness.calls).toEqual(['ip.hotspot.wake']);
  });
});

describe('client settings', () => {
  it('reads the client list again after the write', async () => {
    const harness = createHarness();

    await harness.service.refresh();

    harness.calls.length = 0;

    const result = await harness.service.apply(CLIENT_MAC, [{kind: 'name', name: 'Laptop'}]);

    expect(harness.calls).toEqual([
      'show.sc.known.host',
      'show.sc.ip.dhcp.host',
      'show.interface',
      'write:known.host',
      'write:system.configuration.save',
      'show.device-list',
    ]);
    expect(result).toMatchObject({kind: 'written', unconfirmed: [{change: 0, fields: ['name']}]});
  });

  it('starts that read after one already in flight, which may predate the write', async () => {
    const harness = createHarness();
    const held = new Subject<void>();

    harness.hold(held);

    const early = harness.service.refresh();
    const applied = harness.service.apply(CLIENT_MAC, [{kind: 'name', name: 'Laptop'}]);

    await vi.advanceTimersByTimeAsync(0);

    expect(count(harness.calls, 'show.device-list')).toBe(1);

    harness.hold(null);
    held.next();

    await early;
    await applied;

    expect(count(harness.calls, 'show.device-list')).toBe(2);
    expect(harness.calls.lastIndexOf('show.device-list')).toBeGreaterThan(harness.calls.indexOf('write:known.host'));
  });

  it('forgets what it wrote when a new session starts', async () => {
    const harness = createHarness();

    await harness.service.apply(CLIENT_MAC, [{kind: 'name', name: 'Laptop'}]);

    await expect(harness.service.settings(CLIENT_MAC)).resolves.toMatchObject({name: 'Laptop'});

    harness.newSession();

    await expect(harness.service.settings(CLIENT_MAC)).resolves.toMatchObject({name: 'Desk'});
  });
});
