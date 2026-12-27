import {MwsReadError, type MwsState} from '@mndw/sdk';
import type {RciManager, RciQuery} from '@rci-tools/core';
import {Observable, Subject, firstValueFrom, of, throwError} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createMwsService} from './mws.service.js';

const CONTROLLER_MAC = '02:aa:00:00:00:10';
const NODE_MAC = '02:aa:00:00:00:11';
const OTHER_MAC = '02:aa:00:00:00:12';

function member(mac: string, cid = 'node'): Record<string, unknown> {
  return {cid, mac, model: 'Mesh node'};
}

function unsupportedReply(): Record<string, unknown> {
  return {status: [{status: 'error', code: '7405600', ident: 'Mws::MemberList'}]};
}

function rciError(): Record<string, unknown> {
  return {status: [{status: 'error', code: '7400000', ident: 'Test::Failure'}]};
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

function createHarness(options: {
  readonly mode?: unknown;
  readonly version?: unknown;
  readonly identification?: unknown;
  readonly interfaces?: unknown;
  readonly members?: unknown;
  readonly getSessionSignal?: () => AbortSignal;
  readonly document?: Pick<Document, 'visibilityState' | 'addEventListener' | 'removeEventListener'>;
  readonly queue?: (queries: readonly RciQuery[]) => Observable<readonly unknown[]> | undefined;
} = {}) {
  const calls: RciQuery[][] = [];
  const replies: Record<string, unknown> = {
    'show.system.mode': options.mode ?? {active: 'router'},
    'show.version': options.version ?? {
      ndw: {components: 'mws'},
      model: 'Controller',
      title: '5.1.6',
      description: 'Home',
    },
    'show.identification': options.identification ?? {cid: 'controller-cid'},
    'show.interface': options.interfaces ?? {mac: CONTROLLER_MAC, address: '192.0.2.1'},
    'show.mws.member': options.members
      ?? [member(CONTROLLER_MAC, 'controller-cid'), member(NODE_MAC), member(OTHER_MAC, 'node-2')],
  };
  const queue = vi.fn((queries: readonly RciQuery[]): Observable<readonly unknown[]> => {
    calls.push([...queries]);

    return options.queue?.(queries) ?? of(queries.map((query) => replies[query.path ?? '']));
  });
  const session = new AbortController();
  const service = createMwsService({
    rci: {queue} as unknown as Pick<RciManager, 'queue'>,
    document: options.document,
    getSessionSignal: options.getSessionSignal ?? (() => session.signal),
    now: () => Date.now(),
  });
  const count = (path: string): number => calls.flat().filter((query) => query.path === path).length;

  return {service, calls, replies, count};
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('MWS shared read scheduling', () => {
  it('does not read without a watcher or refresh, then removes the controller row and keeps member MACs host-side', async () => {
    const {service, count, calls} = createHarness();

    expect(service.snapshot).toBeNull();
    expect(service.memberMacs.size).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(count('show.mws.member')).toBe(0);

    const snapshot = await service.refresh();

    expect(snapshot?.extenders.map(({mac}) => mac)).toEqual([NODE_MAC, OTHER_MAC]);
    expect(snapshot?.controller).toEqual({
      cid: 'controller-cid',
      mac: CONTROLLER_MAC,
      name: 'Home',
      model: 'Controller',
      firmwareVersion: '5.1.6',
      ipv4: '192.0.2.1',
    });
    expect(calls.flat().find((query) => query.path === 'show.interface')).toEqual({
      path: 'show.interface',
      data: {name: 'Bridge0'},
    });
    expect(service.snapshot?.controller?.ipv4).toBe('192.0.2.1');
    expect([...service.memberMacs]).toEqual([CONTROLLER_MAC, NODE_MAC, OTHER_MAC]);
    expect(snapshot).not.toHaveProperty('memberMacs');
  });

  it.each([
    {name: 'default interval', requested: undefined, interval: 10_000},
    {name: 'minimum interval', requested: 500, interval: 3_000},
    {name: 'maximum interval', requested: 900_000, interval: 300_000},
  ])('clamps the $name and polls at that pace', async ({requested, interval}) => {
    const {service, count} = createHarness();
    const subscription = service.watch({intervalMs: requested}).subscribe();

    await service.refresh();
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(count('show.mws.member')).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(count('show.mws.member')).toBe(2);

    subscription.unsubscribe();
  });

  it('uses the fastest active watcher and leaves the slower pace after it unsubscribes', async () => {
    const {service, count} = createHarness();
    const slow = service.watch({intervalMs: 8_000}).subscribe();
    const fast = service.watch({intervalMs: 4_000}).subscribe();

    await service.refresh();
    await vi.advanceTimersByTimeAsync(4_000);
    expect(count('show.mws.member')).toBe(2);
    fast.unsubscribe();
    await vi.advanceTimersByTimeAsync(7_999);
    expect(count('show.mws.member')).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(count('show.mws.member')).toBe(3);

    slow.unsubscribe();
  });

  it('re-plans an existing timer when a faster watcher joins', async () => {
    const {service, count} = createHarness();

    await service.refresh();

    const slow = service.watch({intervalMs: 8_000}).subscribe();
    const fast = service.watch({intervalMs: 3_000}).subscribe();

    await vi.advanceTimersByTimeAsync(2_999);
    expect(count('show.mws.member')).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(count('show.mws.member')).toBe(3);

    slow.unsubscribe();
    fast.unsubscribe();
  });

  it('uses the default pace for a NaN interval', async () => {
    const {service, count} = createHarness();
    const subscription = service.watch({intervalMs: Number.NaN}).subscribe();

    await service.refresh();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(count('show.mws.member')).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(count('show.mws.member')).toBe(2);

    subscription.unsubscribe();
  });

  it('starts a new read when the first watcher joins just after a completed refresh', async () => {
    const {service, count} = createHarness();

    await service.refresh();

    const subscription = service.watch().subscribe();

    expect(count('show.mws.member')).toBe(2);
    subscription.unsubscribe();
  });

  it('counts the next poll interval from the beginning of a slow read', async () => {
    const memberReply = new Subject<readonly unknown[]>();
    const memberStarted = new Subject<void>();
    const started = firstValueFrom(memberStarted);
    const {service, count} = createHarness({
      queue: (queries) => {
        if (queries[0]?.path === 'show.mws.member') {
          memberStarted.next();

          return memberReply;
        }

        return of(queries.map((query) =>
          query.path === 'show.system.mode'
            ? {active: 'router'}
            : {ndw: {components: 'mws'}}
        ));
      },
    });
    const subscription = service.watch({intervalMs: 3_000}).subscribe();

    await started;
    await vi.advanceTimersByTimeAsync(2_000);
    memberReply.next([[member(NODE_MAC)]]);
    memberReply.complete();
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(999);
    expect(count('show.mws.member')).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(count('show.mws.member')).toBe(2);

    subscription.unsubscribe();
  });
});

describe('MWS shared read lifecycle', () => {
  it('shares one read among refresh callers and pauses while hidden, then reads once on return', async () => {
    const memberReply = new Subject<readonly unknown[]>();
    const memberStarted = new Subject<void>();
    const memberStartedSignal = firstValueFrom(memberStarted);
    const visibility = fakeDocument('hidden');
    const {service, count} = createHarness({
      document: visibility.document,
      queue: (queries) => {
        if (queries[0]?.path === 'show.mws.member') {
          memberStarted.next();

          return memberReply;
        }

        return of(queries.map((query) =>
          query.path === 'show.system.mode'
            ? {active: 'router'}
            : {ndw: {components: 'mws'}}
        ));
      },
    });
    const subscription = service.watch().subscribe();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(count('show.system.mode')).toBe(0);
    visibility.setVisibility('visible');

    const first = service.refresh();
    const second = service.refresh();

    await memberStartedSignal;
    expect(count('show.mws.member')).toBe(1);
    memberReply.next([[member(NODE_MAC)]]);
    memberReply.complete();
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);

    subscription.unsubscribe();
  });

  it('pauses reads after a visible tab is hidden and does one read when it returns', async () => {
    const visibility = fakeDocument();
    const {service, count} = createHarness({document: visibility.document});
    const subscription = service.watch().subscribe();

    await service.refresh();
    expect(count('show.mws.member')).toBe(1);

    visibility.setVisibility('hidden');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(count('show.mws.member')).toBe(1);

    visibility.setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(count('show.mws.member')).toBe(2);

    subscription.unsubscribe();
  });

  it('removes its visibility listener and stops polling when the last watcher leaves', async () => {
    const visibility = fakeDocument();
    const {service, count} = createHarness({document: visibility.document});
    const subscription = service.watch().subscribe();

    await service.refresh();

    expect(visibility.listenerCount()).toBe(1);
    expect(count('show.mws.member')).toBe(1);
    subscription.unsubscribe();
    expect(visibility.listenerCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(count('show.mws.member')).toBe(1);
  });
});

describe('MWS login changes', () => {
  it('does not let a late read from the previous login replace the new session', async () => {
    let activeSession = new AbortController();
    let deferOldMember = true;
    const oldMemberReply = new Subject<readonly unknown[]>();
    const memberStarted = new Subject<void>();
    const memberStartedSignal = firstValueFrom(memberStarted);
    const {service, replies} = createHarness({
      getSessionSignal: () => activeSession.signal,
      queue: (queries) => {
        if (queries[0]?.path === 'show.mws.member' && deferOldMember) {
          deferOldMember = false;

          memberStarted.next();

          return oldMemberReply;
        }

        return undefined;
      },
    });
    const oldRead = service.refresh();

    await memberStartedSignal;

    activeSession = new AbortController();
    replies['show.version'] = {ndw: {components: 'mws'}, model: 'New controller', title: '5.1',
      description: 'New session'};
    replies['show.identification'] = {cid: 'new-controller'};
    replies['show.interface'] = {mac: CONTROLLER_MAC, address: '192.0.2.2'};
    replies['show.mws.member'] = [member(NODE_MAC, 'new-node')];

    await expect(service.refresh()).resolves.toMatchObject({extenders: [{cid: 'new-node'}]});

    const newSnapshot = service.snapshot;

    oldMemberReply.next([[member(OTHER_MAC, 'old-node')]]);
    oldMemberReply.complete();
    await expect(oldRead).rejects.toMatchObject({name: 'AbortError'});

    expect(service.snapshot).toBe(newSnapshot);
    expect(service.snapshot?.extenders.map(({cid}) => cid)).toEqual(['new-node']);
  });

  it('clears support, snapshot, members, error, and controller facts as soon as the session ends', async () => {
    let activeSession = new AbortController();
    let rejectController = false;
    const {service, replies} = createHarness({
      getSessionSignal: () => activeSession.signal,
      queue: (queries) => {
        if (rejectController && queries.some((query) => query.path === 'show.identification')) {
          return throwError(() => new Error('controller unavailable'));
        }

        return of(queries.map((query) => replies[query.path ?? '']));
      },
    });
    const states: MwsState[] = [];
    const subscription = service.watch().subscribe((state) => states.push(state));

    await service.refresh();

    const priorSnapshot = service.snapshot;

    replies['show.mws.member'] = {wrong: 'shape'};

    await expect(service.refresh()).rejects.toMatchObject({code: 'SHAPE'});
    expect(states.at(-1)?.error?.code).toBe('SHAPE');

    activeSession.abort();

    activeSession = new AbortController();

    expect(service.support).toEqual({kind: 'unknown'});
    expect(service.snapshot).toBeNull();
    expect(service.memberMacs.size).toBe(0);
    expect(states.at(-1)).toMatchObject({support: {kind: 'unknown'}, snapshot: null, error: null});

    rejectController = true;
    replies['show.mws.member'] = [member(NODE_MAC, 'new-node')];

    await expect(service.refresh()).resolves.toMatchObject({controller: null, extenders: [{cid: 'new-node'}]});
    expect(service.snapshot?.controller).toBeNull();
    expect(priorSnapshot?.controller?.cid).toBe('controller-cid');

    subscription.unsubscribe();
  });

  it('handles a session abort even when no later read starts', async () => {
    const session = new AbortController();
    const {service} = createHarness({getSessionSignal: () => session.signal});
    const states: MwsState[] = [];
    const subscription = service.watch().subscribe((state) => states.push(state));

    await service.refresh();

    session.abort();

    expect(states.at(-1)).toMatchObject({support: {kind: 'unknown'}, snapshot: null, error: null, refreshing: false});
    subscription.unsubscribe();
  });

  it('does not read from the login form when a watcher unmounts after logout', async () => {
    let activeSession = new AbortController();
    const {service, count} = createHarness({getSessionSignal: () => activeSession.signal});
    const subscription = service.watch().subscribe();

    await service.refresh();

    const readsBeforeLogout = count('show.mws.member');

    activeSession.abort();

    activeSession = new AbortController();

    expect(service.snapshot).toBeNull();
    subscription.unsubscribe();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(count('show.mws.member')).toBe(readsBeforeLogout);
  });
});

describe('MWS support', () => {
  it('does not request members for a non-controller or unknown support, and retries unknown on the next read', async () => {
    const mode: unknown = {active: 'extender'};
    const {service, count} = createHarness({
      queue: (queries) => of(queries.map((query) => query.path === 'show.system.mode' ? mode : undefined)),
    });

    await expect(service.refresh()).resolves.toBeNull();
    expect(service.support).toEqual({kind: 'not-controller', reason: 'not-router-mode'});
    expect(count('show.mws.member')).toBe(0);
    expect(count('show.version')).toBe(0);

    const unknownHarness = createHarness({
      version: {ndw: {components: 'mws'}, model: 'Controller', title: '5.1', description: 'Home'},
    });

    unknownHarness.replies['show.system.mode'] = rciError();

    const stateErrors: unknown[] = [];

    unknownHarness.service.watch().subscribe({error: (error) => stateErrors.push(error)});
    await expect(unknownHarness.service.refresh()).rejects.toMatchObject({code: 'NO_ANSWER'});

    unknownHarness.replies['show.system.mode'] = {active: 'router'};

    await unknownHarness.service.refresh();

    expect(unknownHarness.service.support).toEqual({kind: 'controller'});
    expect(unknownHarness.count('show.system.mode')).toBe(2);
    expect(unknownHarness.count('show.mws.member')).toBe(1);
    expect(stateErrors).toEqual([]);
  });

  it('retries a failed version read instead of keeping unknown until another login', async () => {
    const {service, replies, count} = createHarness();

    replies['show.version'] = rciError();

    await expect(service.refresh()).rejects.toMatchObject({code: 'NO_ANSWER'});
    expect(service.support).toEqual({kind: 'unknown'});
    expect(count('show.mws.member')).toBe(0);

    replies['show.version'] = {ndw: {components: 'easyconfig,mws'}, model: 'Controller', title: '5.1',
      description: 'Home'};

    await service.refresh();

    expect(service.support).toEqual({kind: 'controller'});
    expect(count('show.version')).toBe(2);
    expect(count('show.mws.member')).toBe(1);
  });

  it('turns the device unsupported response into one error and stops asking for members', async () => {
    const {service, count} = createHarness({members: unsupportedReply()});

    await expect(service.refresh()).rejects.toMatchObject({name: 'MwsReadError', code: 'UNSUPPORTED'});
    expect(service.support).toEqual({kind: 'not-controller', reason: 'no-mws-component'});
    await expect(service.refresh()).resolves.toBeNull();

    expect(count('show.mws.member')).toBe(1);
    expect(count('show.system.mode')).toBe(1);
  });

  it('freezes support so one consumer cannot change the shared result', async () => {
    const {service} = createHarness();

    await service.refresh();

    expect(() => Object.assign(service.support, {kind: 'not-controller'})).toThrow();
    expect(service.support).toEqual({kind: 'controller'});
  });

  it('clears the last snapshot and member MACs after an unsupported response', async () => {
    const {service, replies} = createHarness();

    await service.refresh();
    expect(service.snapshot).not.toBeNull();
    expect(service.memberMacs.size).toBeGreaterThan(0);

    replies['show.mws.member'] = unsupportedReply();

    await expect(service.refresh()).rejects.toMatchObject({code: 'UNSUPPORTED'});

    expect(service.support).toEqual({kind: 'not-controller', reason: 'no-mws-component'});
    expect(service.snapshot).toBeNull();
    expect(service.memberMacs.size).toBe(0);
  });
});

describe('MWS read failures', () => {
  it('keeps the last controller facts when its read fails and never fails a good member list', async () => {
    const {service, replies} = createHarness();
    const firstSnapshot = await service.refresh();

    replies['show.interface'] = rciError();

    await expect(service.refresh()).resolves.toMatchObject({controller: firstSnapshot?.controller});
    expect(service.snapshot?.controller?.ipv4).toBe('192.0.2.1');

    const blankHarness = createHarness({interfaces: rciError()});
    const blankSnapshot = await blankHarness.service.refresh();

    expect(blankSnapshot?.controller).toBeNull();
    expect(blankSnapshot?.extenders).toHaveLength(3);
  });

  it('keeps the last snapshot on read errors, keeps watch alive, and clears the error after a good read', async () => {
    const {service, replies} = createHarness();
    const states: MwsState[] = [];
    const watchErrors: unknown[] = [];
    const subscription = service.watch().subscribe({next: (state) => states.push(state), error: (error) =>
      watchErrors.push(error)});
    const snapshot = await service.refresh();

    replies['show.mws.member'] = {wrong: 'shape'};

    await expect(service.refresh()).rejects.toBeInstanceOf(MwsReadError);
    expect(states.at(-1)).toMatchObject({snapshot, error: {code: 'SHAPE'}, refreshing: false});
    expect(watchErrors).toEqual([]);

    replies['show.mws.member'] = [member(NODE_MAC)];

    await service.refresh();
    expect(states.at(-1)).toMatchObject({snapshot: {extenders: [{mac: NODE_MAC}]}, error: null});

    subscription.unsubscribe();
  });

  it('rejects an aborted refresh with AbortError', async () => {
    const {service, count} = createHarness();
    const controller = new AbortController();

    controller.abort();

    await expect(service.refresh({signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
    expect(count('show.system.mode')).toBe(0);
  });

  it('keeps the list when the targeted interface answer has no Bridge0 facts', async () => {
    const {service} = createHarness({interfaces: {Bridge1: {mac: CONTROLLER_MAC, address: '192.0.2.1'}}});

    const snapshot = await service.refresh();

    expect(snapshot?.controller).toBeNull();
    expect(snapshot?.extenders).toHaveLength(3);
  });

  it('normalizes an unspecified controller address to null', async () => {
    const {service} = createHarness({interfaces: {mac: CONTROLLER_MAC, address: '0.0.0.0'}});

    await expect(service.refresh()).resolves.toMatchObject({controller: {mac: CONTROLLER_MAC, ipv4: null}});
  });

  it('turns a transport rejection into MwsReadError', async () => {
    const transportError = new Error('device link closed');
    const {service} = createHarness({queue: () => throwError(() => transportError)});

    await expect(service.refresh()).rejects.toMatchObject({
      name: 'MwsReadError',
      code: 'NO_ANSWER',
      cause: transportError,
    });
  });

  it('aborts a running refresh when its session signal ends', async () => {
    const session = new AbortController();
    const memberReply = new Subject<readonly unknown[]>();
    const memberStarted = new Subject<void>();
    const started = firstValueFrom(memberStarted);
    const {service} = createHarness({
      getSessionSignal: () => session.signal,
      queue: (queries) => {
        if (queries[0]?.path === 'show.mws.member') {
          memberStarted.next();

          return memberReply;
        }

        return of(queries.map((query) =>
          query.path === 'show.system.mode'
            ? {active: 'router'}
            : {ndw: {components: 'mws'}}
        ));
      },
    });
    const pending = service.refresh();

    await started;
    session.abort();

    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
  });

  it('keeps the list when the controller facts request rejects', async () => {
    const {service} = createHarness({
      queue: (queries) =>
        queries.some((query) => query.path === 'show.identification')
          ? throwError(() => new Error('controller facts failed'))
          : undefined,
    });

    await expect(service.refresh()).resolves.toMatchObject({
      controller: null,
      extenders: [{mac: CONTROLLER_MAC}, {mac: NODE_MAC}, {mac: OTHER_MAC}],
    });
  });

  it('emits a first watch state and publishes refreshing while a read is pending', async () => {
    const memberReply = new Subject<readonly unknown[]>();
    const memberStarted = new Subject<void>();
    const started = firstValueFrom(memberStarted);
    const {service} = createHarness({
      queue: (queries) => {
        if (queries[0]?.path === 'show.mws.member') {
          memberStarted.next();

          return memberReply;
        }

        return of(queries.map((query) =>
          query.path === 'show.system.mode'
            ? {active: 'router'}
            : {ndw: {components: 'mws'}}
        ));
      },
    });
    const states: MwsState[] = [];
    const subscription = service.watch().subscribe((state) => states.push(state));

    expect(states[0]).toMatchObject({support: {kind: 'unknown'}, snapshot: null, refreshing: false});
    await started;
    expect(states.at(-1)?.refreshing).toBe(true);
    memberReply.next([[member(NODE_MAC)]]);
    memberReply.complete();
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toMatchObject({refreshing: false, snapshot: {extenders: [{mac: NODE_MAC}]}});

    subscription.unsubscribe();
  });

  it('does not emit null to snapshot$ for a non-controller read', async () => {
    const {service} = createHarness({mode: {active: 'extender'}});
    const snapshots: unknown[] = [];
    const subscription = service.snapshot$.subscribe((snapshot) => snapshots.push(snapshot));

    await expect(service.refresh()).resolves.toBeNull();
    expect(snapshots).toEqual([]);

    subscription.unsubscribe();
  });

  it('emits a successful snapshot to snapshot$', async () => {
    const {service} = createHarness();
    const snapshots: unknown[] = [];
    const subscription = service.snapshot$.subscribe((snapshot) => snapshots.push(snapshot));

    const snapshot = await service.refresh();

    expect(snapshots).toEqual([snapshot]);

    subscription.unsubscribe();
  });

  it('deep-freezes snapshots and their nested values', async () => {
    const {service} = createHarness();
    const snapshot = await service.refresh();
    const controller = snapshot?.controller;

    if (snapshot === null || controller === null || controller === undefined) {
      throw new Error('test controller snapshot was missing');
    }

    expect(() => (snapshot.extenders as unknown[]).push({})).toThrow();
    expect(() => Object.assign(controller, {mac: OTHER_MAC})).toThrow();
    expect(() => Object.assign(snapshot.issues, {length: 1})).toThrow();
  });
});
