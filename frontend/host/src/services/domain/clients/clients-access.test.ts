import type {ClientAccess, ClientSettings, PolicySnapshot} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import {parsePolicySnapshot} from '../policies/policies-read.js';
import {
  AccessParseError,
  type HostAccessRow,
  NO_SAVED_ROW,
  type SavedHost,
  buildAccessOptions,
  listShowsAccess,
  parseHostAccessRows,
  parsePolicyIds,
  parseSavedHost,
  parseSchedules,
  readAccess,
} from './clients-access.js';
import deviceList from './fixtures/access/show-device-list-access.json';
import hotspot from './fixtures/access/show-ip-hotspot-access.json';
import policies from './fixtures/access/show-sc-ip-policy.json';
import hotspotHosts from './fixtures/access/show-sc-ip-hotspot-host.json';
import schedules from './fixtures/access/show-sc-schedule.json';

const mac = (suffix: string): string => `02:7d:4a:91:c3:${suffix}`;
const rows = parseHostAccessRows(deviceList);

function read(suffix: string): ReturnType<typeof readAccess> {
  return readAccess(rows.get(mac(suffix)), parseSavedHost(hotspotHosts, mac(suffix)));
}

const saved = (overrides: Partial<SavedHost> = {}): SavedHost => ({...NO_SAVED_ROW, ...overrides});

describe('what a client list row says about access', () => {
  it.each(
    [
      {
        why: 'a plain permit row is the default policy',
        mac: '01',
        access: {kind: 'permit'},
        stored: null,
      },
      {
        why: 'no internet',
        mac: '02',
        access: {kind: 'deny'},
        stored: null,
      },
      {
        why: 'a conform row, which the list shows like a schedule row',
        mac: '03',
        access: {kind: 'conform'},
        stored: 'schedule0',
      },
      {
        why: 'a user policy',
        mac: '04',
        access: {kind: 'policy', id: 'Policy0'},
        stored: null,
      },
      {
        why: 'a policy wins over a schedule stored next to it',
        mac: '05',
        access: {kind: 'policy', id: 'Policy0'},
        stored: 'schedule0',
      },
      {
        why: 'no internet wins over a schedule stored next to it, when the saved row says deny',
        mac: '06',
        access: {kind: 'deny'},
        stored: 'schedule0',
      },
      {
        why: 'a client listed as denied outside its schedule hours, when the saved row says permit',
        mac: '0c',
        access: {kind: 'schedule', id: 'schedule0'},
        stored: null,
      },
      {
        why: 'a client listed as denied outside its schedule hours, when the saved row says permit and conform',
        mac: '0d',
        access: {kind: 'conform'},
        stored: 'schedule0',
      },
    ] as const,
  )('reads $why', ({mac: suffix, access, stored}) => {
    expect(read(suffix)).toEqual({access, storedSchedule: stored});
  });

  it('reads a permit row with a schedule as that schedule when the saved configuration has no conform', () => {
    expect(readAccess(rows.get(mac('03')), saved({access: 'permit'}))).toEqual({
      access: {kind: 'schedule', id: 'schedule0'},
      storedSchedule: null,
    });
  });

  it('reads a client without a registered name as following its segment, whatever its row says', () => {
    for (const suffix of ['01', '0b', 'ff']) {
      expect(readAccess(rows.get(mac(suffix)), NO_SAVED_ROW, false)).toEqual({access: {kind: 'conform'},
        storedSchedule: null});
    }
  });

  it.each(
    [
      {why: 'a plain permit row', mac: '01', access: null},
      {why: 'a row listed as denied with its schedule', mac: '0c', access: null},
      {why: 'a plain deny row', mac: '02', access: {kind: 'deny'}},
      {why: 'a policy row', mac: '04', access: {kind: 'policy', id: 'Policy0'}},
    ] as const,
  )('reads $why without the saved configuration as $access', ({mac: suffix, access}) => {
    expect(readAccess(rows.get(mac(suffix)), null).access).toEqual(access);
  });

  it('reads a client listed as denied with its schedule as unknown when the saved row has nothing to say', () => {
    expect(readAccess(rows.get(mac('06')), NO_SAVED_ROW)).toEqual({access: null, storedSchedule: null});
  });

  it('reads a scheduled client as the default policy in domain.policies, which has no schedule choice', () => {
    const scheduled = [{mac: mac('03'), access: 'permit', permit: true, schedule: 'schedule0'}];
    const snapshot = parsePolicySnapshot([{}, scheduled, [], {}], null, 1, null);

    expect(snapshot.hosts).toEqual([{mac: mac('03'), choice: {kind: 'permit'}}]);
    expect(readAccess(rows.get(mac('03')), saved({access: 'permit'})).access).toEqual({kind: 'schedule',
      id: 'schedule0'});
  });

  it('lets the list win over a saved configuration that still says conform', () => {
    for (const suffix of ['02', '04']) {
      expect(readAccess(rows.get(mac(suffix)), saved({conform: true, access: 'permit'})).access).toEqual(
        read(suffix).access,
      );
    }
  });

  it.each(
    [
      {why: 'has no policy field', mac: '07'},
      {why: 'has no schedule field', mac: '08'},
      {why: 'has an access that is neither permit nor deny', mac: '09'},
      {why: 'has a policy that is not text', mac: '0a'},
      {why: 'is not in the list', mac: 'ff'},
    ],
  )('reads a row that $why as unknown, never as the default policy', ({mac: suffix}) => {
    expect(read(suffix)).toEqual({access: null, storedSchedule: null});
  });

  it('reads the rows of firmware without show device-list from the saved row, which says what they do not', () => {
    const fallback = parseHostAccessRows(hotspot);
    const bare = (suffix: string): HostAccessRow | undefined =>
      parseHostAccessRows({host: [{mac: mac(suffix), access: 'permit'}]}).get(mac(suffix));

    expect(readAccess(fallback.get(mac('01')), NO_SAVED_ROW).access).toEqual({kind: 'permit'});
    expect(readAccess(fallback.get(mac('02')), NO_SAVED_ROW).access).toEqual({kind: 'deny'});
    expect(readAccess(bare('03'), parseSavedHost(hotspotHosts, mac('03'))).access).toEqual({kind: 'conform'});
    expect(readAccess(bare('04'), parseSavedHost(hotspotHosts, mac('04'))).access).toEqual({kind: 'policy',
      id: 'Policy0'});
  });

  it('reads the rows of firmware without show device-list as unknown, except for no internet, without the saved row', () => {
    const fallback = parseHostAccessRows(hotspot);

    expect(readAccess(fallback.get(mac('01')), null).access).toBeNull();
    expect(readAccess(fallback.get(mac('02')), null).access).toEqual({kind: 'deny'});
  });

  it('finds a row whatever the form and the letter case of its MAC', () => {
    const listed = parseHostAccessRows({host: [{mac: '02-7D-4A-91-C3-01', access: 'deny'}]});

    expect(listed.get(mac('01'))?.access).toBe('deny');
  });

  it('reads no rows from a reply that is not a client list', () => {
    expect(parseHostAccessRows({host: 'x'}).size).toBe(0);
    expect(parseHostAccessRows(null).size).toBe(0);
  });
});

describe('the saved configuration rows', () => {
  it('reads the row of one client, in a list or alone, whatever the letter case of its MAC', () => {
    expect(parseSavedHost(hotspotHosts, mac('03'))).toEqual({conform: true, access: 'permit', policy: '',
      schedule: 'schedule0'});
    expect(parseSavedHost(hotspotHosts, mac('04'))).toEqual({conform: false, access: 'permit', policy: 'Policy0',
      schedule: ''});
    expect(parseSavedHost(hotspotHosts, mac('06'))).toMatchObject({access: 'deny', schedule: 'schedule0'});
    expect(parseSavedHost({mac: mac('03').toUpperCase(), conform: true}, mac('03')).conform).toBe(true);
  });

  it('reads permit and deny from the flags when the row has no access text', () => {
    expect(parseSavedHost({mac: mac('03'), deny: true}, mac('03')).access).toBe('deny');
    expect(parseSavedHost({mac: mac('03'), permit: true}, mac('03')).access).toBe('permit');
    expect(parseSavedHost({mac: mac('03')}, mac('03')).access).toBeNull();
  });

  it.each([null, undefined, {}, [], [{mac: 'aa:bb:cc:dd:ee:ff', conform: true}]])('reads %j as no row', (reply) => {
    expect(parseSavedHost(reply, mac('03'))).toEqual(NO_SAVED_ROW);
  });

  it('throws on a reply that is not rows', () => {
    expect(() => parseSavedHost('x', mac('03'))).toThrow(AccessParseError);
  });

  it('lists schedules in the device order, with the description as label', () => {
    expect(parseSchedules(schedules)).toEqual([{id: 'schedule0', label: 'Night'}, {id: 'schedule1', label: null}]);
    expect(parseSchedules({schedule0: {description: '  '}})).toEqual([{id: 'schedule0', label: null}]);
    expect(parseSchedules([])).toEqual([]);
    expect(parseSchedules(null)).toEqual([]);
  });

  it('lists policy ids only', () => {
    expect(parsePolicyIds(policies)).toEqual(['Policy0', 'Policy1']);
    expect(parsePolicyIds({status: [], Policy2: {}})).toEqual(['Policy2']);
    expect(parsePolicyIds(undefined)).toEqual([]);
  });
});

describe('what the client list shows of an access write', () => {
  const row = (access: HostAccessRow['access'], policy: string | null, schedule: string | null): HostAccessRow => ({
    access,
    policy,
    schedule,
    priority: null,
    rx: null,
    tx: null,
  });
  const choices = {
    deny: {kind: 'deny'},
    permit: {kind: 'permit'},
    policy: {kind: 'policy', id: 'Policy0'},
    schedule: {kind: 'schedule', id: 'schedule0'},
    conform: {kind: 'conform'},
  } as const satisfies Record<string, ClientAccess>;

  it.each(
    [
      {choice: 'deny', row: row('deny', '', ''), shown: true},
      {choice: 'deny', row: row('permit', '', ''), shown: false},
      {choice: 'permit', row: row('permit', '', ''), shown: true},
      {choice: 'permit', row: row('permit', '', 'schedule0'), shown: false},
      {choice: 'permit', row: row('permit', 'Policy0', ''), shown: false},
      {choice: 'permit', row: row('deny', '', ''), shown: false},
      {choice: 'policy', row: row('permit', 'Policy0', ''), shown: true},
      {choice: 'policy', row: row('permit', 'Policy1', ''), shown: false},
      {choice: 'policy', row: row('permit', 'Policy0', 'schedule0'), shown: false},
      {choice: 'schedule', row: row('permit', '', 'schedule0'), shown: true},
      {choice: 'schedule', row: row('permit', '', 'schedule1'), shown: false},
      {choice: 'schedule', row: row('permit', '', ''), shown: false},
      {choice: 'conform', row: row('permit', '', 'schedule0'), shown: true},
      {choice: 'conform', row: row('permit', '', ''), shown: true},
      {choice: 'conform', row: row('permit', 'Policy0', ''), shown: false},
      {choice: 'policy', row: row('permit', null, null), shown: true},
      {choice: 'schedule', row: row('deny', '', 'schedule0'), shown: true},
      {choice: 'schedule', row: row('deny', '', 'schedule1'), shown: false},
      {choice: 'schedule', row: row('permit', null, null), shown: true},
      {choice: 'schedule', row: row('deny', null, null), shown: false},
      {choice: 'conform', row: row('deny', '', 'schedule0'), shown: true},
      {choice: 'conform', row: row('deny', '', ''), shown: false},
      {choice: 'permit', row: row('deny', '', 'schedule0'), shown: false},
      {choice: 'deny', row: row(null, null, null), shown: false},
    ] as const,
  )('says $shown for $choice against $row', ({choice, row: listed, shown}) => {
    expect(listShowsAccess(choices[choice], listed)).toBe(shown);
  });

  it('shows nothing when the list has no row for the client', () => {
    expect(listShowsAccess({kind: 'permit'}, undefined)).toBe(false);
  });
});

describe('the access choices', () => {
  const settings = (overrides: Partial<ClientSettings> = {}): ClientSettings => ({
    mac: mac('01'),
    name: 'Laptop',
    fixedIp: null,
    lanNetworks: [],
    wifi: null,
    access: {kind: 'permit'},
    storedSchedule: null,
    priority: null,
    speedLimitKbps: null,
    schedules: parseSchedules(schedules),
    policyIds: parsePolicyIds(policies),
    readAt: 1,
    ...overrides,
  });
  const snapshot = (hostsIssue: boolean): PolicySnapshot =>
    parsePolicySnapshot(
      [
        {Policy0: {description: 'Work'}, Policy1: {description: 'Guests'}},
        hostsIssue ? [{mac: 'x', access: 'maybe'}] : [],
        [],
        {},
      ],
      null,
      1,
      null,
    );

  it('lists as the segment, default policy, by schedule, no internet, then the policies of the device', () => {
    expect(
      buildAccessOptions(settings(), {policies: snapshot(false), segmentPolicyLabel: 'Work'}).map((
        {access, label, disabled},
      ) => ({
        access,
        label,
        disabled,
      })),
    ).toEqual([
      {access: {kind: 'conform'}, label: {kind: 'segment', policy: 'Work'}, disabled: false},
      {access: {kind: 'permit'}, label: {kind: 'default'}, disabled: false},
      {access: {kind: 'schedule', id: 'schedule0'}, label: {kind: 'schedule'}, disabled: false},
      {access: {kind: 'deny'}, label: {kind: 'deny'}, disabled: false},
      {access: {kind: 'policy', id: 'Policy0'}, label: {kind: 'policy', text: 'Work'}, disabled: false},
      {access: {kind: 'policy', id: 'Policy1'}, label: {kind: 'policy', text: 'Guests'}, disabled: false},
    ]);
  });

  it('names the segment without a policy when none is known, and a policy by its id without the policy list', () => {
    const options = buildAccessOptions(settings());

    expect(options[0]?.label).toEqual({kind: 'segment', policy: null});
    expect(options.at(-1)?.label).toEqual({kind: 'policy', text: 'Policy1'});
  });

  it('offers the schedule the client has, else the stored one, else the first', () => {
    const idOf = (overrides: Partial<ClientSettings>): unknown => buildAccessOptions(settings(overrides))[2]?.access;

    expect(idOf({access: {kind: 'schedule', id: 'schedule1'}})).toEqual({kind: 'schedule', id: 'schedule1'});
    expect(idOf({access: {kind: 'conform'}, storedSchedule: 'schedule1'})).toEqual({kind: 'schedule', id: 'schedule1'});
    expect(idOf({storedSchedule: 'schedule9'})).toEqual({kind: 'schedule', id: 'schedule0'});
  });

  it('keeps every choice enabled when domain.policies has an issue in a section that is not the hosts', () => {
    const issue = {section: 'segments', path: 'ip.hotspot.policy', index: 0} as const;
    const options = buildAccessOptions(settings(), {policies: {...snapshot(false), issues: [issue]}});

    expect(options.some(({disabled}) => disabled)).toBe(false);
  });

  it('takes both parts of its input as optional', () => {
    expect(buildAccessOptions(settings(), {})[0]?.label).toEqual({kind: 'segment', policy: null});
    expect(buildAccessOptions(settings(), {segmentPolicyLabel: 'Work'})[0]?.label).toEqual({kind: 'segment',
      policy: 'Work'});
  });

  it('disables "by schedule" alone when the device has no schedule', () => {
    const options = buildAccessOptions(settings({schedules: []}));

    expect(options.map(({disabled}) => disabled)).toEqual([false, false, true, false, false, false]);
    expect(options[2]?.access).toBeNull();
  });

  it.each(
    [
      {why: 'the access of the client is in a form this host does not know', settings: {access: null}, policies: false},
      {why: 'domain.policies found the hosts unwritable', settings: {}, policies: true},
    ],
  )('disables every choice when $why', ({settings: overrides, policies: hostsIssue}) => {
    const options = buildAccessOptions(settings(overrides), {policies: snapshot(hostsIssue)});

    expect(options.every(({disabled}) => disabled)).toBe(true);
  });
});
