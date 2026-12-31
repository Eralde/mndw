import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {beforeEach, describe, expect, it} from 'vitest';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import type {NodeAlert} from '../../domain/mws/node-alerts';
import type {ParentHint} from '../../domain/mws/parent-hints';
import {CABLE_100, WIFI_840, attach, testClient, testNode} from '../../test-support/entry-card-test-support';
import {buildNodeCard, orderNodeRows} from './node-cards';
import {type NodeRow, buildNodeRows} from './node-rows';

const alert = (kind: NodeAlert['kind']): NodeAlert => ({kind, message: null});
const flapping: ParentHint = {kind: 'flapping', count: 4};

function rowOf(node: ReturnType<typeof testNode>, alerts: NodeAlert[] = [], hints: ParentHint[] = []): NodeRow {
  return {id: node.id, node, alerts, hints};
}

describe('node card', () => {
  let i18n: TestI18n;

  beforeEach(() => {
    i18n = createTestI18n(enCatalog);
  });

  const card = (row: NodeRow): ReturnType<typeof buildNodeCard> => buildNodeCard(row, i18n);

  it('says what the controller is and where to reach it', () => {
    const result = card(
      rowOf(testNode('c', 'Home', {isController: true, ip: '192.168.1.1', clients: [testClient('m', 'X')]})),
    );

    expect(result.line).toEqual(['Controller', '192.168.1.1']);
    expect(result.count).toBe('1 client');
  });

  it.each([
    ['a cable', CABLE_100, 'Via Home', 'Cable 100 Mb/s'],
    ['Wi-Fi', WIFI_840, 'Via Home', 'Wi-Fi 840 Mb/s'],
  ])('says through which node and over what link a node on %s is connected', (_name, backhaul, via, link) => {
    const child = testNode('k', 'Kitchen', {backhaul});

    attach(testNode('c', 'Home', {isController: true}), child);

    expect(card(rowOf(child)).line).toEqual([via, link]);
  });

  it('names the kind of link even when the speed is unknown, and says nothing about an unknown link', () => {
    const parent = testNode('c', 'Home', {isController: true});
    const slow = testNode('a', 'A', {backhaul: {...CABLE_100, speed: null}});
    const lost = testNode('b', 'B');

    attach(parent, slow, lost);

    expect(card(rowOf(slow)).line).toEqual(['Via Home', 'Cable']);
    expect(card(rowOf(lost)).line).toEqual(['Via Home']);
  });

  it('says that a node is off, and has no count when it has no clients', () => {
    const result = card(rowOf(testNode('g', 'Garage', {isOnline: false})));

    expect(result.line).toEqual(['Offline']);
    expect(result.count).toBeNull();
    expect(result.online).toBe(false);
  });

  it('keeps the count of an offline node that still lists clients', () => {
    const result = card(rowOf(testNode('g', 'Garage', {isOnline: false, clients: [testClient('m', 'X')]})));

    expect(result.count).toBe('1 client');
  });

  it('puts alerts, update and modem in words, each with its own icon', () => {
    const row = rowOf(
      testNode('k', 'Kitchen', {fwUpdateAvailable: true, hasModem: true}),
      [alert('no-wpa3'), alert('device-error')],
    );

    expect(card(row).notes).toEqual([
      {kind: 'warning', icon: 'circle-alert', text: 'No WPA3 support +1'},
      {kind: 'info', icon: 'circle-arrow-up', text: 'Update available'},
      {kind: 'plain', icon: 'globe', text: 'Internet via modem'},
    ]);
  });

  it('says that a node is being removed', () => {
    expect(card(rowOf(testNode('k', 'Kitchen'), [alert('deleting')])).notes[0]?.text).toBe('Being removed');
  });

  it('shows a hint when there is no alert, and lets an alert keep the place and count the hint', () => {
    const node = testNode('k', 'Kitchen');

    expect(card(rowOf(node, [], [flapping])).notes).toEqual([
      {kind: 'info', icon: 'info', text: 'Changes its connection often'},
    ]);
    expect(card(rowOf(node, [alert('no-wpa3')], [flapping])).notes[0]?.text).toBe('No WPA3 support +1');
  });

  it('reads as one sentence for a screen reader: name, state, count, link and every note', () => {
    const child = testNode(
      'k',
      'Kitchen',
      {backhaul: CABLE_100, fwUpdateAvailable: true, clients: [testClient('m', 'X')]},
    );

    attach(testNode('c', 'Home', {isController: true}), child);

    expect(card(rowOf(child)).label).toBe('Kitchen, Online, 1 client, Via Home, Cable 100 Mb/s, Update available');
    expect(card(rowOf(testNode('g', 'Garage', {isOnline: false}))).label).toBe('Garage, Offline');
  });

  it('speaks Russian with the right plural', () => {
    i18n.setLocale('ru', ruCatalog);

    const clients = Array.from({length: 5}, (_, index) => testClient(`m${index}`, 'X'));
    const child = testNode('k', 'Кухня', {backhaul: CABLE_100, clients});

    attach(testNode('c', 'Дом', {isController: true}), child);

    expect(card(rowOf(child)).label).toBe('Кухня, В сети, 5 клиентов, Через Дом, Кабель 100 Мбит/с');
  });
});

describe('order of node cards', () => {
  const rows = (): NodeRow[] => {
    const controller = testNode('c', 'Home', {isController: true, clients: [testClient('1', 'a')]});
    const kitchen = testNode('k', 'kitchen', {clients: [testClient('2', 'b'), testClient('3', 'c')]});
    const attic = testNode('a', 'Attic', {isOnline: false});
    const garage = testNode('g', 'Garage');

    attach(controller, kitchen, attic, garage);

    return buildNodeRows([controller], new Map([['k', [alert('no-wpa3')]]]));
  };

  it.each(
    [
      ['tree', ['c', 'k', 'a', 'g']],
      ['name', ['a', 'g', 'c', 'k']],
      ['clients', ['k', 'c', 'a', 'g']],
      ['problems', ['a', 'k', 'c', 'g']],
    ] as const,
  )('puts the nodes in the order "%s"', (order, ids) => {
    expect(orderNodeRows(rows(), order).map((row) => row.id)).toEqual(ids);
  });

  it('puts "ё" next to "е", as the wide table does', () => {
    const named = buildNodeRows([testNode('1', 'Яма'), testNode('2', 'Ёлка'), testNode('3', 'Жёлоб')]);

    expect(orderNodeRows(named, 'name').map((row) => row.node.name)).toEqual(['Ёлка', 'Жёлоб', 'Яма']);
  });
});
