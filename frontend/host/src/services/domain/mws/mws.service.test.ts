import {MwsReadError, type MwsState} from '@mndw/sdk';
import type {RciManager, RciQuery} from '@rci-tools/core';
import {Observable, of, throwError} from 'rxjs';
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

describe('MWS host data', () => {
  it('keeps member MACs host-side and removes the controller row from the snapshot', async () => {
    const {service, count} = createHarness();
    const snapshot = await service.refresh();

    expect(snapshot?.extenders.map(({mac}) => mac)).toEqual([NODE_MAC, OTHER_MAC]);
    expect([...service.memberMacs]).toEqual([CONTROLLER_MAC, NODE_MAC, OTHER_MAC]);
    expect(count('show.mws.member')).toBe(1);
    expect(snapshot).not.toHaveProperty('memberMacs');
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

  it('tries the member command again after a new login session', async () => {
    let activeSession = new AbortController();
    let memberReads = 0;
    const queue = vi.fn((queries: readonly RciQuery[]) =>
      of(queries.map((query) => {
        if (query.path === 'show.system.mode') {
          return {active: 'router'};
        }

        if (query.path === 'show.version') {
          return {ndw: {components: 'mws'}, model: 'Controller', title: '5.1.6'};
        }

        if (query.path === 'show.mws.member') {
          memberReads += 1;

          return memberReads === 1 ? unsupportedReply() : [member(NODE_MAC)];
        }

        if (query.path === 'show.identification') {
          return {cid: 'controller-cid', mac: CONTROLLER_MAC};
        }

        if (query.path === 'show.interface') {
          return {mac: CONTROLLER_MAC, address: '192.0.2.1'};
        }

        return undefined;
      }))
    );
    const service = createMwsService({
      rci: {queue} as unknown as Pick<RciManager, 'queue'>,
      getSessionSignal: () => activeSession.signal,
      now: () => Date.now(),
    });

    await expect(service.refresh()).rejects.toMatchObject({code: 'UNSUPPORTED'});
    expect(service.memberListUnsupported).toBe(true);

    activeSession = new AbortController();

    await expect(service.refresh()).resolves.toMatchObject({extenders: [{mac: NODE_MAC}]});
    expect(memberReads).toBe(2);
    expect(service.memberListUnsupported).toBe(false);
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
