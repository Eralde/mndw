import {createTestI18n} from '@mndw/sdk/testing';
import {describe, expect, it} from 'vitest';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';
import {testNode} from '../test-support/entry-card-test-support';
import {rememberedNodeNames, rememberedText} from './remembered-link';

const KITCHEN_CID = '11111111-aaaa-4bbb-8ccc-000000000001';

describe('remembered link', () => {
  const link = (kind: 'wired' | 'wifi', ageSeconds: number) =>
    ({kind, node: {kind: 'controller'}, ageSeconds}) as const;

  it.each(
    [
      [link('wifi', 30), 'Kitchen', 'Last time: Wi-Fi, node “Kitchen”, 1 minute ago'],
      [link('wifi', 7300), 'Kitchen', 'Last time: Wi-Fi, node “Kitchen”, 2 hours ago'],
      [link('wired', 3 * 86_400 + 5), null, 'Last time: cable, 3 days ago'],
    ] as const,
  )('reads in the words of the Clients card: the largest whole unit, at least a minute, no node when unknown', (
    remembered,
    name,
    expected,
  ) => {
    expect(rememberedText(createTestI18n(enCatalog), remembered, name)).toBe(expected);
  });

  it('declines the age in Russian', () => {
    expect(rememberedText(createTestI18n(ruCatalog, 'ru'), link('wifi', 21 * 60), 'Кухня')).toBe(
      'Последний раз: по Wi-Fi, узел «Кухня», 21 минуту назад',
    );
  });

  it('names the node by kind and cid, and not a node the map has dropped', () => {
    const controller = testNode('c', 'Home', {isController: true});
    const kitchen = testNode('k', 'Kitchen', {cid: KITCHEN_CID});
    const gone = testNode('g', 'Gone', {cid: 'cid-gone', deleted: true});
    const name = rememberedNodeNames([{...controller,
      children: [{type: 'wired', node: kitchen}, {type: 'wired', node: gone}]}]);

    expect(name({kind: 'controller'})).toBe('Home');
    expect(name({kind: 'extender', cid: KITCHEN_CID})).toBe('Kitchen');
    expect(name({kind: 'extender', cid: 'cid-gone'})).toBeNull();
  });
});
