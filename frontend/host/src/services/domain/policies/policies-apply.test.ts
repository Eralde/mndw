import type {RciQuery} from '@rci-tools/core';
import {type ConnectionPolicy, type PolicyChange, type PolicyChoice, type PolicySnapshot} from '@mndw/sdk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {ERROR_STATUS, WRITE_OK} from '../../interfaces/interfaces-test-harness.js';
import {type PoliciesApplyDeps, createPoliciesApply} from './policies-apply.js';

const SAVE = {path: 'system.configuration.save'} satisfies RciQuery;

function policy(id: string, values: Partial<ConnectionPolicy> = {}): ConnectionPolicy {
  return {
    id,
    label: id,
    multipath: false,
    auto: false,
    members: [],
    hasRateLimit: false,
    ...values,
  };
}

function snapshot(
  policies: readonly ConnectionPolicy[] = [policy('Policy0')],
  values: Partial<PolicySnapshot> = {},
): PolicySnapshot {
  return {
    policies,
    connections: ['GigabitEthernet1', 'WifiMaster0/WifiStation0'],
    hosts: [],
    segments: [],
    defaultPolicy: null,
    issues: [],
    writable: true,
    readAt: 0,
    configChecksum: null,
    ...values,
  };
}

function coordinator(
  initial: PolicySnapshot | null = snapshot(),
  execute: PoliciesApplyDeps['execute'] = (queries) => Promise.resolve(queries.map(() => WRITE_OK)),
  refresh: PoliciesApplyDeps['refresh'] = () => Promise.resolve(snapshot()),
  onHostBound?: PoliciesApplyDeps['onHostBound'],
): {readonly apply: ReturnType<typeof createPoliciesApply>; readonly current: () => PolicySnapshot | null} {
  let current = initial;
  const service = createPoliciesApply({
    getSnapshot: () => current,
    refresh: async (session, afterWrite) => {
      const next = await refresh(session, afterWrite);

      current = next;

      return next;
    },
    execute,
    ...(onHostBound === undefined ? {} : {onHostBound}),
  });

  return {apply: service, current: () => current};
}

const session = (): AbortSignal => new AbortController().signal;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('policy apply queue', () => {
  it('executes all writes in order, saves last, and reports the lowest free created id', async () => {
    let updated = snapshot([policy('Policy1')]);
    const execute = vi.fn((queries: readonly RciQuery[]) => {
      updated = snapshot([
        policy('Policy1'),
        policy(
          'Policy0',
          {
            label: 'New policy',
            multipath: true,
            auto: true,
            members: [{interface: 'GigabitEthernet1', included: true}],
          },
        ),
      ]);

      return Promise.resolve(queries.map(() => WRITE_OK));
    });
    const {apply} = coordinator(snapshot([policy('Policy1')]), execute, () => Promise.resolve(updated));
    const result = await apply.apply(
      [{
        kind: 'create',
        label: 'New policy',
        multipath: true,
        auto: true,
        members: [{interface: 'GigabitEthernet1', included: true}],
      }],
      session(),
    );

    expect(execute).toHaveBeenCalledTimes(1);

    const [queries] = execute.mock.calls[0] ?? [[]];

    expect(queries.map((query) => query.path)).toEqual(['ip.policy', 'ip.policy', SAVE.path]);
    expect(queries.at(-1)).toEqual(SAVE);
    expect(result).toMatchObject({kind: 'written', created: {0: 'Policy0'}, unconfirmed: []});
  });

  it('builds a queued rename from the snapshot after the earlier multipath change', async () => {
    let current = snapshot([policy('Policy0')]);
    const execute = vi.fn((queries: readonly RciQuery[]) => {
      const write = queries[0];

      if (write?.path === 'ip.policy' && typeof write.data === 'object' && write.data !== null) {
        const data = write.data as Record<string, unknown>;

        current = snapshot([policy(
          'Policy0',
          {
            label: typeof data.description === 'string' ? data.description : 'Policy0',
            multipath: data.multipath === true,
          },
        )]);
      }

      return Promise.resolve(queries.map(() => WRITE_OK));
    });
    const {apply} = coordinator(current, execute, () => Promise.resolve(current));
    const first = apply.apply([{kind: 'update', id: 'Policy0', multipath: true}], session());
    const second = apply.apply([{kind: 'update', id: 'Policy0', label: 'Renamed'}], session());

    await Promise.all([first, second]);

    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[1]?.[0][0]?.data).toEqual({
      name: 'Policy0',
      multipath: true,
      description: 'Renamed',
    });
  });

  it('chooses a created id from the snapshot left by the preceding queued delete', async () => {
    let current = snapshot([policy('Policy0'), policy('Policy1')]);
    const execute = vi.fn((queries: readonly RciQuery[]) => {
      const first = queries[0];

      if (first?.path === 'ip.policy' && typeof first.data === 'object' && first.data !== null) {
        const data = first.data as Record<string, unknown>;

        if (data.no === true && typeof data.name === 'string') {
          current = snapshot(current.policies?.filter((candidate) => candidate.id !== data.name) ?? []);
        }
      }

      return Promise.resolve(queries.map(() => WRITE_OK));
    });
    const {apply} = coordinator(current, execute, () => Promise.resolve(current));
    const deleting = apply.apply([{kind: 'delete', id: 'Policy0'}], session());
    const creating = apply.apply(
      [{
        kind: 'create',
        label: 'Fresh',
        multipath: false,
        auto: false,
        members: [{interface: 'GigabitEthernet1', included: false}],
      }],
      session(),
    );

    await deleting;

    const result = await creating;

    expect(execute.mock.calls[1]?.[0][0]?.data).toEqual({
      name: 'Policy0',
      multipath: false,
      description: 'Fresh',
    });
    expect(result).toMatchObject({kind: 'written', created: {0: 'Policy0'}});
  });

  it('refreshes before a queued create when the preceding create could not be re-read', async () => {
    let devicePolicies: ConnectionPolicy[] = [];
    let firstPostWriteRead = true;
    const readError = new Error('device read failed');
    const execute = vi.fn((queries: readonly RciQuery[]) => {
      const createQuery = queries.find((query) => query.path === 'ip.policy');
      const data = createQuery?.data;

      if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
        const body = data as Record<string, unknown>;

        if (typeof body.name === 'string' && typeof body.description === 'string') {
          devicePolicies = [...devicePolicies, policy(body.name, {label: body.description})];
        }
      }

      return Promise.resolve(queries.map(() => WRITE_OK));
    });
    const refresh = vi.fn((_session: AbortSignal, afterWrite: boolean) => {
      if (afterWrite && firstPostWriteRead) {
        firstPostWriteRead = false;

        return Promise.reject(readError);
      }

      return Promise.resolve(snapshot(devicePolicies));
    });
    const {apply} = coordinator(snapshot([]), execute, refresh);
    const first = apply.apply(
      [{
        kind: 'create',
        label: 'First',
        multipath: false,
        auto: false,
        members: [{interface: 'GigabitEthernet1', included: false}],
      }],
      session(),
    );
    const second = apply.apply(
      [{
        kind: 'create',
        label: 'Second',
        multipath: false,
        auto: false,
        members: [{interface: 'GigabitEthernet1', included: false}],
      }],
      session(),
    );

    await expect(first).resolves.toMatchObject({kind: 'written-not-reread', error: readError});

    const secondResult = await second;

    expect(execute.mock.calls[0]?.[0][0]?.data).toMatchObject({name: 'Policy0', description: 'First'});
    expect(execute.mock.calls[1]?.[0][0]?.data).toMatchObject({name: 'Policy1', description: 'Second'});
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(secondResult).toMatchObject({kind: 'written', created: {0: 'Policy1'}, unconfirmed: []});
  });

  it('rejects a queued write without sending when the stale snapshot refresh fails', async () => {
    const postWriteReadError = new Error('post-write read failed');
    const staleReadError = new Error('next-turn read failed');
    const execute = vi.fn((queries: readonly RciQuery[]) => Promise.resolve(queries.map(() => WRITE_OK)));
    const refresh = vi.fn((_session: AbortSignal, afterWrite: boolean) => {
      return Promise.reject(afterWrite ? postWriteReadError : staleReadError);
    });
    const {apply} = coordinator(snapshot([]), execute, refresh);
    const first = apply.apply(
      [{
        kind: 'create',
        label: 'First',
        multipath: false,
        auto: false,
        members: [{interface: 'GigabitEthernet1', included: false}],
      }],
      session(),
    );
    const second = apply.apply(
      [{
        kind: 'create',
        label: 'Second',
        multipath: false,
        auto: false,
        members: [{interface: 'GigabitEthernet1', included: false}],
      }],
      session(),
    );

    await expect(first).resolves.toMatchObject({kind: 'written-not-reread', error: postWriteReadError});
    await expect(second).rejects.toBe(staleReadError);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('revalidates queued changes after an earlier delete and sends no stale update', async () => {
    let current = snapshot();
    const execute = vi.fn((queries: readonly RciQuery[]) => {
      current = snapshot([]);

      return Promise.resolve(queries.map(() => WRITE_OK));
    });
    const refresh = vi.fn(() => Promise.resolve(current));
    const {apply} = coordinator(current, execute, refresh);
    const deleting = apply.apply([{kind: 'delete', id: 'Policy0'}], session());
    const updating = apply.apply([{kind: 'update', id: 'Policy0', label: 'Stale'}], session());

    await deleting;
    await expect(updating).rejects.toMatchObject({
      code: 'INVALID',
      issues: [{change: 0, code: 'UNKNOWN_POLICY'}],
    });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('rejects invalid and unsupported input without sending', async () => {
    const execute = vi.fn((queries: readonly RciQuery[]) => Promise.resolve(queries.map(() => WRITE_OK)));
    const invalid = coordinator(snapshot(), execute);
    const unsupported = coordinator(
      snapshot(
        undefined,
        {writable: false, issues: [{
          section: 'policies',
          path: 'show sc ip policy',
          index: 0,
        }]},
      ),
      execute,
    );
    const firstRead = vi.fn(() => Promise.resolve(snapshot()));
    const noSnapshot = coordinator(null, execute, firstRead);

    await expect(invalid.apply.apply([{kind: 'update', id: 'Policy0', label: '  '}], session()))
      .rejects.toMatchObject({code: 'INVALID', issues: [{code: 'LABEL_EMPTY'}]});
    await expect(invalid.apply.apply([{kind: 'future-kind'} as never], session()))
      .rejects.toMatchObject({code: 'INVALID', issues: [{code: 'UNKNOWN_CHANGE'}]});
    await expect(invalid.apply.apply([{kind: 'delete', id: 'Policy0', future: true} as never], session()))
      .rejects.toMatchObject({code: 'INVALID', issues: [{code: 'UNKNOWN_CHANGE'}]});
    await expect(unsupported.apply.apply([{kind: 'delete', id: 'Policy0'}], session()))
      .rejects.toMatchObject({code: 'UNSUPPORTED'});
    await expect(noSnapshot.apply.apply([{kind: 'future-kind'} as never], session()))
      .rejects.toMatchObject({code: 'INVALID', issues: [{code: 'UNKNOWN_CHANGE'}]});

    expect(execute).not.toHaveBeenCalled();
    expect(firstRead).not.toHaveBeenCalled();
  });

  it('serializes calls from separate plugin contexts', async () => {
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const execute = vi.fn(async (queries: readonly RciQuery[]) => {
      if (execute.mock.calls.length === 1) {
        await firstGate;
      }

      return queries.map(() => WRITE_OK);
    });
    const {apply} = coordinator(snapshot(), execute);
    const first = apply.apply([{kind: 'bind-host', mac: 'aa:bb:cc:dd:ee:01', choice: {kind: 'deny'}}], session());
    const second = apply.apply([{kind: 'bind-segment', segment: 'Bridge1', choice: {kind: 'deny'}}], session());

    await Promise.resolve();

    expect(execute).toHaveBeenCalledTimes(1);

    releaseFirst?.();
    await Promise.all([first, second]);

    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('does not start a policy write aborted while waiting for its turn', async () => {
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const execute = vi.fn(async (queries: readonly RciQuery[]) => {
      if (execute.mock.calls.length === 1) {
        await firstGate;
      }

      return queries.map(() => WRITE_OK);
    });
    const {apply} = coordinator(snapshot(), execute);
    const first = apply.apply([{kind: 'bind-host', mac: 'aa:bb:cc:dd:ee:01', choice: {kind: 'deny'}}], session());
    const secondSignal = new AbortController();
    const second = apply.apply(
      [{kind: 'bind-segment', segment: 'Bridge1', choice: {kind: 'deny'}}],
      session(),
      secondSignal.signal,
    );
    const barrier = apply.apply([{kind: 'future-kind'} as never], session());

    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));

    secondSignal.abort();
    await expect(second).rejects.toMatchObject({name: 'AbortError'});

    releaseFirst?.();
    await first;
    await expect(barrier).rejects.toMatchObject({code: 'INVALID'});

    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('keeps the last body for a repeated selector after later bodies', async () => {
    const execute = vi.fn((queries: readonly RciQuery[]) => Promise.resolve(queries.map(() => WRITE_OK)));
    const {apply} = coordinator(snapshot(), execute);

    await apply.apply(
      [
        {kind: 'bind-host', mac: 'aa:bb:cc:dd:ee:01', choice: {kind: 'permit'}},
        {kind: 'bind-host', mac: 'aa:bb:cc:dd:ee:01', choice: {kind: 'deny'}},
        {kind: 'bind-host', mac: 'aa:bb:cc:dd:ee:01', choice: {kind: 'permit'}},
      ],
      session(),
    );

    expect(execute.mock.calls[0]?.[0]).toEqual([
      {
        path: 'ip.hotspot.host',
        data: {mac: 'aa:bb:cc:dd:ee:01', deny: true, policy: {no: true}, conform: {no: true}, schedule: {no: true}},
      },
      {
        path: 'ip.hotspot.host',
        data: {mac: 'aa:bb:cc:dd:ee:01', permit: true, conform: {no: true}, policy: {no: true}, schedule: {no: true}},
      },
      SAVE,
    ]);
  });
});

describe('policy apply outcomes', () => {
  it('recognizes an array-shaped membership refusal and maps it to its create change', async () => {
    const execute = vi.fn(() => Promise.resolve([WRITE_OK, [ERROR_STATUS], WRITE_OK]));
    const {apply} = coordinator(snapshot([]), execute, () => Promise.resolve(snapshot([])));

    await expect(apply.apply(
      [{
        kind: 'create',
        label: 'New policy',
        multipath: false,
        auto: true,
        members: [{interface: 'GigabitEthernet1', included: true}],
      }],
      session(),
    )).rejects.toMatchObject({
      code: 'REFUSED',
      failures: [{change: 0}],
      created: {0: 'Policy0'},
    });
  });

  it('maps refused query replies to their change indexes and re-reads once', async () => {
    const initial = snapshot();
    const execute = vi.fn((_queries: readonly RciQuery[]) =>
      Promise.resolve([WRITE_OK, WRITE_OK, [ERROR_STATUS], WRITE_OK])
    );
    const refresh = vi.fn(() => Promise.resolve(initial));
    const {apply} = coordinator(initial, execute, refresh);

    await expect(apply.apply(
      [
        {
          kind: 'update',
          id: 'Policy0',
          label: 'Renamed',
        },
        {
          kind: 'create',
          label: 'New policy',
          multipath: true,
          auto: true,
          members: [{interface: 'GigabitEthernet1', included: true}],
        },
      ],
      session(),
    )).rejects.toMatchObject({
      code: 'REFUSED',
      failures: [{change: 1}],
      created: {1: 'Policy1'},
    });

    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('reports a save refusal with the confirmed fields and exposes save for retry', async () => {
    const saved = snapshot([policy('Policy0', {label: 'Created'})]);
    let saveCount = 0;
    const execute = vi.fn((queries: readonly RciQuery[]) => {
      const saveQuery = queries.some((query) => query.path === SAVE.path);

      if (saveQuery) {
        saveCount += 1;
      }

      return Promise.resolve(
        queries.map((query) => query.path === SAVE.path && saveCount === 1 ? ERROR_STATUS : WRITE_OK),
      );
    });
    const {apply} = coordinator(snapshot([]), execute, () => Promise.resolve(saved));

    await expect(apply.apply(
      [{
        kind: 'create',
        label: 'Created',
        multipath: false,
        auto: false,
        members: [{interface: 'GigabitEthernet1', included: false}],
      }],
      session(),
    )).rejects.toMatchObject({
      code: 'NOT_SAVED',
      failures: [{change: 'save'}],
      created: {0: 'Policy0'},
      unconfirmed: [],
    });

    await apply.save(session());

    expect(execute.mock.calls[1]?.[0]).toEqual([SAVE]);
  });

  it('re-reads once after no answer and never sends the write twice', async () => {
    const initial = snapshot();
    const execute = vi.fn(() => Promise.reject(new Error('transport closed')));
    const refresh = vi.fn(() => Promise.resolve(initial));
    const {apply} = coordinator(initial, execute, refresh);

    await expect(apply.apply([{kind: 'delete', id: 'Policy0'}], session()))
      .rejects.toMatchObject({code: 'NO_ANSWER'});

    expect(execute).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('returns written-not-reread when the accepted write cannot be read back', async () => {
    const initial = snapshot();
    const readError = new Error('read failed');
    const execute = vi.fn((queries: readonly RciQuery[]) => Promise.resolve(queries.map(() => WRITE_OK)));
    const {apply} = coordinator(initial, execute, () => Promise.reject(readError));

    await expect(apply.apply([{kind: 'delete', id: 'Policy0'}], session()))
      .resolves.toEqual({kind: 'written-not-reread', snapshot: initial, error: readError});
  });

  it('reports only fields the re-read failed to confirm', async () => {
    const changed = snapshot([policy('Policy0', {label: 'Renamed', multipath: true})]);
    const {apply} = coordinator(
      snapshot([policy('Policy0')]),
      (queries) => Promise.resolve(queries.map(() => WRITE_OK)),
      () => Promise.resolve(changed),
    );

    await expect(apply.apply([{kind: 'update', id: 'Policy0', label: 'Renamed', multipath: false}], session()))
      .resolves.toMatchObject({kind: 'written', unconfirmed: [{change: 0, fields: ['multipath']}]});
  });

  it('treats omitted excluded members as equal but reports a changed included order', async () => {
    const initial = snapshot();
    const omitted = snapshot([policy('Policy0', {members: [{interface: 'GigabitEthernet1', included: true}]})]);
    const omittedApply = coordinator(
      initial,
      (queries) => Promise.resolve(queries.map(() => WRITE_OK)),
      () => Promise.resolve(omitted),
    );

    await expect(omittedApply.apply.apply(
      [{
        kind: 'update',
        id: 'Policy0',
        members: [
          {interface: 'GigabitEthernet1', included: true},
          {interface: 'WifiMaster0/WifiStation0', included: false},
        ],
      }],
      session(),
    )).resolves.toMatchObject({kind: 'written', unconfirmed: []});

    const reordered = snapshot([policy(
      'Policy0',
      {members: [
        {interface: 'WifiMaster0/WifiStation0', included: true},
        {interface: 'GigabitEthernet1', included: true},
      ]},
    )]);
    const reorderedApply = coordinator(
      initial,
      (queries) => Promise.resolve(queries.map(() => WRITE_OK)),
      () => Promise.resolve(reordered),
    );

    await expect(reorderedApply.apply.apply(
      [{
        kind: 'update',
        id: 'Policy0',
        members: [
          {interface: 'GigabitEthernet1', included: true},
          {interface: 'WifiMaster0/WifiStation0', included: true},
        ],
      }],
      session(),
    )).resolves.toMatchObject({kind: 'written', unconfirmed: [{change: 0, fields: ['members']}]});
  });

  it('confirms auto off without a stored auto element and segment default without a record', async () => {
    const autoOff = coordinator(
      snapshot([policy('Policy0', {auto: false})]),
      (queries) => Promise.resolve(queries.map(() => WRITE_OK)),
    );

    await expect(autoOff.apply.apply([{kind: 'update', id: 'Policy0', auto: false}], session()))
      .resolves.toMatchObject({kind: 'written', unconfirmed: []});

    const segmentDefault = coordinator(
      snapshot([], {segments: []}),
      (queries) => Promise.resolve(queries.map(() => WRITE_OK)),
      () => Promise.resolve(snapshot([], {segments: []})),
    );

    await expect(segmentDefault.apply.apply(
      [
        {kind: 'bind-segment', segment: 'Bridge1', choice: {kind: 'permit'}},
      ],
      session(),
    )).resolves.toMatchObject({kind: 'written', unconfirmed: []});

    const segmentAccessPermit = snapshot(
      [],
      {
        segments: [{segment: 'Bridge1', choice: {kind: 'permit'}}],
      },
    );
    const explicitSegmentDefault = coordinator(
      snapshot([]),
      (queries) => Promise.resolve(queries.map(() => WRITE_OK)),
      () => Promise.resolve(segmentAccessPermit),
    );

    await expect(explicitSegmentDefault.apply.apply(
      [
        {kind: 'bind-segment', segment: 'Bridge1', choice: {kind: 'permit'}},
      ],
      session(),
    )).resolves.toMatchObject({kind: 'written', unconfirmed: []});
  });

  it('confirms a delete from policy absence alone', async () => {
    const afterDelete = snapshot(
      [],
      {
        hosts: [{mac: 'aa:bb:cc:dd:ee:01', choice: {kind: 'policy', id: 'Policy0'}}],
        segments: [{segment: 'Bridge1', choice: {kind: 'policy', id: 'Policy0'}}],
      },
    );
    const {apply} = coordinator(
      snapshot(),
      (queries) => Promise.resolve(queries.map(() => WRITE_OK)),
      () => Promise.resolve(afterDelete),
    );

    await expect(apply.apply([{kind: 'delete', id: 'Policy0'}], session()))
      .resolves.toMatchObject({kind: 'written', unconfirmed: []});
  });

  it('reconciles an upper-case input MAC against the device MAC form', async () => {
    const afterWrite = snapshot(
      [policy('Policy0')],
      {
        hosts: [{mac: 'aa:bb:cc:dd:ee:01', choice: {kind: 'deny'}}],
      },
    );
    const {apply} = coordinator(
      snapshot(),
      (queries) => Promise.resolve(queries.map(() => WRITE_OK)),
      () => Promise.resolve(afterWrite),
    );

    await expect(apply.apply(
      [
        {kind: 'bind-host', mac: 'AA:BB:CC:DD:EE:01', choice: {kind: 'deny'}},
      ],
      session(),
    )).resolves.toMatchObject({kind: 'written', unconfirmed: []});
  });

  it('does not confirm changes whose re-read section has an unknown shape', async () => {
    const unknownSections = snapshot([], {policies: null, segments: null, writable: false});
    const {apply} = coordinator(
      snapshot(),
      (queries) => Promise.resolve(queries.map(() => WRITE_OK)),
      () => Promise.resolve(unknownSections),
    );

    await expect(apply.apply(
      [
        {kind: 'delete', id: 'Policy0'},
        {kind: 'bind-segment', segment: 'Bridge1', choice: {kind: 'permit'}},
      ],
      session(),
    )).resolves.toMatchObject({
      kind: 'written',
      unconfirmed: [
        {change: 0, fields: ['exists']},
        {change: 1, fields: ['choice']},
      ],
    });
  });
});

describe('policy writes of a client access row', () => {
  const MAC = 'aa:bb:cc:dd:ee:01';
  const bindHost = (choice: PolicyChoice, mac: string = MAC): PolicyChange => ({kind: 'bind-host', mac, choice});

  it('tells the clients service about each accepted row, in the order it was sent', async () => {
    const onHostBound = vi.fn();
    const {apply} = coordinator(undefined, undefined, undefined, onHostBound);

    await apply.apply(
      [
        bindHost({kind: 'permit'}),
        bindHost({kind: 'deny'}),
        bindHost({kind: 'conform'}, 'aa:bb:cc:dd:ee:02'),
      ],
      session(),
    );

    expect(onHostBound.mock.calls).toEqual([
      [MAC, {kind: 'permit'}],
      [MAC, {kind: 'deny'}],
      ['aa:bb:cc:dd:ee:02', {kind: 'conform'}],
    ]);
  });

  it('says nothing about a row the device refused', async () => {
    const onHostBound = vi.fn();
    const execute = vi.fn(() => Promise.resolve([[ERROR_STATUS], WRITE_OK]));
    const {apply} = coordinator(undefined, execute, undefined, onHostBound);

    await expect(apply.apply([bindHost({kind: 'deny'})], session())).rejects.toMatchObject({code: 'REFUSED'});
    expect(onHostBound).not.toHaveBeenCalled();
  });

  it('says it does not know what happened to a row when the write got no answer', async () => {
    const onHostBound = vi.fn();
    const execute = vi.fn(() => Promise.reject(new Error('lost')));
    const {apply} = coordinator(undefined, execute, undefined, onHostBound);

    await expect(apply.apply([bindHost({kind: 'deny'})], session())).rejects.toMatchObject({code: 'NO_ANSWER'});
    expect(onHostBound).toHaveBeenCalledExactlyOnceWith(MAC, null);
  });

  it('says nothing for a change that is not a client row', async () => {
    const onHostBound = vi.fn();
    const {apply} = coordinator(undefined, undefined, undefined, onHostBound);

    await apply.apply([{kind: 'update', id: 'Policy0', label: 'Renamed'}], session());

    expect(onHostBound).not.toHaveBeenCalled();
  });
});
