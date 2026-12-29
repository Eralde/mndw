import {expect, it} from 'vitest';
import {createInterfaces} from '@mndw/sdk/interfaces';
import {createTestInterfaceReplies, createTestPluginContext} from '@mndw/sdk/testing';
import fixture from '../fixtures/interfaces.KN-4310.json';
import {type LinkInfo, linkFromEntity} from './link.js';

type Entry = Record<string, unknown>;

const WAN = 'GigabitEthernet1/0';
const LAN1 = 'GigabitEthernet0/0';
const LAN4 = 'GigabitEthernet0/3';
const NO_PORT_FIELDS = {
  speedMbps: null,
  duplex: null,
  autoNegotiation: null,
  flowControl: null,
  eee: null,
  lastChangeSeconds: null,
  role: null,
  activeMedium: '',
  dslTechnology: null,
} as const;

/** The link view of one interface of the KN-4310 capture, after `patch` changed its live entry (or added `extra`). */
function linkOf(
  id: string,
  patch: Entry = {},
  extra: Record<string, Entry> = {},
  ipoe: Record<string, unknown> = {},
): LinkInfo | null {
  const show = structuredClone(fixture.show) as Record<string, Entry>;
  const key = Object.keys(show).find((candidate) => show[candidate].id === id);

  if (key !== undefined) {
    show[key] = {...show[key], ...patch};
  }

  const test = createTestPluginContext({
    device: {
      interfaces: {
        replies: createTestInterfaceReplies({show: {...show, ...extra}, sc: structuredClone(fixture.sc), ipoe}),
      },
    },
  });
  const link = linkFromEntity(createInterfaces(test.context).collection?.get(id) ?? null);

  test.unmount();

  return link;
}

it('maps an up port with its speed, duplex, toggles and last change', () => {
  expect(linkOf(LAN4)).toEqual({
    status: 'up',
    speedMbps: 100,
    duplex: 'full',
    autoNegotiation: true,
    flowControl: true,
    eee: false,
    lastChangeSeconds: 1745.394447,
    dslTechnology: null,
    role: null,
    activeMedium: 'ethernet',
  });
});

it('maps a down port to down with no speed and duplex', () => {
  expect(linkOf(LAN1)).toMatchObject({status: 'down', speedMbps: null, duplex: null, lastChangeSeconds: 1761.816996});
});

it('drops a zero speed and a duplex other than full and half', () => {
  expect(linkOf(LAN4, {speed: '0', duplex: 'unknown'})).toMatchObject({speedMbps: null, duplex: null});
});

it('gives the inet role to the port the saved configuration makes the WAN port', () => {
  expect(linkOf(WAN)?.role).toBe('inet');
  expect(linkOf(LAN4)?.role).toBeNull();
});

it('gives no inet role to a port that only carries IPTV, and keeps it on a port that carries both', () => {
  const iptvOnly = {GigabitEthernet1: {'inet-port': '0', 'iptv-port': '4'}};
  const both = {GigabitEthernet1: {'inet-port': '4', 'iptv-port': '4'}};

  expect(linkOf(LAN4, {}, {}, iptvOnly)?.role).toBeNull();
  expect(linkOf(LAN4, {}, {}, both)?.role).toBe('inet');
});

it.each([
  ['an external transceiver', 'external', 'sfp'],
  ['an internal transceiver', 'internal', 'ethernet'],
  ['an unknown transceiver', 'other', ''],
])('draws the active medium of a combo port with %s', (_name, transceiver, medium) => {
  expect(linkOf(LAN4, {sfp: {transceiver, combo: true}})?.activeMedium).toBe(medium);
});

it.each([
  ['ADSL2+', 'ADSL'],
  ['VDSL2', 'VDSL'],
  [undefined, 'VDSL'],
])('names the technology of an up DSL line with operating mode %s', (opmode, technology) => {
  const dsl = {Dsl0: {id: 'Dsl0', type: 'Dsl', link: 'up', opmode}};

  expect(linkOf('Dsl0', {}, dsl)).toEqual({...NO_PORT_FIELDS, status: 'up', dslTechnology: technology});
});

it('maps a down DSL line to down with nothing else', () => {
  expect(linkOf('Dsl0', {}, {Dsl0: {id: 'Dsl0', type: 'Dsl', link: 'down', opmode: 'VDSL2'}})).toEqual({
    ...NO_PORT_FIELDS,
    status: 'down',
  });
});

it('maps no entity to null', () => {
  expect(linkOf('GigabitEthernet9/9')).toBeNull();
});
