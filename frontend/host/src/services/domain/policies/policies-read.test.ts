import {describe, expect, it} from 'vitest';
import {
  DEFAULT_POLICY_REPLY,
  HOST_REPLY,
  INTERFACE_REPLIES,
  POLICY_REPLY,
  SEGMENT_REPLY,
} from './fixtures/policy-replies.js';
import {POLICY_READ_QUERIES, connectionsFrom, parsePolicySnapshot} from './policies-read.js';

const PATHS = [
  'show.sc.ip.policy',
  'show.sc.ip.hotspot.host',
  'show.sc.ip.hotspot.policy',
  'show.sc.ip.hotspot.default-policy',
];

const replies = [POLICY_REPLY, HOST_REPLY, SEGMENT_REPLY, DEFAULT_POLICY_REPLY] as const;
const EXPECTED_SNAPSHOT = {
  policies: [{
    id: 'Policy0',
    label: 'Test A',
    multipath: false,
    auto: true,
    members: [
      {interface: 'GigabitEthernet1', included: true},
      {interface: 'WifiMaster0/WifiStation0', included: true},
      {interface: 'MwsMobile10', included: false},
    ],
    hasRateLimit: true,
  }],
  connections: ['GigabitEthernet1'],
  hosts: [
    {mac: 'aa:bb:cc:dd:ee:01', choice: {kind: 'policy', id: 'Policy0'}},
    {mac: 'aa:bb:cc:dd:ee:02', choice: {kind: 'conform'}},
    {mac: 'aa:bb:cc:dd:ee:03', choice: {kind: 'deny'}},
    {mac: 'aa:bb:cc:dd:ee:04', choice: {kind: 'permit'}},
  ],
  segments: [
    {segment: 'Bridge1', choice: {kind: 'policy', id: 'Policy0'}},
    {segment: 'Bridge2', choice: {kind: 'permit'}},
    {segment: 'Bridge3', choice: {kind: 'deny'}},
  ],
  defaultPolicy: 'Policy0',
  issues: [],
  writable: true,
  readAt: 123,
  configChecksum: 'c1',
};

describe('policy read queries', () => {
  it('batches the four read paths in the specified order', () => {
    expect(POLICY_READ_QUERIES.map(({path}) => path)).toEqual(PATHS);
  });
});

describe('policy reply parsing', () => {
  it('parses the D1 and D5 shapes into a frozen snapshot', () => {
    const snapshot = parsePolicySnapshot(replies, ['GigabitEthernet1'], 123, 'c1');

    expect(snapshot).toEqual(EXPECTED_SNAPSHOT);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.policies)).toBe(true);
    expect(Object.isFrozen(snapshot.policies?.[0]?.members)).toBe(true);
  });

  it('accepts no policies', () => {
    const snapshot = parsePolicySnapshot([{}, [], [], {}], null, 1, null);

    expect(snapshot.policies).toEqual([]);
    expect(snapshot.defaultPolicy).toBeNull();
    expect(snapshot.writable).toBe(true);
  });
});

describe('optional policy fields', () => {
  it('treats a missing auto row as off and defaults missing multipath and permit', () => {
    const noAuto = {
      Policy1: {
        description: 'Test B',
        multipath: true,
        permit: [{enabled: false, no: true, interface: 'GigabitEthernet1'}],
      },
    };
    const withoutAuto = parsePolicySnapshot([noAuto, [], [], {}], [], 2, null);
    const withoutOptionalFields = parsePolicySnapshot(
      [{Policy2: {description: 'Test C'}}, [], [], {}],
      [],
      3,
      null,
    );
    const invalidMultipath = parsePolicySnapshot(
      [{Policy3: {description: 'Test D', multipath: 'true', permit: []}}, [], [], {}],
      [],
      4,
      null,
    );
    const invalidPermit = parsePolicySnapshot(
      [{Policy4: {description: 'Test E', multipath: false, permit: 'GigabitEthernet1'}}, [], [], {}],
      [],
      5,
      null,
    );

    expect(withoutAuto.policies?.[0]).toMatchObject({auto: false, hasRateLimit: false});
    expect(withoutOptionalFields.policies?.[0]).toMatchObject({
      id: 'Policy2',
      multipath: false,
      auto: false,
      members: [],
      hasRateLimit: false,
    });
    expect(invalidMultipath.policies).toBeNull();
    expect(invalidPermit.policies).toBeNull();
  });
});

describe('malformed policy replies', () => {
  it.each(
    [
      {section: 'policies', index: 0, path: 'show sc ip policy'},
      {section: 'hosts', index: 1, path: 'show sc ip hotspot host'},
      {section: 'segments', index: 2, path: 'show sc ip hotspot policy'},
      {section: 'default-policy', index: 3, path: 'show sc ip hotspot default-policy'},
    ] as const,
  )('guards $section independently and records a path/index issue', ({section, index, path}) => {
    const malformed: unknown[] = [...replies];

    malformed[index] = 42;

    const snapshot = parsePolicySnapshot(malformed, [], 10, 'c1');

    expect(snapshot[section === 'default-policy' ? 'defaultPolicy' : section]).toBeNull();
    expect(snapshot.issues).toContainEqual({section, path, index});
    expect(snapshot.writable).toBe(false);
    expect(snapshot.policies).toEqual(section === 'policies' ? null : expect.any(Array));
    expect(JSON.stringify(snapshot.issues)).not.toContain('aa:bb:cc:dd:ee:01');
  });

  it('marks a malformed policy id as unsupported without exposing reply data', () => {
    const snapshot = parsePolicySnapshot(
      [{...POLICY_REPLY, PolicyX: POLICY_REPLY.Policy0}, HOST_REPLY, SEGMENT_REPLY, DEFAULT_POLICY_REPLY],
      [],
      1,
      'c1',
    );

    expect(snapshot.policies).toBeNull();
    expect(snapshot.issues).toContainEqual({section: 'policies', path: 'show sc ip policy', index: 0});
    expect(snapshot.writable).toBe(false);
  });
});

describe('host records with extra fields', () => {
  it('accepts extra host and segment keys while reading known policy fields', () => {
    const hostReply = [...HOST_REPLY, {mac: 'aa:bb:cc:dd:ee:05', policy: 'Policy0', schedule: 'night'}];
    const segmentReply = [...SEGMENT_REPLY, {interface: 'Bridge4', access: 'permit', schedule: 'night'}];
    const snapshot = parsePolicySnapshot([POLICY_REPLY, hostReply, segmentReply, DEFAULT_POLICY_REPLY], [], 1, 'c1');

    expect(snapshot.hosts).toContainEqual({mac: 'aa:bb:cc:dd:ee:05', choice: {kind: 'policy', id: 'Policy0'}});
    expect(snapshot.segments).toContainEqual({segment: 'Bridge4', choice: {kind: 'permit'}});
    expect(snapshot.writable).toBe(true);
  });
});

describe('interface connections', () => {
  it('takes connections from configured global order only', () => {
    expect(connectionsFrom(INTERFACE_REPLIES)).toEqual([
      'GigabitEthernet1',
      'WifiMaster0/WifiStation0',
      'MwsMobile10',
    ]);
    expect(connectionsFrom(null)).toBeNull();
  });
});
