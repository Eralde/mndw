import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {MwsReadError} from '@mndw/sdk';
import {parseMwsSnapshot, parseMwsSupport} from './mws-read.js';

type TestRecord = Record<string, unknown>;

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(resolve(import.meta.dirname, 'fixtures', name), 'utf8')) as T;
}

function member(overrides: TestRecord = {}): TestRecord {
  return {
    cid: 'test-cid',
    mac: '02:aa:00:00:00:01',
    model: 'Test extender',
    ...overrides,
  };
}

function memberReply(name: string): unknown {
  const raw = fixture<unknown>(name);

  if (name === 'show-mws-member-wireless.json') {
    return (raw as [{show: {mws: {member: unknown}}}])[0].show.mws.member;
  }

  if (name === 'show-mws-member-port-appearances.json') {
    return (raw as {member: unknown}).member;
  }

  return raw;
}

function parseSnapshot(reply: unknown, readAt = 123) {
  return parseMwsSnapshot(reply, readAt).snapshot;
}

function expectReadError(action: () => unknown, code: MwsReadError['code']): void {
  let thrown: unknown;

  try {
    action();
  } catch (error) {
    thrown = error;
  }

  expect(thrown).toBeInstanceOf(MwsReadError);
  expect((thrown as MwsReadError).code).toBe(code);
}

describe('parseMwsSnapshot fixtures', () => {
  it.each([
    {
      name: 'show-mws-member-wireless.json',
      expected: [
        ['Buddy 6 (KN-3411)', true],
        ['Hero 4G+ (KN-2311)', true],
        ['Atlas SE (KN-4310)', false],
        ['Buddy 5 (KN-3311)', false],
      ],
    },
    {
      name: 'show-mws-member-alerts.json',
      expected: [
        ['Buddy 6 (KN-3411)', true],
        ['Hero 4G+ (KN-2311)', true],
        ['Atlas SE (KN-4310)', false],
        ['Buddy 5 (KN-3310)', true],
      ],
    },
    {
      name: 'show-mws-member-port-appearances.json',
      expected: [['Fake Extender', true], ['Fake Extender', false]],
    },
    {
      name: 'show-mws-member.json',
      expected: [['Buddy 6 (KN-3411)', true], ['Atlas SE (KN-4310)', true]],
    },
  ])('reads all members from $name', ({name, expected}) => {
    const result = parseMwsSnapshot(memberReply(name), 123);

    expect(result.snapshot.extenders.map(({model, online}) => [model, online])).toEqual(expected);
    expect(result.snapshot.readAt).toBe(123);
  });
});

describe('parseMwsSnapshot wireless fixture', () => {
  it('maps every field of the first Buddy 6 wireless reply', () => {
    const result = parseMwsSnapshot(memberReply('show-mws-member-wireless.json'), 456);

    expect(result.snapshot.extenders[0]).toEqual({
      cid: '11111111-1111-4111-8111-111111111110',
      mac: '02:aa:00:00:00:10',
      name: 'Node Alpha',
      displayName: 'Node Alpha',
      model: 'Buddy 6 (KN-3411)',
      hardwareId: 'KN-3411',
      online: true,
      removing: false,
      ipv4: '192.0.2.10',
      link: {
        kind: 'wifi',
        parentMac: '02:aa:00:00:00:11',
        accessPoint: 'WifiMaster1/Backhaul0',
        rssi: -26,
        txRateMbps: 1201,
        standard: '11ax',
        security: 'wpa3-psk',
      },
      load: {cpuPercent: 3, memoryUsedKb: 174132, memoryTotalKb: 262144, uptimeSec: 30545},
      firmware: {
        version: '5.1.6',
        release: '5.01.C.6.0-1',
        available: '5.1.10',
        updateAvailable: true,
        channel: 'stable',
        channels: [
          {name: 'lts-4.3', version: '4.03.C.11.0-0'},
          {name: 'stable', version: '5.01.C.10.0-0'},
          {name: 'preview', version: '5.02.C.1.0-1'},
          {name: 'draft', version: '5.02.C.1.0-1'},
        ],
      },
      ports: [{index: 0, label: '0', appearance: 'gray-rj45', link: 'up', speedMbps: 1000, duplex: 'full'}],
      bands: ['2.4', '5'],
      capabilities: {
        'gcmp256': false,
        'sae-ext-key': false,
        'mlo': false,
        'acme': true,
        'auth-token': true,
        'auto-ap-shutdown': true,
        'backhaul-bss': true,
        'cloud': true,
        'controller': true,
        'comp-status': true,
        'country-code': true,
        'mac-band': true,
        'mode-hw': false,
        'mws-assoc': true,
        'owe': true,
        'password-ndw4': false,
        'sta-mask': true,
        'wind': true,
        'wpa3': true,
        'wpa-eap': true,
        'vht40': true,
        'embedded-modem': false,
        'dual-band': true,
        'new-commit': true,
        'notify': true,
        'seg-band-steering': true,
        'stp-encapsulation': false,
        'new-password-api': true,
      },
      deviceErrors: [],
    });
    expect(result.snapshot.readAt).toBe(456);
  });
});

describe('parseMwsSnapshot original member fixture', () => {
  it('reads legacy band strings, boolean duplex, and hardware id', () => {
    const result = parseMwsSnapshot(memberReply('show-mws-member.json'), 789);

    expect(result.snapshot.extenders[0]).toEqual({
      cid: '11111111-1111-4111-8111-111111111121',
      mac: '02:aa:00:00:00:21',
      name: 'Node Alpha',
      displayName: 'Node Alpha',
      model: 'Buddy 6 (KN-3411)',
      hardwareId: 'KN-3411',
      online: true,
      removing: false,
      ipv4: '192.0.2.138',
      link: {
        kind: 'wifi',
        parentMac: '02:aa:00:00:00:10',
        accessPoint: 'WifiMaster1/Backhaul0',
        rssi: -35,
        txRateMbps: 1201,
        standard: '11ax',
        security: 'wpa3-psk',
      },
      load: {cpuPercent: 1, memoryUsedKb: 171412, memoryTotalKb: 262144, uptimeSec: 759},
      firmware: {
        version: '5.1.1',
        release: null,
        available: '5.1.1',
        updateAvailable: true,
        channel: null,
        channels: [
          {name: 'lts-4.3', version: '4.3.1'},
          {name: 'stable', version: '5.2.0'},
          {name: 'preview', version: '5.3.0-beta1'},
          {name: 'draft', version: '5.3.0-dev42'},
        ],
      },
      ports: [{index: 0, label: '0', appearance: null, link: 'up', speedMbps: 1000, duplex: 'full'}],
      bands: ['2.4', '5'],
      capabilities: {'dual-band': true},
      deviceErrors: [],
    });
    expect(result.snapshot.readAt).toBe(789);
  });
});

describe('parseMwsSnapshot links and ports', () => {
  it.each([
    {
      name: 'Ethernet uplink',
      backhaul: {uplink: 'GigabitEthernet1'},
      link: {kind: 'wired', parentMac: null, port: null, speedMbps: null, duplex: null},
    },
    {
      name: 'port label',
      backhaul: {'port-label': 'SFP', 'speed': '1000', 'duplex': false},
      link: {kind: 'wired', parentMac: null, port: 'SFP', speedMbps: 1000, duplex: 'half'},
    },
    {
      name: 'no link details',
      backhaul: {uplink: 'Other'},
      link: {kind: 'unknown', parentMac: null},
    },
    {
      name: 'WifiMaster uplink without ap',
      backhaul: {
        uplink: 'WifiMaster1/WifiStation0',
        bridge: 'e000.02:aa:00:00:00:21',
        rssi: -41,
        txrate: 300,
        mode: '11ax',
        security: 'wpa2-psk',
      },
      link: {
        kind: 'wifi',
        parentMac: '02:aa:00:00:00:21',
        accessPoint: null,
        rssi: -41,
        txRateMbps: 300,
        standard: '11ax',
        security: 'wpa2-psk',
      },
    },
  ])('classifies $name backhaul', ({backhaul, link}) => {
    expect(parseSnapshot([member({backhaul})]).extenders[0].link).toEqual(link);
  });

  it('uses port array positions as indexes', () => {
    const ports = parseSnapshot(memberReply('show-mws-member-port-appearances.json')).extenders[0].ports;

    expect(ports.map(({index, label}) => [index, label])).toEqual([
      [0, '0'],
      [1, '1'],
      [2, '2'],
      [3, '4'],
      [4, '5'],
      [5, '6'],
      [6, '7'],
      [7, 'SFP'],
      [8, '8'],
    ]);
  });

  it('keeps the cabled fixture port, speed, and duplex', () => {
    expect(parseSnapshot(memberReply('show-mws-member-alerts.json')).extenders[1].link).toEqual({
      kind: 'wired',
      parentMac: '02:aa:00:00:00:10',
      port: '2',
      speedMbps: 1000,
      duplex: 'full',
    });
  });
});

describe('parseMwsSnapshot rows and shapes', () => {
  it('reports bad rows and keeps valid rows', () => {
    const result = parseMwsSnapshot(
      [
        null,
        {},
        member({cid: 'bad-mac', mac: 'invalid'}),
        {mac: '02:aa:00:00:00:03'},
        member({mac: '02:aa:00:00:00:04', deleted: false}),
        member({cid: 'removed', mac: '02:aa:00:00:00:05', deleted: true}),
      ],
      123,
    );

    expect(result.snapshot.issues).toEqual([
      {index: 0, reason: 'not-an-object'},
      {index: 1, reason: 'no-cid'},
      {index: 2, reason: 'invalid-mac'},
      {index: 3, reason: 'no-cid'},
    ]);
    expect(result.snapshot.extenders.map(({removing}) => removing)).toEqual([false, true]);
    expect([...result.memberMacs]).toEqual(['02:aa:00:00:00:03', '02:aa:00:00:00:04', '02:aa:00:00:00:05']);
    expect(result.memberNodes).toEqual([
      {cid: 'bad-mac', mac: null},
      {cid: 'test-cid', mac: '02:aa:00:00:00:04'},
    ]);
    expect(result.snapshot).not.toHaveProperty('memberMacs');
  });

  it('keeps duplicate MAC rows and omits deleted rows from host-only settings nodes', () => {
    const result = parseMwsSnapshot(
      [
        member({cid: 'removed', deleted: true}),
        member({cid: 'restored'}),
        member({cid: 'unusual', mac: 'bad'}),
      ],
      123,
    );

    expect(result.memberNodes).toEqual([
      {cid: 'restored', mac: '02:aa:00:00:00:01'},
      {cid: 'unusual', mac: null},
    ]);
  });

  it.each([
    {
      name: 'same row twice',
      rows: [member(), member()],
      count: 1,
      issues: [],
    },
    {
      name: 'first MAC row wins',
      rows: [member({'known-host': 'First name'}), member({'known-host': 'Second name'})],
      count: 1,
      issues: [],
      firstName: 'First name',
    },
    {
      name: 'cid on a dropped duplicate MAC',
      rows: [member(), member({cid: 'c2'}), member({cid: 'c2', mac: '02:aa:00:00:00:02'})],
      count: 2,
      issues: [],
    },
    {
      name: 'cid on two retained MACs',
      rows: [member(), member({mac: '02:aa:00:00:00:02'})],
      count: 2,
      issues: [{index: 1, reason: 'duplicate-cid'}],
    },
  ])('deduplicates MACs before checking cids: $name', ({rows, count, issues, firstName}) => {
    const parsed = parseSnapshot(rows);

    expect(parsed.extenders).toHaveLength(count);
    expect(parsed.issues).toEqual(issues);

    if (firstName !== undefined) {
      expect(parsed.extenders[0]?.name).toBe(firstName);
    }
  });

  it.each([
    {name: 'empty array', reply: [], count: 0},
    {name: 'empty object', reply: {}, count: 0},
    {name: 'one object', reply: member(), count: 1},
  ])('accepts $name replies', ({reply, count}) => {
    expect(parseSnapshot(reply).extenders).toHaveLength(count);
  });

  it.each([null, 'member list', {member: []}, {cid: '', mac: '02:aa:00:00:00:01'}])(
    'rejects malformed reply %j',
    (reply) => expectReadError(() => parseMwsSnapshot(reply, 123), 'SHAPE'),
  );
});

describe('parseMwsSnapshot filtered fields and errors', () => {
  it('does not copy controller secrets or associations into the snapshot', () => {
    const reply = member({
      'license': 'synthetic-license',
      'fqdn': 'node.example.invalid',
      'fqdn-certificate-valid': true,
      'cloud-agent-state': 'ACTIVE',
      'auth-token': 'synthetic-token',
      'associations': 17,
    });
    const parsed = parseMwsSnapshot([reply], 123);

    expect(JSON.stringify(parsed.snapshot)).not.toMatch(
      /"license"|"fqdn"|"cloud-agent-state"|"auth-token"|"associations"/,
    );
  });

  it.each([
    {code: '7405600', ident: 'Mws::MemberList', expected: 'UNSUPPORTED'},
    {code: 7405600, ident: 'Mws::MemberList', expected: 'UNSUPPORTED'},
    {code: '7405600', ident: 'Other::MemberList', expected: 'SHAPE'},
    {code: '7405601', ident: 'Mws::MemberList', expected: 'SHAPE'},
    {code: {toString: null, valueOf: null}, ident: 'Mws::MemberList', expected: 'SHAPE'},
  ])('classifies unsupported signature $code / $ident', ({code, ident, expected}) => {
    const reply = {status: [{status: 'error', code, ident}]};

    expectReadError(() => parseMwsSnapshot(reply, 123), expected as MwsReadError['code']);
  });

  it('classifies the pinned unsupported fixture', () => {
    expectReadError(() => parseMwsSnapshot(fixture('show-mws-member-unsupported.json'), 123), 'UNSUPPORTED');
  });
});

describe('parseMwsSnapshot contract fields', () => {
  it('uses generated MAC cases from the shared contract', () => {
    const cases = fixture<{input: string; want: string | null}[]>('contract/mac-addresses.json');

    for (const entry of cases) {
      const parsed = parseMwsSnapshot([member({mac: entry.input})], 123);
      const mac = parsed.snapshot.extenders[0]?.mac ?? null;

      expect(mac, entry.input).toBe(entry.want);
      expect(parsed.snapshot.issues.length > 0, entry.input).toBe(entry.want === null);
    }
  });

  it('maps numeric and string band indexes and ignores unsupported indexes', () => {
    const parsed = parseSnapshot(
      [member({wireless: {band: [{index: 0}, {index: '1'}, {index: 2}, {index: '3'}]}})],
    );

    expect(parsed.extenders[0].bands).toEqual(['2.4', '5', '6']);
  });
});

describe('parseMwsSnapshot odd fields', () => {
  it('trims names, nulls the unspecified address, and normalizes odd fields', () => {
    const parsed = parseMwsSnapshot(
      [member({
        'deleted': false,
        'known-host': '   ',
        'ip': ' 0.0.0.0 ',
        'capabilities': {'known': true, 'unknown-state': 'unreported'},
        'system': {memory: `${'9'.repeat(400)}/1`},
        'port': [{appearance: 'gray-rj45', link: 'dormant', speed: '1000M', duplex: 'unknown'}],
        'wireless': {band: [{index: '3'}]},
        'rci': {update: {status: 'error'}},
      })],
      321,
    );
    const extender = parsed.snapshot.extenders[0];

    expect({
      name: extender.name,
      displayName: extender.displayName,
      ipv4: extender.ipv4,
      capabilities: extender.capabilities,
      removing: extender.removing,
      load: extender.load,
      port: extender.ports[0],
      bands: extender.bands,
      deviceErrors: extender.deviceErrors,
      readAt: parsed.snapshot.readAt,
    }).toEqual({
      name: null,
      displayName: 'Test extender',
      ipv4: null,
      capabilities: {known: true},
      removing: false,
      load: {cpuPercent: null, memoryUsedKb: null, memoryTotalKb: 1, uptimeSec: null},
      port: {index: 0, label: null, appearance: 'gray-rj45', link: null, speedMbps: null, duplex: null},
      bands: [],
      deviceErrors: [''],
      readAt: 321,
    });
    expect(parseSnapshot([member({system: 'x'})]).extenders[0]?.load).toEqual({
      cpuPercent: null,
      memoryUsedKb: null,
      memoryTotalKb: null,
      uptimeSec: null,
    });
  });
});

describe('parseMwsSnapshot device errors', () => {
  it('collects device error messages in reply order', () => {
    const parsed = parseSnapshot(memberReply('show-mws-member-alerts.json'));

    expect(parsed.extenders[0].deviceErrors).toEqual([
      'Update check failed: server is unreachable.',
      'Не удалось запустить точку доступа.',
    ]);
  });
});

describe('parseMwsSnapshot device error edge cases', () => {
  it.each([
    {name: 'the whole rci is the error', rci: {status: 'error'}},
    {name: 'a message that is not text', rci: {a: {status: 'error', message: 42}}},
    {name: 'a blank message', rci: {a: {status: 'error', message: '  '}}},
    {name: 'an error inside an error', rci: {a: {status: 'error', n: {status: 'error', message: 'inner'}}}},
  ])('gives one empty text for $name', ({rci}) => {
    expect(parseSnapshot([member({rci})]).extenders[0].deviceErrors).toEqual(['']);
  });
});

describe('parseMwsSnapshot row flags and parent', () => {
  it('reads removing only when deleted is exactly true', () => {
    const extenders = parseSnapshot([
      member({deleted: 'true'}),
      member({cid: 'second', mac: '02:aa:00:00:00:02', deleted: true}),
    ]).extenders;

    expect(extenders.map((extender) => extender.removing)).toEqual([false, true]);
  });

  it('gives the parent MAC in lower case', () => {
    const link = parseSnapshot([member({backhaul: {ap: 'WifiMaster0/Backhaul0', bridge: 'e000.02:AA:00:00:00:21'}})])
      .extenders[0].link;

    expect(link).toMatchObject({kind: 'wifi', parentMac: '02:aa:00:00:00:21'});
  });
});

describe('parseMwsSupport', () => {
  it.each([
    {name: 'router with MWS', modeReply: {active: 'router'}, components: ['MWS'], expected: {kind: 'controller'}},
    {
      name: 'router with mws-extra',
      modeReply: {active: 'router'},
      components: ['mws-extra'],
      expected: {kind: 'not-controller', reason: 'no-mws-component'},
    },
    {
      name: 'extender without mws',
      modeReply: {active: 'extender'},
      components: [],
      expected: {kind: 'not-controller', reason: 'not-router-mode'},
    },
    {name: 'trimmed router mode', modeReply: {active: ' router '}, components: ['mws'], expected: {kind: 'controller'}},
    {name: 'blank mode', modeReply: {active: ''}, components: ['mws'], expected: {kind: 'unknown'}},
    {name: 'space-only mode', modeReply: {active: ' '}, components: ['mws'], expected: {kind: 'unknown'}},
    {name: 'empty components', modeReply: {active: 'router'}, components: [], expected: {kind: 'unknown'}},
    {name: 'missing mode reply', modeReply: null, components: ['mws'], expected: {kind: 'unknown'}},
    {
      name: 'error mode reply',
      modeReply: {active: 'router', status: [{status: 'error'}]},
      components: ['mws'],
      expected: {kind: 'unknown'},
    },
  ])('classifies $name', ({modeReply, components, expected}) => {
    expect(parseMwsSupport(modeReply, components)).toEqual(expected);
  });
});
