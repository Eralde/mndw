import {describe, expect, it} from 'vitest';
import {loadFixture} from '../../fixtures/load';
import {parseMwsWlanNetworks, parseRadiusSegments} from '../../api/mws-wlan-config';
import {normalizeMembers} from '../../api/normalize';
import type {MwsWlanNetwork} from '../../api/rci.types';
import {buildMap} from './map-builder';
import {type NodeAlertKind, type WlanSecurity, computeNodeAlerts, effectiveEncryption} from './node-alerts';
import type {ControllerInfo, MwsNode} from './mws.types';

const CONTROLLER: ControllerInfo = {
  mac: '02:7d:4a:91:c3:10',
  ip: '192.168.1.1',
  name: 'Router',
  model: 'Hopper',
  firmware: '6.0.0',
  interfaceUptime: 100,
  isOnline: true,
};

const NO_RADIUS: ReadonlySet<string> = new Set();

const network = (overrides: Partial<MwsWlanNetwork> = {}): MwsWlanNetwork => {
  return {
    id: 'NET__',
    ssid: 'Net',
    enabled: true,
    bands: ['0', '1'],
    segment: 'Bridge0',
    encryption: 'wpa2',
    hasPsk: true,
    saeExtKey: false,
    gcmp256: false,
    ...overrides,
  };
};

const security = (networks: MwsWlanNetwork[], radiusSegments: ReadonlySet<string> = NO_RADIUS): WlanSecurity => {
  return {networks, radiusSegments};
};

const node = (overrides: Partial<MwsNode> = {}): MwsNode => {
  return {
    id: '02:7d:4a:91:c3:31',
    cid: 'cid',
    name: 'Extender',
    model: null,
    ip: null,
    mac: '02:7d:4a:91:c3:31',
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients: [],
    dualBand: true,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
    ...overrides,
  };
};

const kinds = (target: MwsNode, wlan: WlanSecurity | null): NodeAlertKind[] => {
  return computeNodeAlerts(target, wlan).map((alert) => alert.kind);
};

const extenders = (records: ReturnType<typeof normalizeMembers>): MwsNode[] => {
  const found: MwsNode[] = [];
  const stack = buildMap(records, [], CONTROLLER);

  while (stack.length > 0) {
    const current = stack.pop();

    if (current === undefined) {
      continue;
    }

    if (!current.isController) {
      found.push(current);
    }

    stack.push(...current.children.map((link) => link.node));
  }

  return found;
};

const fixtureNodes = (name: string): MwsNode[] => {
  return extenders(normalizeMembers(loadFixture(name)));
};

describe('effectiveEncryption', () => {
  it('keeps the configured encryption of a plain network', () => {
    expect(effectiveEncryption(network({encryption: 'wpa2+3'}), NO_RADIUS)).toBe('wpa2+3');
    expect(effectiveEncryption(network({encryption: 'owe', hasPsk: false}), NO_RADIUS)).toBe('owe');
  });

  it.each([
    ['wpa2', 'wpa2-eap'],
    ['wpa2+3', 'wpa2+3-eap-transition'],
    ['wpa3', 'wpa3-eap'],
  ])('maps %s without a password on a RADIUS segment to %s', (encryption, want) => {
    const radius = new Set(['Bridge0']);

    expect(effectiveEncryption(network({encryption, hasPsk: false}), radius)).toBe(want);
  });

  it('leaves an encryption without an EAP variant unchanged', () => {
    expect(effectiveEncryption(network({encryption: 'owe', hasPsk: false}), new Set(['Bridge0']))).toBe('owe');
  });

  it('does not map a network with a password, or on a segment without RADIUS, or without a segment', () => {
    const radius = new Set(['Bridge1']);

    expect(effectiveEncryption(network({encryption: 'wpa2', hasPsk: true}), new Set(['Bridge0']))).toBe('wpa2');
    expect(effectiveEncryption(network({encryption: 'wpa2', hasPsk: false}), radius)).toBe('wpa2');
    expect(effectiveEncryption(network({encryption: 'wpa2', hasPsk: false, segment: null}), radius)).toBe('wpa2');
  });

  it('maps wpa3 with the SAE extended key to wpa3-sae-ext, and nothing else', () => {
    expect(effectiveEncryption(network({encryption: 'wpa3', saeExtKey: true}), NO_RADIUS)).toBe('wpa3-sae-ext');
    expect(effectiveEncryption(network({encryption: 'wpa2+3', saeExtKey: true}), NO_RADIUS)).toBe('wpa2+3');
    expect(effectiveEncryption(network({encryption: 'wpa3', saeExtKey: false}), NO_RADIUS)).toBe('wpa3');
  });

  it('prefers the EAP variant over the SAE extended key', () => {
    const radius = new Set(['Bridge0']);

    expect(effectiveEncryption(network({encryption: 'wpa3', hasPsk: false, saeExtKey: true}), radius))
      .toBe('wpa3-eap');
  });
});

describe('computeNodeAlerts: feature alerts', () => {
  it.each(
    [
      ['wpa3', 'no-wpa3', 'wpa3'],
      ['wpa3', 'no-wpa3', 'wpa3-eap'],
      ['wpa3', 'no-wpa3', 'wpa3-eap-suite-b'],
      ['wpa3', 'no-wpa3', 'wpa3-sae-ext'],
      ['owe', 'no-owe', 'owe'],
      ['wpa-eap', 'no-wpa-eap', 'wpa2-eap'],
      ['wpa-eap', 'no-wpa-eap', 'wpa+wpa2-eap'],
      ['wpa-eap', 'no-wpa-eap', 'wpa2+3-eap-transition'],
      ['wpa-eap', 'no-wpa-eap', 'wpa3-eap'],
      ['wpa-eap', 'no-wpa-eap', 'wpa3-eap-suite-b'],
      ['sae-ext-key', 'no-sae-ext-key', 'wpa3-sae-ext'],
    ] as const,
  )('%s=false and an enabled %s network raises %s', (capability, kind, encryption) => {
    const target = node({capabilities: {[capability]: false}});
    const wlan = security([network({encryption})]);

    expect(kinds(target, wlan)).toContain(kind);
  });

  it.each(
    [
      ['wpa3', 'wpa3'],
      ['owe', 'owe'],
      ['wpa-eap', 'wpa2-eap'],
      ['sae-ext-key', 'wpa3-sae-ext'],
    ] as const,
  )('%s raises nothing when the extender supports it', (capability, encryption) => {
    const target = node({capabilities: {[capability]: true}});

    expect(kinds(target, security([network({encryption})]))).toEqual([]);
  });

  it.each(
    [
      ['wpa3', 'wpa3'],
      ['owe', 'owe'],
      ['wpa-eap', 'wpa2-eap'],
      ['sae-ext-key', 'wpa3-sae-ext'],
    ] as const,
  )('%s raises nothing when the capability is missing (unknown)', (_capability, encryption) => {
    expect(kinds(node({capabilities: {}}), security([network({encryption})]))).toEqual([]);
  });

  it('does not count WPA3 transition or WPA2 networks as WPA3-only', () => {
    const target = node({capabilities: {'wpa3': false, 'sae-ext-key': false}});

    expect(kinds(target, security([network({encryption: 'wpa2+3'}), network({encryption: 'wpa2'})]))).toEqual([]);
  });

  it('ignores disabled networks for the encryption alerts', () => {
    const target = node({capabilities: {'wpa3': false, 'owe': false, 'wpa-eap': false, 'sae-ext-key': false}});
    const wlan = security([
      network({encryption: 'wpa3', enabled: false}),
      network({encryption: 'owe', enabled: false}),
      network({encryption: 'wpa3', saeExtKey: true, enabled: false}),
    ]);

    expect(kinds(target, wlan)).toEqual([]);
  });

  it('finds EAP and SAE-ext through the effective encryption', () => {
    const target = node({capabilities: {'wpa3': false, 'wpa-eap': false, 'sae-ext-key': false}});
    const radius = new Set(['Bridge7']);

    expect(kinds(target, security([network({encryption: 'wpa2', hasPsk: false, segment: 'Bridge7'})], radius)))
      .toEqual(['no-wpa-eap']);
    expect(kinds(target, security([network({encryption: 'wpa3', saeExtKey: true})]))).toEqual([
      'no-wpa3',
      'no-sae-ext-key',
    ]);
  });

  it('raises no-gcmp256 for any network with GCMP-256 on, enabled or not', () => {
    const target = node({capabilities: {gcmp256: false}});

    expect(kinds(target, security([network({gcmp256: true, enabled: false})]))).toEqual(['no-gcmp256']);
    expect(kinds(target, security([network({gcmp256: true})]))).toEqual(['no-gcmp256']);
    expect(kinds(target, security([network({gcmp256: false})]))).toEqual([]);
    expect(kinds(node({capabilities: {gcmp256: true}}), security([network({gcmp256: true})]))).toEqual([]);
    expect(kinds(node(), security([network({gcmp256: true})]))).toEqual([]);
  });

  it('does not count a network without a segment for the encryption alerts', () => {
    const target = node({capabilities: {'wpa3': false, 'owe': false, 'wpa-eap': false, 'sae-ext-key': false}});
    const wlan = security([
      network({id: 'A', encryption: 'wpa3', segment: null}),
      network({id: 'B', encryption: 'owe', segment: null}),
      network({id: 'C', encryption: 'wpa3', saeExtKey: true, segment: null}),
      network({id: 'D', encryption: 'wpa2', hasPsk: false, segment: null}),
    ]);

    expect(kinds(target, wlan)).toEqual([]);
  });

  it('still counts a network without a segment for no-gcmp256', () => {
    const target = node({capabilities: {gcmp256: false}});

    expect(kinds(target, security([network({gcmp256: true, segment: null})]))).toEqual(['no-gcmp256']);
  });

  it('computes no feature alerts without networks, and none when the security data is unknown', () => {
    const target = node({capabilities: {wpa3: false, owe: false, gcmp256: false}});

    expect(kinds(target, security([]))).toEqual([]);
    expect(kinds(target, null)).toEqual([]);
  });

  it('lists feature alerts in a fixed order', () => {
    const target = node({capabilities: {'wpa3': false, 'owe': false, 'wpa-eap': false, 'gcmp256': false}});
    const wlan = security([
      network({id: 'A', encryption: 'owe'}),
      network({id: 'B', encryption: 'wpa3-eap', gcmp256: true}),
    ]);

    expect(kinds(target, wlan)).toEqual(['no-wpa3', 'no-owe', 'no-wpa-eap', 'no-gcmp256']);
  });

  it('carries no message on a feature alert', () => {
    const alerts = computeNodeAlerts(node({capabilities: {wpa3: false}}), security([network({encryption: 'wpa3'})]));

    expect(alerts).toEqual([{kind: 'no-wpa3', message: null}]);
  });
});

describe('computeNodeAlerts: device errors and removal', () => {
  it('raises one device-error per message, keeping the full device text', () => {
    const alerts = computeNodeAlerts(node({deviceErrors: ['First text.', 'Второй текст.']}), null);

    expect(alerts).toEqual([
      {kind: 'device-error', message: 'First text.'},
      {kind: 'device-error', message: 'Второй текст.'},
    ]);
  });

  it('still raises a device-error for an error without a message, carrying the empty text', () => {
    expect(computeNodeAlerts(node({deviceErrors: ['']}), null)).toEqual([{kind: 'device-error', message: ''}]);
  });

  it('raises nothing for a member without error messages', () => {
    expect(kinds(node(), security([]))).toEqual([]);
  });

  it('raises deleting for a member being removed, with or without security data', () => {
    expect(kinds(node({deleted: true}), null)).toEqual(['deleting']);
    expect(kinds(node({deleted: true}), security([]))).toEqual(['deleting']);
  });

  it('orders device errors, then feature alerts, then deleting', () => {
    const target = node({deviceErrors: ['Broken.'], deleted: true, capabilities: {wpa3: false}});

    expect(kinds(target, security([network({encryption: 'wpa3'})]))).toEqual([
      'device-error',
      'no-wpa3',
      'deleting',
    ]);
  });
});

describe('computeNodeAlerts: controller and offline members', () => {
  const everything = node({
    deviceErrors: ['Broken.'],
    deleted: true,
    capabilities: {wpa3: false, gcmp256: false},
  });
  const wlan = security([network({encryption: 'wpa3', gcmp256: true})]);

  it('gives the controller no alerts at all', () => {
    expect(computeNodeAlerts({...everything, isController: true}, wlan)).toEqual([]);
  });

  it('gives an offline extender feature alerts and removal, but no device errors', () => {
    expect(kinds({...everything, isOnline: false}, wlan)).toEqual(['no-wpa3', 'no-gcmp256', 'deleting']);
  });
});

describe('computeNodeAlerts: fixtures', () => {
  const wlan = security(
    parseMwsWlanNetworks(loadFixture('show-sc-mws-wlan.json')),
    parseRadiusSegments(loadFixture('show-sc-interface-radius.json')),
  );

  it('raises the expected alerts for each member of the alert fixture', () => {
    const byMac = new Map(fixtureNodes('show-mws-member-alerts.json').map((member) => [member.mac, member]));
    const alertsOf = (mac: string) => {
      const member = byMac.get(mac);

      return member === undefined ? null : computeNodeAlerts(member, wlan);
    };

    expect(alertsOf('02:7d:4a:91:c3:31')?.map((alert) => [alert.kind, alert.message])).toEqual([
      ['device-error', 'Update check failed: server is unreachable.'],
      ['device-error', 'Не удалось запустить точку доступа.'],
      ['no-owe', null],
      ['no-wpa-eap', null],
      ['no-gcmp256', null],
    ]);
    // The member that supports everything is clean.
    expect(alertsOf('02:7d:4a:91:c3:32')).toEqual([]);
    // Offline member: feature alerts only (no wpa3 and no gcmp256 here).
    expect(alertsOf('02:7d:4a:91:c3:33')?.map((alert) => alert.kind)).toEqual(['no-gcmp256']);
    // Only the errors counter, no capability keys, but being removed.
    expect(alertsOf('02:7d:4a:91:c3:34')?.map((alert) => alert.kind)).toEqual(['deleting']);
  });

  it('raises the WPA3 alerts once the WPA3 network of the fixture is enabled', () => {
    const member = fixtureNodes('show-mws-member-alerts.json').find((entry) => entry.mac === '02:7d:4a:91:c3:31');
    const guestOn = security(
      wlan.networks.map((entry) => entry.id === 'Guest__' ? {...entry, enabled: true} : entry),
      wlan.radiusSegments,
    );

    expect(member === undefined ? null : kinds(member, guestOn)).toEqual([
      'device-error',
      'device-error',
      'no-wpa3',
      'no-owe',
      'no-wpa-eap',
      'no-sae-ext-key',
      'no-gcmp256',
    ]);
  });

  it('raises no feature alert for the member that lacks wpa3 when no enabled network is WPA3-only', () => {
    const member = fixtureNodes('show-mws-member-alerts.json').find((entry) => entry.mac === '02:7d:4a:91:c3:33');
    const onlyTransition = security([network({encryption: 'wpa2+3'})]);

    expect(member === undefined ? null : kinds(member, onlyTransition)).toEqual([]);
  });

  it('pins the 6.0 member shape against the S1 WLAN fixtures', () => {
    interface MemberBody {
      readonly show: {readonly mws: {readonly member: unknown}};
    }

    const body = loadFixture<readonly MemberBody[]>('show-mws-member-wireless.json');
    const controller = {...CONTROLLER, mac: '02:7d:4a:91:c3:01'};
    const roots = buildMap(normalizeMembers(body[0]?.show.mws.member), [], controller);
    const members = new Map<string, MwsNode>();
    const stack = [...roots];

    while (stack.length > 0) {
      const current = stack.pop();

      if (current === undefined) {
        continue;
      }

      members.set(current.mac, current);
      stack.push(...current.children.map((link) => link.node));
    }

    const alertKinds = (mac: string) => {
      const member = members.get(mac);

      return member === undefined ? null : kinds(member, wlan);
    };

    // Buddy 6
    expect(alertKinds('02:7d:4a:91:c3:10')).toEqual(['no-gcmp256']);
    // Hero 4G+
    expect(alertKinds('02:7d:4a:91:c3:12')).toEqual(['no-wpa-eap']);
    expect(members.get('02:7d:4a:91:c3:12')?.hasModem).toBe(true);
    expect(members.get('02:7d:4a:91:c3:10')?.hasModem).toBe(false);
    // Atlas SE and Buddy 5 are offline
    expect(members.get('02:7d:4a:91:c3:13')?.isOnline).toBe(false);
    expect(alertKinds('02:7d:4a:91:c3:13')).toEqual(['no-gcmp256']);
    expect(members.get('02:7d:4a:91:c3:14')?.isOnline).toBe(false);
    expect(alertKinds('02:7d:4a:91:c3:14')).toEqual(['no-gcmp256']);
  });

  it.each([
    'show-mws-member.json',
    'show-mws-member-port-appearances.json',
  ])('gives the 5.x fixture %s no alerts', (name) => {
    const raw = loadFixture<unknown>(name);
    const records = normalizeMembers(Array.isArray(raw) ? raw : (raw as {member: unknown}).member);
    const nodes = extenders(records);

    expect(nodes.length).toBeGreaterThan(0);

    for (const member of nodes) {
      expect(computeNodeAlerts(member, wlan)).toEqual([]);
    }
  });
});
