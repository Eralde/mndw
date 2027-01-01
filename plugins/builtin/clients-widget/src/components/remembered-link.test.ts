import type {MwsSnapshot} from '@mndw/sdk';
import {createTestI18n} from '@mndw/sdk/testing';
import {describe, expect, it} from 'vitest';
import type {RememberedConnection} from '../services/clients.js';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';
import {
  NO_NODE_NAMES,
  type NodeNames,
  nodeNamesOf,
  rememberedIcon,
  rememberedText,
  sameNodeNames,
} from './remembered-link.js';

const en = createTestI18n(enCatalog, 'en');
const ru = createTestI18n(ruCatalog, 'ru');
const DAY = 86_400;
const kitchen: NodeNames = {controller: 'Router', extenders: new Map([['cid-1', 'Kitchen']])};
const kitchenRu: NodeNames = {controller: 'Роутер', extenders: new Map([['cid-1', 'Кухня']])};

function wifi(ageSeconds: number, cid: string | null = 'cid-1'): RememberedConnection {
  return {kind: 'wifi', node: cid === null ? {kind: 'controller'} : {kind: 'extender', cid}, ageSeconds};
}

function cable(ageSeconds: number, cid: string | null = 'cid-1'): RememberedConnection {
  return {...wifi(ageSeconds, cid), kind: 'wired'};
}

describe('the sentence for a remembered connection', () => {
  it.each([
    ['Wi-Fi at a named node', wifi(3 * DAY), kitchen, en, 'Last time: Wi-Fi, node "Kitchen", 3 days ago'],
    ['cable at a named node', cable(3 * DAY), kitchen, en, 'Last time: cable, node "Kitchen", 3 days ago'],
    ['Wi-Fi at a node without a name', wifi(3 * DAY, 'cid-9'), kitchen, en, 'Last time: Wi-Fi, 3 days ago'],
    ['cable at a node without a name', cable(3 * DAY, 'cid-9'), kitchen, en, 'Last time: cable, 3 days ago'],
    ['Wi-Fi at the controller', wifi(3 * DAY, null), kitchen, en, 'Last time: Wi-Fi, node "Router", 3 days ago'],
    [
      'cable at the controller, which has no name',
      cable(3 * DAY, null),
      NO_NODE_NAMES,
      en,
      'Last time: cable, 3 days ago',
    ],
    ['Wi-Fi at a named node', wifi(3 * DAY), kitchenRu, ru, 'Последний раз: по Wi-Fi, узел «Кухня», 3 дня назад'],
    ['cable at a named node', cable(3 * DAY), kitchenRu, ru, 'Последний раз: по кабелю, узел «Кухня», 3 дня назад'],
    ['Wi-Fi at a node without a name', wifi(3 * DAY, 'cid-9'), kitchenRu, ru, 'Последний раз: по Wi-Fi, 3 дня назад'],
    ['cable at a node without a name', cable(3 * DAY, 'cid-9'), kitchenRu, ru, 'Последний раз: по кабелю, 3 дня назад'],
  ])('%s, in %s', (_name, remembered, names, translator, expected) => {
    expect(rememberedText(translator, remembered, names)).toBe(expected);
  });

  it.each([
    [0, '1 minute ago'],
    [59, '1 minute ago'],
    [60, '1 minute ago'],
    [5 * 60 + 30, '5 minutes ago'],
    [2 * 3600 + 1800, '2 hours ago'],
    [DAY, '1 day ago'],
    [3 * DAY + 7 * 3600, '3 days ago'],
  ])('counts %i seconds as %s, in the largest unit and at least a minute', (seconds, ago) => {
    expect(rememberedText(en, wifi(seconds, 'cid-9'), kitchen)).toBe(`Last time: Wi-Fi, ${ago}`);
  });

  it.each([
    [0, '1 минуту назад'],
    [60, '1 минуту назад'],
    [2 * 60, '2 минуты назад'],
    [5 * 60, '5 минут назад'],
    [21 * 60, '21 минуту назад'],
    [2 * 3600, '2 часа назад'],
    [21 * 3600, '21 час назад'],
    [DAY, '1 день назад'],
    [3 * DAY, '3 дня назад'],
    [21 * DAY, '21 день назад'],
  ])('declines %i seconds in Russian as %s', (seconds, ago) => {
    expect(rememberedText(ru, wifi(seconds, 'cid-9'), kitchenRu)).toBe(`Последний раз: по Wi-Fi, ${ago}`);
  });

  it('draws Wi-Fi with the Wi-Fi icon and a cable with the socket icon', () => {
    expect(rememberedIcon(wifi(1))).toBe('wifi');
    expect(rememberedIcon(cable(1))).toBe('ethernet-port');
  });
});

describe('the names of mesh nodes', () => {
  function mesh(overrides: Partial<MwsSnapshot> = {}): MwsSnapshot {
    return {
      controller: {cid: null, mac: '02:00:00:00:00:10', name: 'Router', model: 'Giga', firmwareVersion: null,
        ipv4: null},
      extenders: [
        {cid: 'a', mac: '02:00:00:00:00:11', name: 'Kitchen', model: 'Mesh'},
        {cid: 'b', mac: '02:00:00:00:00:12', name: null, model: 'Mesh node'},
        {cid: 'c', mac: '02:00:00:00:00:13', name: '  ', model: null},
      ] as unknown as MwsSnapshot['extenders'],
      issues: [],
      readAt: 1,
      ...overrides,
    };
  }

  it('takes the name a person gave, then the model, and never the address', () => {
    expect(nodeNamesOf(mesh())).toEqual({
      controller: 'Router',
      extenders: new Map([['a', 'Kitchen'], ['b', 'Mesh node']]),
    });
  });

  it('has no names before the MWS service has read, and for a controller it has not read facts of', () => {
    expect(nodeNamesOf(null)).toBe(NO_NODE_NAMES);
    expect(nodeNamesOf(mesh({controller: null})).controller).toBeNull();
  });

  it('tells a change of a name from a new read with the same names', () => {
    expect(sameNodeNames(nodeNamesOf(mesh()), nodeNamesOf(mesh()))).toBe(true);
    expect(sameNodeNames(nodeNamesOf(mesh()), nodeNamesOf(mesh({controller: null})))).toBe(false);
    expect(sameNodeNames(nodeNamesOf(mesh()), {...nodeNamesOf(mesh()), extenders: new Map([['a', 'Hall']])})).toBe(
      false,
    );
  });
});
