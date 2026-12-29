import type {RciQuery} from '@rci-tools/core';
import type {ConnectionPolicy, PolicyChange, PolicySnapshot} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import nativeBodies from './fixtures/native/policy-write-bodies.json';
import {buildPolicyChange} from './policies-queries.js';

const MAC = 'aa:bb:cc:dd:ee:01';

function policy(id: string, values: Partial<ConnectionPolicy> = {}): ConnectionPolicy {
  return {
    id,
    label: id,
    multipath: false,
    auto: false,
    members: [],
    hasRateLimit: true,
    ...values,
  };
}

function snapshot(
  policies: readonly ConnectionPolicy[] = [],
  connections: readonly string[] | null = [],
): PolicySnapshot {
  return {
    policies,
    connections,
    hosts: [],
    segments: [],
    defaultPolicy: null,
    issues: [],
    writable: true,
    readAt: 0,
    configChecksum: null,
  };
}

function nativeQueries(queries: readonly RciQuery[]): readonly unknown[] {
  return queries.map((query) => {
    const data = query.data ?? {};

    return query.path.split('.').reduceRight<unknown>((inner, key) => ({[key]: inner}), data);
  });
}

function expectNoRateLimit(queries: readonly RciQuery[]): void {
  expect(JSON.stringify(queries)).not.toContain('rate-limit');
}

function expectNative(change: PolicyChange, current: PolicySnapshot, expected: readonly unknown[]): void {
  const queries = buildPolicyChange(change, current).queries;

  expect(nativeQueries(queries)).toEqual(expected);
  expectNoRateLimit(queries);
}

describe('policy write query builders', () => {
  it('creates a new policy without a membership query when every member is excluded and auto is off', () => {
    expectNative(
      {
        kind: 'create',
        label: 'Test A',
        multipath: false,
        auto: false,
        members: [{interface: 'GigabitEthernet1', included: false}],
      },
      snapshot([], ['GigabitEthernet1']),
      nativeBodies['create-alone'],
    );
  });

  it('creates a policy and its membership in one native request list', () => {
    expectNative(
      {
        kind: 'create',
        label: 'D5 Raw',
        multipath: true,
        auto: true,
        members: [
          {interface: 'GigabitEthernet1', included: true},
          {interface: 'WifiMaster0/WifiStation0', included: false},
        ],
      },
      snapshot(
        [0, 1, 2, 3, 4].map((index) => policy(`Policy${index}`)),
        ['GigabitEthernet1', 'WifiMaster0/WifiStation0'],
      ),
      nativeBodies['create-with-members'],
    );
  });

  it('sends both rename fields and preserves the current multipath value', () => {
    expectNative(
      {kind: 'update', id: 'Policy0', label: 'Test A2'},
      snapshot([policy('Policy0', {label: 'Test A', multipath: false})]),
      nativeBodies.rename,
    );
  });

  it('sends included members in requested order, then excluded members, then auto', () => {
    expectNative(
      {
        kind: 'update',
        id: 'Policy0',
        members: [
          {interface: 'GigabitEthernet1', included: true},
          {interface: 'WifiMaster0/WifiStation0', included: true},
          {interface: 'MwsMobile10', included: false},
        ],
        auto: true,
      },
      snapshot([policy('Policy0')], ['GigabitEthernet1', 'WifiMaster0/WifiStation0', 'MwsMobile10']),
      nativeBodies.members,
    );
  });

  it('sends a stored member omitted by the change as excluded', () => {
    const queries = buildPolicyChange(
      {kind: 'update', id: 'Policy0', members: [{interface: 'GigabitEthernet1', included: true}]},
      snapshot(
        [policy('Policy0', {members: [{interface: 'MwsMobile10', included: true}]})],
        ['GigabitEthernet1', 'WifiMaster0/WifiStation0'],
      ),
    ).queries;

    expect(queries[0]?.data).toEqual([
      {
        name: 'Policy0',
        permit: [
          {interface: 'GigabitEthernet1', no: false},
          {interface: 'WifiMaster0/WifiStation0', no: true},
          {interface: 'MwsMobile10', no: true},
          {auto: false},
        ],
      },
    ]);
    expectNoRateLimit(queries);
  });

  it('deletes a policy with no true', () => {
    expectNative({kind: 'delete', id: 'Policy1'}, snapshot([policy('Policy1')]), nativeBodies.delete);
  });

  it.each([
    {name: 'custom policy', choice: {kind: 'policy', id: 'Policy0'} as const, expected: nativeBodies['host-custom']},
    {name: 'default policy', choice: {kind: 'permit'} as const, expected: nativeBodies['host-default']},
    {name: 'no internet', choice: {kind: 'deny'} as const, expected: nativeBodies['host-deny']},
    {name: 'as its segment', choice: {kind: 'conform'} as const, expected: nativeBodies['host-conform']},
  ])('binds a client to $name using the native body', ({choice, expected}) => {
    expectNative({kind: 'bind-host', mac: MAC.toUpperCase(), choice}, snapshot([policy('Policy0')]), expected);
  });

  it.each(
    [
      {name: 'a custom policy', choice: {kind: 'policy', id: 'Policy0'}},
      {name: 'the default policy', choice: {kind: 'permit'}},
      {name: 'no internet', choice: {kind: 'deny'}},
    ] as const,
  )('removes the schedule the client had when binding it to $name', ({choice}) => {
    const queries = buildPolicyChange({kind: 'bind-host', mac: MAC, choice}, snapshot()).queries;

    expect(queries[0]?.data).toMatchObject({schedule: {no: true}});
  });

  it('leaves the schedule the client had alone when binding it as its segment', () => {
    const queries = buildPolicyChange({kind: 'bind-host', mac: MAC, choice: {kind: 'conform'}}, snapshot()).queries;

    expect(queries[0]?.data).not.toHaveProperty('schedule');
  });

  it.each([
    {name: 'custom policy', choice: {kind: 'policy', id: 'Policy0'} as const, expected: nativeBodies['segment-custom']},
    {name: 'default policy', choice: {kind: 'permit'} as const, expected: nativeBodies['segment-default']},
    {name: 'no internet', choice: {kind: 'deny'} as const, expected: nativeBodies['segment-deny']},
  ])('binds a segment to $name using the native body', ({choice, expected}) => {
    expectNative({kind: 'bind-segment', segment: 'Bridge1', choice}, snapshot([policy('Policy0')]), expected);
  });
});
