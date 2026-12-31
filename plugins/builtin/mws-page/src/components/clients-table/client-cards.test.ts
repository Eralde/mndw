import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {beforeEach, describe, expect, it} from 'vitest';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import {testClient, testNode} from '../../test-support/entry-card-test-support';
import {buildClientCard, orderClientRows} from './client-cards';
import {buildClientRows} from './clients-rows';

describe('client card', () => {
  let i18n: TestI18n;

  beforeEach(() => {
    i18n = createTestI18n(enCatalog);
  });

  const rowFor = (overrides: Parameters<typeof testClient>[2] = {}): ReturnType<typeof buildClientRows>[number] => {
    const [row] = buildClientRows([
      testNode('n', 'Kitchen', {clients: [testClient('02:7D:4A:91:C3:43', 'Phone', {ip: '10.0.0.2', ...overrides})]}),
    ]);

    if (row === undefined) {
      throw new Error('no row');
    }

    return row;
  };

  it.each(
    [
      ['wired', 'Cable'],
      ['wifi', 'Wi-Fi'],
    ] as const,
  )('says through which node and at what address a %s client is connected', (connection, side) => {
    const card = buildClientCard(rowFor({connection}), i18n, '', null);

    expect(card.side).toBe(side);
    expect(card.line).toEqual(['Via Kitchen', '10.0.0.2']);
  });

  it('says nothing for what the device does not report: the link and the address', () => {
    const card = buildClientCard(rowFor({connection: 'unknown', ip: null}), i18n, '', null);

    expect(card.side).toBeNull();
    expect(card.line).toEqual(['Via Kitchen']);
  });

  it('shows the MAC instead of the address when the search matched only the MAC', () => {
    const row = rowFor();

    expect(buildClientCard(row, i18n, '91:c3', null).line).toEqual(['Via Kitchen', '02:7D:4A:91:C3:43']);
    expect(buildClientCard(row, i18n, '10.0', null).line).toEqual(['Via Kitchen', '10.0.0.2']);
    expect(buildClientCard(row, i18n, 'phone', null).line).toEqual(['Via Kitchen', '10.0.0.2']);
  });

  it('writes the limit in words on a line of its own', () => {
    const card = buildClientCard(rowFor(), i18n, '', 'Limited to nodes: Kitchen, Garage');

    expect(card.notes).toEqual([{kind: 'plain', icon: 'lock', text: 'Limited to nodes: Kitchen, Garage'}]);
  });

  it('stays the same card when the client moves to another node', () => {
    const [first] = buildClientRows([testNode('a', 'A', {clients: [testClient('m', 'Phone')]})]);
    const [second] = buildClientRows([testNode('b', 'B', {clients: [testClient('m', 'Phone')]})]);

    expect(first && buildClientCard(first, i18n, '', null).id).toBe(
      second && buildClientCard(second, i18n, '', null).id,
    );
  });

  it('reads as one sentence for a screen reader, in the language of the page', () => {
    const row = rowFor({ip: '10.0.0.2'});

    expect(buildClientCard(row, i18n, '', 'Limited to chosen nodes').label).toBe(
      'Phone, Wi-Fi, Via Kitchen, 10.0.0.2, Limited to chosen nodes',
    );

    i18n.setLocale('ru', ruCatalog);

    expect(buildClientCard(row, i18n, '', null).label).toBe('Phone, Wi-Fi, Через Kitchen, 10.0.0.2');
  });
});

describe('order of client cards', () => {
  const rows = (): ReturnType<typeof buildClientRows> =>
    buildClientRows([
      testNode(
        'a',
        'Zed',
        {
          clients: [
            testClient('1', 'Beta', {ip: '10.0.0.10', connection: 'wifi'}),
            testClient('2', 'Alpha', {ip: null, connection: 'wired'}),
          ],
        },
      ),
      testNode(
        'b',
        'Alp',
        {
          clients: [
            testClient('3', 'Gamma', {ip: '10.0.0.9', connection: 'wired'}),
            testClient('4', 'Delta', {ip: '10.0.0.2', connection: 'unknown'}),
          ],
        },
      ),
    ]);

  it.each(
    [
      ['name', ['2', '1', '4', '3']],
      ['node', ['4', '3', '2', '1']],
      ['link', ['2', '3', '1', '4']],
      ['ip', ['4', '3', '1', '2']],
    ] as const,
  )('puts the clients in the order "%s", and by name within a tie', (order, macs) => {
    expect(orderClientRows(rows(), order).map((row) => row.client.mac)).toEqual(macs);
  });

  it('puts "ё" next to "е", as the wide table does', () => {
    const named = buildClientRows([
      testNode('a', 'A', {clients: [testClient('1', 'Яна'), testClient('2', 'Ёлка'), testClient('3', 'Жук')]}),
    ]);

    expect(orderClientRows(named, 'name').map((row) => row.client.name)).toEqual(['Ёлка', 'Жук', 'Яна']);
  });
});
