// @vitest-environment happy-dom
import {describe, expect, it, vi} from 'vitest';
import {createTestI18n} from '@mndw/sdk/testing';
import type {ClientRecord, WirelessConnectionInfo} from '../services/clients.js';
import type {ClientNameView, ConnectionView, TitledText} from './cell-views.js';
import {type WakeHandlers, buildColumns} from './columns.js';
import {NO_NODE_NAMES} from './remembered-link.js';
import {DEFAULT_RSSI_THRESHOLDS} from './rssi.js';

const translator = createTestI18n({
  'wake.label': 'Wake',
  'wake.aria': 'Wake {name}',
  'column.name': 'Name',
  'column.address': 'IP address',
  'column.connection': 'Connection',
  'column.uptime': 'Uptime',
  'column.last-seen': 'Last seen',
  'link.online': 'Online',
  'link.offline': 'Offline',
  'link.unavailable': 'Unavailable',
  'rssi': 'RSSI',
  'rssi-level.good': 'Signal: good',
  'rssi-level.fair': 'Signal: fair',
  'rssi-level.weak': 'Signal: weak',
  'port': 'Port',
  'elapsed.ago': '{duration} ago',
  'connection.last.wifi': 'Last time: Wi-Fi, {ago}',
  'connection.last.wifi-node': 'Last time: Wi-Fi, node “{node}”, {ago}',
  'client-dialog.open': 'Client settings: {name}',
});

const russianTranslator = createTestI18n({'port': 'Порт', 'elapsed.ago': '{duration} назад'}, 'ru');

function client(overrides: Partial<ClientRecord> = {}): ClientRecord {
  return {
    mac: '02:00:00:00:00:01',
    displayName: 'Alpha',
    hostname: null,
    ip: '192.168.1.2',
    link: 'up',
    active: true,
    connectionType: 'unknown',
    connection: null,
    uptime: null,
    lastSeen: null,
    traffic: null,
    remembered: null,
    ...overrides,
  };
}

function accessorOf(id: string): (row: ClientRecord) => unknown {
  const col = buildColumns(translator, DEFAULT_RSSI_THRESHOLDS, NO_NODE_NAMES).find((candidate) => candidate.id === id);

  if (col === undefined || typeof col.accessor !== 'function') {
    throw new Error(`no function accessor for ${id}`);
  }

  return col.accessor as (row: ClientRecord) => unknown;
}

describe('buildColumns', () => {
  it('produces the expected column ids in order', () => {
    expect(buildColumns(translator, DEFAULT_RSSI_THRESHOLDS, NO_NODE_NAMES).map((column) => column.id))
      .toEqual(['name', 'address', 'connection', 'uptime', 'lastSeen']);
  });

  it('marks only address/connection/uptime/lastSeen hideable; name explicitly not', () => {
    const byId = new Map(
      buildColumns(translator, DEFAULT_RSSI_THRESHOLDS, NO_NODE_NAMES).map((column) => [column.id, column.hideable]),
    );

    expect(byId.get('name')).toBe(false);
    expect([byId.get('address'), byId.get('connection'), byId.get('uptime'), byId.get('lastSeen')])
      .toEqual([true, true, true, true]);
  });

  it('pins the name column and marks uptime/lastSeen nowrap', () => {
    const byId = new Map(
      buildColumns(translator, DEFAULT_RSSI_THRESHOLDS, NO_NODE_NAMES).map((column) => [column.id, column]),
    );

    expect(byId.get('name')?.sticky).toBe('start');
    expect(byId.get('name')?.width).toBe('12rem');
    expect(byId.get('uptime')?.nowrap).toBe(true);
    expect(byId.get('lastSeen')?.nowrap).toBe(true);
  });

  it('name accessor places the client name beside its three-state activity view', () => {
    expect(accessorOf('name')(client({link: 'up'})))
      .toEqual({displayName: 'Alpha', link: {tone: 'up', label: 'Online'}} satisfies ClientNameView);
    expect(accessorOf('name')(client({link: 'down'})))
      .toEqual({displayName: 'Alpha', link: {tone: 'down', label: 'Offline'}} satisfies ClientNameView);
    expect(accessorOf('name')(client({link: null})))
      .toEqual({displayName: 'Alpha', link: {tone: 'unavailable', label: 'Unavailable'}} satisfies ClientNameView);
  });

  function nameWith(
    row: ClientRecord,
    wake?: WakeHandlers,
    open?: {onOpen: (client: ClientRecord) => void},
  ): ClientNameView {
    const col = buildColumns(translator, DEFAULT_RSSI_THRESHOLDS, NO_NODE_NAMES, wake, open).find((candidate) =>
      candidate.id === 'name'
    );

    return (col?.accessor as (row: ClientRecord) => ClientNameView)(row);
  }

  describe('wake action', () => {
    it('is offered on offline rows only', () => {
      const wake: WakeHandlers = {isSending: () => false, onWake: () => {}};

      expect(nameWith(client({active: true}), wake).wake).toBeUndefined();
      expect(nameWith(client({active: false, link: null}), wake).wake)
        .toMatchObject({label: 'Wake', ariaLabel: 'Wake Alpha'});
    });

    it('is not offered when the table has no wake handlers', () => {
      expect(nameWith(client({active: false}), undefined).wake).toBeUndefined();
    });

    it('answers the sending state for its own row when asked, not when the column is built', () => {
      const sending = new Set<string>();
      const wake: WakeHandlers = {isSending: (mac) => sending.has(mac), onWake: () => {}};
      const view = nameWith(client({active: false}), wake).wake;

      expect(view?.isSending()).toBe(false);

      sending.add('02:00:00:00:00:01');

      expect(view?.isSending()).toBe(true);
      expect(nameWith(client({active: false, mac: '02:00:00:00:00:02'}), wake).wake?.isSending()).toBe(false);
    });

    it('hands the row to the handler when the action runs', () => {
      const onWake = vi.fn();
      const row = client({active: false});

      nameWith(row, {isSending: () => false, onWake}).wake?.onWake();

      expect(onWake).toHaveBeenCalledWith(row);
    });
  });

  describe('open action', () => {
    it('adds the accepted accessible name and opens the row when handlers are given', () => {
      const onOpen = vi.fn();
      const row = client();

      const view = nameWith(row, undefined, {onOpen});

      expect(view.open?.ariaLabel).toBe('Client settings: Alpha');
      view.open?.onOpen();
      expect(onOpen).toHaveBeenCalledWith(row);
    });

    it('is absent without an open handler', () => {
      expect(nameWith(client()).open).toBeUndefined();
    });
  });

  it.each([
    ['an online row shows its IP', {ip: '10.0.0.1'}, '10.0.0.1'],
    ['an online row without an IP shows a dash', {ip: null}, '—'],
    ['an offline row shows a dash even with an old IP', {ip: '10.0.0.1', active: false}, '—'],
  ])('address accessor: %s, with the MAC under it', (_label, overrides, primary) => {
    expect(accessorOf('address')(client(overrides))).toEqual({primary, mac: '02:00:00:00:00:01'});
  });

  it('connection accessor keeps wireless rows identifiable with RSSI, transmit rate, and level', () => {
    const wireless: WirelessConnectionInfo = {accessPointId: 'ap0', txrate: 300, rssi: -50, txss: 2};

    expect(accessorOf('connection')(client({connectionType: 'wireless', connection: wireless})))
      .toEqual(
        {
          kind: 'wireless',
          label: 'RSSI',
          rssi: '-50',
          rate: '300 Mb/s',
          quality: 'good',
          title: 'Signal: good',
        } satisfies ConnectionView,
      );
  });

  it('connection accessor dashes a missing RSSI and leaves it uncolored', () => {
    const wireless: WirelessConnectionInfo = {accessPointId: 'ap0', txrate: 300, rssi: null, txss: 2};

    expect(accessorOf('connection')(client({connectionType: 'wireless', connection: wireless})))
      .toEqual(
        {
          kind: 'wireless',
          label: 'RSSI',
          rssi: '—',
          rate: '300 Mb/s',
          quality: 'unknown',
          title: undefined,
        } satisfies ConnectionView,
      );
  });

  it('connection accessor shows the remembered connection of an offline client, and a dash without one', () => {
    const offline = {active: false, link: 'down'} as const;
    const remembered = {kind: 'wifi', node: {kind: 'controller'}, ageSeconds: 3 * 86_400} as const;
    const named = buildColumns(translator, DEFAULT_RSSI_THRESHOLDS, {controller: 'Router', extenders: new Map()})
      .find((candidate) => candidate.id === 'connection')?.accessor as (row: ClientRecord) => unknown;

    expect(named(client({...offline, remembered}))).toEqual(
      {kind: 'remembered', icon: 'wifi', text: 'Last time: Wi-Fi, node “Router”, 3 days ago'} satisfies ConnectionView,
    );
    expect(accessorOf('connection')(client({...offline, remembered: null}))).toEqual({kind: 'none'});
  });

  it('connection accessor is none for unknown', () => {
    expect(accessorOf('connection')(client())).toEqual({kind: 'none'} satisfies ConnectionView);
  });

  it('connection accessor builds a wired line with speed and port', () => {
    expect(accessorOf('connection')(client({connectionType: 'wired', connection: {speed: 1000, port: '2'}})))
      .toEqual({kind: 'wired', speed: '1,000 Mb/s', port: 'Port 2'} satisfies ConnectionView);
  });

  it('connection accessor dashes invalid wired speed and port', () => {
    expect(accessorOf('connection')(client({connectionType: 'wired', connection: {speed: null, port: null}})))
      .toEqual({kind: 'wired', speed: '—', port: '—'} satisfies ConnectionView);
    expect(
      accessorOf('connection')(client({connectionType: 'wired', connection: {speed: Number.NaN, port: 'undefined'}})),
    )
      .toEqual({kind: 'wired', speed: '—', port: '—'} satisfies ConnectionView);
  });

  it('uptime accessor returns a dash with no title when null', () => {
    expect(accessorOf('uptime')(client({uptime: null})))
      .toEqual({text: '—', title: undefined} satisfies TitledText);
  });

  it('uptime shows the two largest units and carries the full duration as the title', () => {
    expect(accessorOf('uptime')(client({uptime: 1483}))).toEqual(
      {text: '24m 43s', title: '24 minutes, 43 seconds'} satisfies TitledText,
    );
    expect(accessorOf('uptime')(client({uptime: 99_015}))).toEqual(
      {text: '1d 3h', title: '1 day, 3 hours, 30 minutes, 15 seconds'} satisfies TitledText,
    );
  });

  it('lastSeen shows the elapsed time through the translated "ago" message', () => {
    expect(accessorOf('lastSeen')(client({lastSeen: 12}))).toEqual(
      {text: '12s ago', title: '12 seconds'} satisfies TitledText,
    );
  });

  it('formats durations, speeds and the "ago" message in Russian', () => {
    const columns = buildColumns(russianTranslator, DEFAULT_RSSI_THRESHOLDS, NO_NODE_NAMES);
    const accessor = (id: string): (row: ClientRecord) => unknown =>
      columns.find((candidate) => candidate.id === id)?.accessor as (row: ClientRecord) => unknown;
    const wireless: WirelessConnectionInfo = {accessPointId: 'ap0', txrate: 300, rssi: -50, txss: 2};

    expect(accessor('uptime')(client({uptime: 1483}))).toEqual(
      {text: '24 мин 43 с', title: '24 минуты 43 секунды'} satisfies TitledText,
    );
    expect(accessor('lastSeen')(client({lastSeen: 121}))).toEqual(
      {text: '2 мин 1 с назад', title: '2 минуты 1 секунда'} satisfies TitledText,
    );
    expect((accessor('connection')(client({connectionType: 'wireless', connection: wireless})) as {rate: string}).rate)
      .toBe('300 Мбит/с');
  });
});
