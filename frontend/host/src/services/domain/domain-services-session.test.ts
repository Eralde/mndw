import type {RciManager, RciQuery} from '@rci-tools/core';
import {Subject, firstValueFrom, of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ClientsService} from './clients/clients.service.js';
import {createFakeClientLinks} from '../../testing/client-links.js';
import {createMwsService} from './mws/mws.service.js';

const CONTROLLER_MAC = '02:aa:00:00:00:10';
const OLD_NODE_MAC = '02:aa:00:00:00:11';
const NEW_NODE_MAC = '02:aa:00:00:00:12';
const NEW_CONTROLLER_MAC = '02:aa:00:00:00:13';

function member(mac: string, cid: string): Record<string, unknown> {
  return {cid, mac, model: 'Mesh node'};
}

function pathsOf(request: RciQuery | readonly RciQuery[]): string[] {
  const queries: readonly RciQuery[] = Array.isArray(request)
    ? request as readonly RciQuery[]
    : [request as RciQuery];

  return queries.map((query) => query.path ?? '');
}

describe('clients and MWS session changes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores late old-device answers and sends no request while the login form is active', async () => {
    let activeSession = new AbortController();
    const oldSession = activeSession;
    const oldMembers = new Subject<readonly unknown[]>();
    const oldClients = new Subject<readonly unknown[]>();
    const memberStarted = new Subject<void>();
    const clientsStarted = new Subject<void>();
    const memberStartedSignal = firstValueFrom(memberStarted);
    const clientsStartedSignal = firstValueFrom(clientsStarted);
    const calls: string[] = [];
    let holdOldMembers = true;
    let holdOldClients = true;
    let memberList = [member(OLD_NODE_MAC, 'old-node')];
    let clientList = {host: [{mac: OLD_NODE_MAC, active: true}]};
    let controllerCid = 'old-controller';
    let controllerMac = CONTROLLER_MAC;
    const queue = vi.fn((request: RciQuery | readonly RciQuery[]) => {
      const paths = pathsOf(request);

      calls.push(...paths);

      if (paths.includes('show.mws.member') && holdOldMembers) {
        holdOldMembers = false;

        memberStarted.next();

        return oldMembers;
      }

      if (paths.includes('show.device-list') && holdOldClients) {
        holdOldClients = false;

        clientsStarted.next();

        return oldClients;
      }

      return of(paths.map((path) => {
        if (path === 'probe') {
          return {found: true, permitted: true};
        }

        if (path === 'show.device-list') {
          return clientList;
        }

        if (path === 'show.system.mode') {
          return {active: 'router'};
        }

        if (path === 'show.version') {
          return {ndw: {components: 'mws'}, model: 'Controller', title: '5.1.6'};
        }

        if (path === 'show.identification') {
          return {cid: controllerCid};
        }

        if (path === 'show.interface') {
          return {mac: controllerMac, address: '192.0.2.1'};
        }

        if (path === 'show.mws.member') {
          return memberList;
        }

        return undefined;
      }));
    });
    const rci = {queue} as unknown as RciManager;
    const mws = createMwsService({rci, getSessionSignal: () => activeSession.signal});
    const clients = new ClientsService({
      rci,
      mws,
      links: createFakeClientLinks(),
      getSessionSignal: () => activeSession.signal,
    });
    const mwsWatch = mws.watch({intervalMs: 3_000}).subscribe();
    const clientsWatch = clients.watch({intervalMs: 3_000}).subscribe();

    await Promise.all([memberStartedSignal, clientsStartedSignal]);

    const oldMwsRefresh = expect(mws.refresh()).rejects.toMatchObject({name: 'AbortError'});
    const oldClientsRefresh = expect(clients.refresh()).rejects.toMatchObject({name: 'AbortError'});

    activeSession = new AbortController();

    oldSession.abort();
    expect(mws.support).toEqual({kind: 'unknown'});
    expect(mws.snapshot).toBeNull();
    expect(clients.snapshot).toBeNull();

    const callsAtLogout = calls.length;

    await vi.advanceTimersByTimeAsync(2_999);
    expect(calls).toHaveLength(callsAtLogout);

    memberList = [member(NEW_CONTROLLER_MAC, 'new-controller'), member(NEW_NODE_MAC, 'new-node')];
    clientList = {host: [{mac: NEW_NODE_MAC, active: true}]};
    controllerCid = 'new-controller';
    controllerMac = NEW_CONTROLLER_MAC;

    const newSnapshot = await mws.refresh();

    await clients.refresh();
    expect(newSnapshot?.controller?.mac).toBe(NEW_CONTROLLER_MAC);
    expect(newSnapshot?.extenders.map(({cid}) => cid)).toEqual(['new-node']);
    expect([...mws.memberMacs]).toContain(NEW_NODE_MAC);
    expect(clients.snapshot?.extenders.map(({mac}) => mac)).toEqual([NEW_NODE_MAC]);

    oldMembers.next([[member(OLD_NODE_MAC, 'late-old-node')]]);
    oldMembers.complete();
    oldClients.next([{host: [{mac: OLD_NODE_MAC, active: true}]}]);
    oldClients.complete();
    await Promise.all([oldMwsRefresh, oldClientsRefresh]);

    expect(mws.snapshot?.extenders.map(({cid}) => cid)).toEqual(['new-node']);
    expect(clients.snapshot?.extenders.map(({mac}) => mac)).toEqual([NEW_NODE_MAC]);
    mwsWatch.unsubscribe();
    clientsWatch.unsubscribe();
  });
});
