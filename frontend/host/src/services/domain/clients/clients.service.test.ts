// @vitest-environment happy-dom
import {type RciManager, type RciQuery} from '@rci-tools/core';
import {ClientsReadError} from '@mndw/sdk';
import {Subject, of, switchMap, take, throwError} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createMwsService} from '../mws/mws.service.js';
import {ClientsService} from './clients.service.js';

const START = Date.UTC(2026, 11, 26);
const CLIENT_MAC = '02:00:00:00:00:01';
const CLIENT_LIST = {host: [{mac: CLIENT_MAC, active: true}]};

interface Harness {
  readonly service: ClientsService;
  readonly mws: ReturnType<typeof createMwsService>;
  readonly calls: string[];
  readonly requests: Array<RciQuery | readonly RciQuery[]>;
  readonly writes: RciQuery[][];
  readonly fail: (path: string, error: Error) => void;
  readonly recover: (path: string) => void;
  readonly reply: (path: string, value: unknown) => void;
  readonly newSession: () => void;
  readonly abortSession: () => void;
  readonly hold: (gate: Subject<void> | null) => void;
  readonly holdMembers: (gate: Subject<void> | null) => void;
}

function createHarness(options: {
  readonly mode?: string;
  readonly components?: readonly string[];
  readonly document?: Document;
} = {}): Harness {
  const calls: string[] = [];
  const requests: Array<RciQuery | readonly RciQuery[]> = [];
  const writes: RciQuery[][] = [];
  const replies = new Map<string, unknown>([
    ['probe', {found: true, permitted: true}],
    ['show.device-list', CLIENT_LIST],
    ['show.system.mode', {active: options.mode ?? 'other'}],
    ['show.mws.member', []],
    ['show.version', {ndw: {components: (options.components ?? []).join(' ')}, model: 'Controller', title: '5.1.6'}],
    ['show.identification', {cid: 'controller-cid', mac: '02:00:00:00:00:10'}],
    ['show.interface', {mac: '02:00:00:00:00:10', address: '192.168.1.1'}],
    ['show.sc.known.host', {Desk: {mac: CLIENT_MAC}}],
    ['show.sc.ip.dhcp.host', {host: []}],
    ['show.sc.ip.hotspot.host', []],
    ['show.sc.schedule', {}],
    ['show.sc.ip.policy', {}],
    ['show.sc.mws.zone', {}],
    ['show.sc.interface', {}],
    ['show.sc.mws.wlan', {}],
  ]);
  const failures = new Map<string, Error>();
  let session = new AbortController();
  let gate: Subject<void> | null = null;
  let memberGate: Subject<void> | null = null;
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

    if (memberGate !== null && queries.some((query) => query.path === 'show.mws.member')) {
      const held = memberGate;

      memberGate = null;

      return held.pipe(take(1), switchMap(() => answer));
    }

    return gate !== null && calls.filter((path) => path === 'show.device-list').length === 1
        && queries.some((query) => query.path === 'show.device-list')
      ? gate.pipe(take(1), switchMap(() => answer))
      : answer;
  });
  const execute = vi.fn((queries: readonly RciQuery[]) => {
    writes.push([...queries]);
    calls.push(...queries.map((query) => `write:${query.path}`));

    return of(queries.map(() => ({status: [{status: 'message', code: '0', message: 'ok'}]})));
  });
  const rci = {queue, execute} as unknown as RciManager;
  const mws = createMwsService({
    rci,
    document: options.document,
    getSessionSignal: () => session.signal,
    now: () => START,
  });
  const service = new ClientsService({
    rci,
    mws,
    document: options.document,
    getSessionSignal: () => session.signal,
    now: () => Date.now(),
  });

  return {
    service,
    mws,
    calls,
    requests,
    writes,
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
    holdMembers: (next): void => {
      memberGate = next;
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

    harness.reply('show.mws.member', [{cid: 'node-cid', mac: CLIENT_MAC}]);

    const snapshot = await harness.service.refresh();

    expect(count(harness.calls, 'show.mws.member')).toBe(1);
    expect(snapshot.clients).toEqual([]);
    expect(snapshot.extenders.map((client) => client.mac)).toEqual([CLIENT_MAC]);
  });

  it('keeps the client list when the first member read fails', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});

    harness.fail('show.mws.member', new Error('member list unavailable'));

    const snapshot = await harness.service.refresh();

    expect(snapshot.clients.map((client) => client.mac)).toEqual([CLIENT_MAC]);
    expect(snapshot.extenders).toEqual([]);
    expect(harness.mws.support).toEqual({kind: 'controller'});
  });

  it('uses no stale member MACs when a later member read fails', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});

    harness.reply('show.mws.member', [{cid: 'node-cid', mac: CLIENT_MAC}]);

    const first = await harness.service.refresh();

    expect(first.extenders.map((client) => client.mac)).toEqual([CLIENT_MAC]);
    vi.setSystemTime(START + 5_001);
    harness.fail('show.mws.member', new Error('member list unavailable'));

    const next = await harness.service.refresh();

    expect(next.clients.map((client) => client.mac)).toEqual([CLIENT_MAC]);
    expect(next.extenders).toEqual([]);
    expect(harness.mws.memberMacs.has(CLIENT_MAC)).toBe(true);
  });

  it('keeps the client list when MWS rejects its member-list command as unsupported', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});

    harness.reply('show.mws.member', {status: [{status: 'error', code: '7405600', ident: 'Mws::MemberList'}]});

    const snapshot = await harness.service.refresh();

    expect(snapshot.clients.map((client) => client.mac)).toEqual([CLIENT_MAC]);
    expect(snapshot.extenders).toEqual([]);
    expect(harness.mws.support).toEqual({kind: 'not-controller', reason: 'no-mws-component'});
  });

  it('asks the system mode again after a failed answer', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});

    harness.reply('show.mws.member', [{mac: CLIENT_MAC}]);
    harness.fail('show.system.mode', new Error('device busy'));

    const first = await harness.service.refresh();

    expect(first.extenders).toEqual([]);
    expect(first.clients.map((client) => client.mac)).toEqual([CLIENT_MAC]);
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
    {name: 'without the MWS component', mode: 'router', components: ['other']},
  ])('does not request mesh members for $name', async ({mode, components}) => {
    const harness = createHarness({mode, components});

    await harness.service.refresh();
    await harness.service.refresh();

    expect(harness.service.snapshot?.clients.map((client) => client.mac)).toEqual([CLIENT_MAC]);
    expect(count(harness.calls, 'show.system.mode')).toBe(1);
    expect(count(harness.calls, 'show.mws.member')).toBe(0);
  });

  it('always performs a fresh MWS member read for settings and omits removing nodes', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});

    harness.reply(
      'show.mws.member',
      [
        {cid: 'controller-cid', mac: '02:00:00:00:00:10'},
        {cid: 'first-node', mac: '02:00:00:00:00:11'},
        {cid: 'removing-node', mac: '02:00:00:00:00:12', deleted: true},
      ],
    );
    await harness.service.refresh();

    harness.calls.length = 0;

    const settings = await harness.service.settings(CLIENT_MAC);

    expect(count(harness.calls, 'show.mws.member')).toBe(1);
    expect(settings.wifi?.availableNodes).toEqual([
      {cid: 'controller-cid', mac: '02:00:00:00:00:10'},
      {cid: 'first-node', mac: '02:00:00:00:00:11'},
    ]);
  });

  it('starts a new member read for settings instead of joining an older read', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});
    const heldMembers = new Subject<void>();

    harness.reply(
      'show.mws.member',
      [
        {cid: 'controller-cid', mac: '02:00:00:00:00:10'},
        {cid: 'node-cid', mac: '02:00:00:00:00:11'},
      ],
    );
    harness.holdMembers(heldMembers);

    const oldRead = harness.service.refresh();

    await vi.advanceTimersByTimeAsync(0);
    expect(count(harness.calls, 'show.mws.member')).toBe(1);
    await vi.advanceTimersByTimeAsync(500);
    harness.reply(
      'show.mws.member',
      [
        {cid: 'controller-cid', mac: '02:00:00:00:00:10'},
        {cid: 'node-cid', mac: '02:00:00:00:00:11', deleted: true},
      ],
    );

    const settingsRead = harness.service.settings(CLIENT_MAC);

    await vi.advanceTimersByTimeAsync(0);
    heldMembers.next();
    await Promise.all([oldRead, settingsRead]);

    expect(count(harness.calls, 'show.mws.member')).toBe(2);
    expect((await settingsRead).wifi?.availableNodes).toEqual([
      {cid: 'controller-cid', mac: '02:00:00:00:00:10'},
    ]);
  });

  it('preserves invalid-MAC member rows in the nodes used to build settings writes', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});
    const controllerCid = '11111111-aaaa-4bbb-8ccc-000000000010';
    const goodCid = '11111111-aaaa-4bbb-8ccc-000000000011';
    const badMacCid = '11111111-aaaa-4bbb-8ccc-000000000012';

    harness.reply('show.identification', {cid: controllerCid, mac: '02:00:00:00:00:10'});
    harness.reply(
      'show.mws.member',
      [
        {cid: controllerCid, mac: '02:00:00:00:00:10'},
        {cid: goodCid, mac: '02:00:00:00:00:11'},
        {cid: badMacCid, mac: 'bad'},
      ],
    );
    harness.reply('show.sc.mws.zone', [{mac: CLIENT_MAC, cid: goodCid}]);

    const settings = await harness.service.settings(CLIENT_MAC);

    expect(settings.wifi?.availableNodes).toEqual([
      {cid: controllerCid, mac: '02:00:00:00:00:10'},
      {cid: goodCid, mac: '02:00:00:00:00:11'},
      {cid: badMacCid, mac: null},
    ]);

    const result = await harness.service.apply(CLIENT_MAC, [{kind: 'wifi-nodes', nodes: [controllerCid, goodCid]}]);

    expect(result.kind).toBe('written');
    expect(harness.writes.at(-1)).toEqual([
      {path: 'mws.zone', data: {cid: controllerCid, mac: CLIENT_MAC}},
      {path: 'system.configuration.save'},
    ]);
  });

  it('keeps a second same-MAC row after the first row is marked for removal', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});
    const controllerCid = '11111111-aaaa-4bbb-8ccc-000000000010';
    const nodeCid = '11111111-aaaa-4bbb-8ccc-000000000011';

    harness.reply('show.identification', {cid: controllerCid, mac: '02:00:00:00:00:10'});
    harness.reply(
      'show.mws.member',
      [
        {cid: controllerCid, mac: '02:00:00:00:00:10'},
        {cid: nodeCid, mac: '02:00:00:00:00:11', deleted: true},
        {cid: nodeCid, mac: '02:00:00:00:00:11'},
      ],
    );

    const settings = await harness.service.settings(CLIENT_MAC);

    expect(settings.wifi?.availableNodes).toEqual([
      {cid: controllerCid, mac: '02:00:00:00:00:10'},
      {cid: nodeCid, mac: '02:00:00:00:00:11'},
    ]);

    await expect(harness.service.apply(CLIENT_MAC, [{kind: 'wifi-nodes', nodes: [nodeCid]}])).resolves.toMatchObject({
      kind: 'written',
    });
    expect(harness.writes.at(-1)).toEqual([
      {path: 'mws.zone', data: {cid: nodeCid, mac: CLIENT_MAC}},
      {path: 'system.configuration.save'},
    ]);
  });

  it('rejects client settings when a fresh member read has no answer', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});

    harness.reply('show.mws.member', [{cid: 'node-cid', mac: '02:00:00:00:00:11'}]);
    await harness.service.refresh();
    harness.fail('show.mws.member', new Error('member list unavailable'));

    await expect(harness.service.settings(CLIENT_MAC)).rejects.toMatchObject({code: 'NO_ANSWER'});
  });

  it('keeps controller-only Wi-Fi choices when the member command is refused', async () => {
    const harness = createHarness({mode: 'router', components: ['mws']});

    harness.reply('show.mws.member', [{cid: 'node-cid', mac: '02:00:00:00:00:11'}]);
    await harness.service.refresh();
    harness.reply(
      'show.mws.member',
      {
        status: [{status: 'error', code: '7405600', ident: 'Mws::MemberList'}],
      },
    );

    const settings = await harness.service.settings(CLIENT_MAC);

    expect(settings.wifi?.availableNodes).toEqual([{cid: 'controller-cid', mac: '02:00:00:00:00:10'}]);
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
      'show.sc.ip.hotspot.host',
      'show.sc.schedule',
      'show.sc.ip.policy',
      'show.rc.ip.traffic-shape',
      'show.device-list',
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

    // The held read and the one inside the settings read before the write.
    expect(count(harness.calls, 'show.device-list')).toBe(2);

    harness.hold(null);
    held.next();

    await early;
    await applied;

    expect(count(harness.calls, 'show.device-list')).toBe(3);
    expect(harness.calls.lastIndexOf('show.device-list')).toBeGreaterThan(harness.calls.indexOf('write:known.host'));
  });

  it.each([
    {why: 'shows it', row: {access: 'permit', policy: '', schedule: ''}, unconfirmed: []},
    {why: 'still shows the old access', row: {access: 'permit', policy: 'Policy0', schedule: ''},
      unconfirmed: [{change: 0, fields: ['access']}]},
  ])('checks an access write against the list the re-read got, which $why', async ({row, unconfirmed}) => {
    const harness = createHarness();

    harness.reply('show.device-list', {host: [{mac: CLIENT_MAC, active: true, name: 'Desk', ...row}]});

    const result = await harness.service.apply(CLIENT_MAC, [{kind: 'access', access: {kind: 'conform'}}]);

    expect(result).toMatchObject({kind: 'written', unconfirmed});
  });

  it('reads the access of the client from the list in the same batch as the settings', async () => {
    const harness = createHarness();

    harness.reply(
      'show.device-list',
      {
        host: [{mac: CLIENT_MAC, active: true, access: 'permit', policy: 'Policy0', schedule: ''}],
      },
    );

    await expect(harness.service.settings(CLIENT_MAC)).resolves.toMatchObject({
      access: {kind: 'policy', id: 'Policy0'},
    });

    const batches = harness.requests.map((request): readonly RciQuery[] =>
      Array.isArray(request) ? request as readonly RciQuery[] : [request as RciQuery]
    );
    const batch = batches.find((queries) => queries.some((query) => query.path === 'show.sc.known.host'));

    expect(batch?.map((query) => query.path)).toContain('show.device-list');
  });

  it('shows an access that domain.policies wrote over a saved configuration that still says conform', async () => {
    const harness = createHarness();

    harness.reply(
      'show.device-list',
      {host: [{mac: CLIENT_MAC, active: true, name: 'Desk', access: 'permit', policy: '', schedule: ''}]},
    );

    await harness.service.apply(CLIENT_MAC, [{kind: 'access', access: {kind: 'conform'}}]);

    harness.service.accessWrittenElsewhere(CLIENT_MAC, {kind: 'permit'});

    await expect(harness.service.settings(CLIENT_MAC)).resolves.toMatchObject({access: {kind: 'permit'}});
  });

  it('forgets what it wrote when a new session starts', async () => {
    const harness = createHarness();

    await harness.service.apply(CLIENT_MAC, [{kind: 'name', name: 'Laptop'}]);

    await expect(harness.service.settings(CLIENT_MAC)).resolves.toMatchObject({name: 'Laptop'});

    harness.newSession();

    await expect(harness.service.settings(CLIENT_MAC)).resolves.toMatchObject({name: 'Desk'});
  });
});
