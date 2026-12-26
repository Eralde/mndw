// @vitest-environment happy-dom
import {describe, expect, it} from 'vitest';
import type {ConnectionPolicy, PolicyChange, PolicySnapshot} from '../policy-source.js';
import {effectiveFor, usersOf, validate} from '../policy-rules.js';
import {createTestPluginContext} from './plugin-context.js';

const POLICY: ConnectionPolicy = {
  id: 'Policy0',
  label: 'Work devices',
  multipath: false,
  auto: false,
  members: [{interface: 'wan0', included: true}],
  hasRateLimit: false,
};

function makeSnapshot(overrides: Partial<PolicySnapshot> = {}): PolicySnapshot {
  return {
    policies: [POLICY],
    connections: ['wan0'],
    hosts: [],
    segments: [],
    defaultPolicy: null,
    issues: [],
    writable: true,
    readAt: 0,
    configChecksum: null,
    ...overrides,
  };
}

const createChange = (label = 'New policy'): PolicyChange => ({
  kind: 'create',
  label,
  multipath: false,
  auto: false,
  members: [{interface: 'wan0', included: true}],
});

describe('policy rules', () => {
  it.each([
    ['empty label', [createChange('  ')], makeSnapshot(), {change: 0, code: 'LABEL_EMPTY', field: 'label'}],
    [
      'long label',
      [createChange('x'.repeat(257))],
      makeSnapshot(),
      {change: 0, code: 'LABEL_TOO_LONG', field: 'label'},
    ],
    [
      'case-insensitive duplicate label',
      [createChange(' work DEVICES ')],
      makeSnapshot(),
      {change: 0, code: 'LABEL_TAKEN', field: 'label'},
    ],
    [
      'policy cap',
      [createChange()],
      makeSnapshot({policies: Array.from({length: 16}, (_, index) => ({...POLICY, id: `Policy${index}`}))}),
      {change: 0, code: 'TOO_MANY_POLICIES'},
    ],
    [
      'unknown policy',
      [{kind: 'update', id: 'Policy99', label: 'Renamed'}],
      makeSnapshot(),
      {change: 0, code: 'UNKNOWN_POLICY', field: 'exists'},
    ],
    [
      'unknown member',
      [{kind: 'update', id: 'Policy0', members: [{interface: 'wan9', included: true}]}],
      makeSnapshot(),
      {change: 0, code: 'UNKNOWN_MEMBER', field: 'members'},
    ],
    [
      'duplicate member',
      [{
        kind: 'update',
        id: 'Policy0',
        members: [
          {interface: 'wan0', included: true},
          {interface: 'wan0', included: false},
        ],
      }],
      makeSnapshot(),
      {change: 0, code: 'DUPLICATE_MEMBER', field: 'members'},
    ],
    [
      'conform on a segment',
      [{kind: 'bind-segment', segment: 'home', choice: {kind: 'conform'}}],
      makeSnapshot(),
      {change: 0, code: 'CONFORM_NOT_ALLOWED', field: 'choice'},
    ],
    [
      'unknown change kind',
      [{kind: 'future'} as unknown as PolicyChange],
      makeSnapshot(),
      {change: 0, code: 'UNKNOWN_CHANGE'},
    ],
    [
      'unknown change key',
      [{kind: 'update', id: 'Policy0', future: true} as unknown as PolicyChange],
      makeSnapshot(),
      {change: 0, code: 'UNKNOWN_CHANGE'},
    ],
  ])('reports %s', (_title, changes, snapshot, issue) => {
    expect(validate(changes as readonly PolicyChange[], snapshot)).toContainEqual(issue);
  });
});

describe('stale member validation', () => {
  it.each([
    [
      'keeps a stale member already listed by the updated policy',
      [{kind: 'update', id: 'Policy0', members: [{interface: 'wan9', included: true}]}],
      makeSnapshot({
        policies: [{...POLICY, members: [{interface: 'wan9', included: true}]}],
      }),
      [],
    ],
    [
      'rejects a stale member on create and another policy update',
      [
        {
          kind: 'create',
          label: 'New policy',
          multipath: false,
          auto: false,
          members: [{interface: 'wan9', included: true}],
        },
        {
          kind: 'update',
          id: 'Policy1',
          members: [{interface: 'wan9', included: true}],
        },
      ],
      makeSnapshot({
        policies: [
          {...POLICY, members: [{interface: 'wan9', included: true}]},
          {...POLICY, id: 'Policy1', label: 'Guest', members: []},
        ],
      }),
      [
        {change: 0, code: 'UNKNOWN_MEMBER', field: 'members'},
        {change: 1, code: 'UNKNOWN_MEMBER', field: 'members'},
      ],
    ],
  ])('applies stale member guard: %s', (_title, changes, snapshot, expected) => {
    expect(validate(changes as readonly PolicyChange[], snapshot)).toEqual(expected);
  });
});

describe('policy validation allowances', () => {
  it('allows a policy with no included members and auto-include off', () => {
    const change: PolicyChange = {
      kind: 'create',
      label: 'Paused policy',
      multipath: false,
      auto: false,
      members: [{interface: 'wan0', included: false}],
    };

    expect(validate([change], makeSnapshot())).toEqual([]);
  });

  it('accepts a connection in the inventory even when no policy lists it', () => {
    const snapshot = makeSnapshot({
      connections: ['wan0', 'wan9'],
      policies: [{...POLICY, members: []}],
    });

    expect(validate([{kind: 'update', id: 'Policy0', members: [{interface: 'wan9', included: true}]}], snapshot))
      .toEqual([]);
  });

  it('skips unknown member checks before the interface inventory has been read', () => {
    const snapshot = makeSnapshot({connections: null});

    expect(validate([{kind: 'update', id: 'Policy0', members: [{interface: 'wan9', included: true}]}], snapshot))
      .toEqual([]);
  });

  it('validates later changes against the policy state left by earlier changes', () => {
    expect(validate(
      [
        {kind: 'delete', id: 'Policy0'},
        {kind: 'update', id: 'Policy0', label: 'Renamed'},
      ],
      makeSnapshot(),
    )).toContainEqual({change: 1, code: 'UNKNOWN_POLICY', field: 'exists'});
  });

  it('keeps stored members available across sequential updates', () => {
    const snapshot = makeSnapshot({
      policies: [{...POLICY, members: [{interface: 'wan9', included: true}]}],
    });

    expect(validate(
      [
        {kind: 'update', id: 'Policy0', members: [{interface: 'wan0', included: true}]},
        {kind: 'update', id: 'Policy0', members: [{interface: 'wan9', included: true}]},
      ],
      snapshot,
    )).toEqual([]);
  });
});

describe('policy lookups', () => {
  it('lists only hosts and segments explicitly bound to a policy', () => {
    const snapshot = makeSnapshot({
      hosts: [
        {mac: '02:00:00:00:00:01', choice: {kind: 'policy', id: 'Policy0'}},
        {mac: '02:00:00:00:00:02', choice: {kind: 'conform'}},
      ],
      segments: [
        {segment: 'home', choice: {kind: 'policy', id: 'Policy0'}},
        {segment: 'guest', choice: {kind: 'permit'}},
      ],
    });

    expect(usersOf(snapshot, 'Policy0')).toEqual({
      hosts: ['02:00:00:00:00:01'],
      segments: ['home'],
    });
  });
});

describe('effective policy lookup', () => {
  it.each([
    [
      'explicit policy',
      [{mac: 'client', choice: {kind: 'policy', id: 'Policy0'}}],
      [],
      'home',
      {choice: {kind: 'policy', id: 'Policy0'}, inherited: false},
    ],
    [
      'conform with a bound segment',
      [{mac: 'client', choice: {kind: 'conform'}}],
      [{segment: 'home', choice: {kind: 'deny'}}],
      'home',
      {choice: {kind: 'deny'}, inherited: true},
    ],
    [
      'conform with an unbound segment',
      [{mac: 'client', choice: {kind: 'conform'}}],
      [],
      'home',
      {choice: {kind: 'permit'}, inherited: true},
    ],
    [
      'conform with an unknown segment',
      [{mac: 'client', choice: {kind: 'conform'}}],
      [],
      null,
      {choice: {kind: 'permit'}, inherited: true},
    ],
    [
      'explicit permit',
      [{mac: 'client', choice: {kind: 'permit'}}],
      [],
      'home',
      {choice: {kind: 'permit'}, inherited: false},
    ],
    [
      'explicit deny',
      [{mac: 'client', choice: {kind: 'deny'}}],
      [],
      'home',
      {choice: {kind: 'deny'}, inherited: false},
    ],
    [
      'missing policy id',
      [{mac: 'client', choice: {kind: 'policy', id: 'Policy99'}}],
      [],
      'home',
      {choice: {kind: 'unknown', id: 'Policy99'}, inherited: false},
    ],
  ])('resolves %s', (_title, hosts, segments, segment, expected) => {
    const snapshot = makeSnapshot({hosts: hosts as PolicySnapshot['hosts'],
      segments: segments as PolicySnapshot['segments']});

    expect(effectiveFor(snapshot, 'client', segment)).toEqual(expected);
  });
});

describe('test policies fake', () => {
  it('can omit the domain block or the policy service', () => {
    const withoutDomain = createTestPluginContext({device: {domain: false}});
    const withoutPolicies = createTestPluginContext({device: {domain: {}}});

    expect('domain' in withoutDomain.context.device).toBe(false);
    expect(withoutDomain.policies).toBeUndefined();
    expect('policies' in withoutPolicies.context.device.domain).toBe(false);
    expect(withoutPolicies.policies).toBeUndefined();

    withoutDomain.unmount();
    withoutPolicies.unmount();
  });

  it('rejects an unconfigured apply and records the typed changes', async () => {
    const fixture = createTestPluginContext();
    const change: PolicyChange = {kind: 'delete', id: 'Policy0'};

    await expect(fixture.context.device.domain.policies.apply([change])).rejects.toThrow(
      'test device.domain.policies.apply not configured',
    );
    expect(fixture.policies?.applyCalls).toEqual([[change]]);

    fixture.unmount();
  });

  it('answers apply through its callback', async () => {
    const result = {kind: 'unchanged', snapshot: null} as const;
    const fixture = createTestPluginContext({device: {domain: {policies: {apply: () => result}}}});
    const change: PolicyChange = {kind: 'delete', id: 'Policy0'};

    await expect(fixture.context.device.domain.policies.apply([change])).resolves.toEqual(result);
    expect(fixture.policies?.applyCalls).toEqual([[change]]);

    fixture.unmount();
  });

  it('returns a snapshot and records refresh options', async () => {
    const snapshot = makeSnapshot();
    const fixture = createTestPluginContext({device: {domain: {policies: {snapshot}}}});
    const signal = new AbortController().signal;

    await expect(fixture.context.device.domain.policies.refresh({signal})).resolves.toBe(snapshot);
    expect(fixture.policies?.refreshCalls).toEqual([{signal}]);

    fixture.unmount();
  });

  it('completes snapshot$ when the context is aborted', () => {
    const fixture = createTestPluginContext();
    let completed = false;

    fixture.context.device.domain.policies.snapshot$.subscribe({complete: () => completed = true});
    fixture.unmount();

    expect(completed).toBe(true);
  });
});
