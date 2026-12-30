import {describe, expect, it} from 'vitest';
import {type PluginFilterRow, compareRows, matchesQuery} from './plugin-filter.js';

function row(over: Partial<PluginFilterRow> = {}): PluginFilterRow {
  return {id: 'net-tools', label: 'Network Tools', description: 'Ping and trace', ...over};
}

describe('plugin-filter', () => {
  it.each([
    ['', true],
    ['   ', true],
    ['network', true],
    ['NETWORK', true],
    ['trace', true],
    ['net-tools', true],
    ['zzz', false],
  ])('matches the query %j against label, description and id: %s', (query, expected) => {
    expect(matchesQuery(row(), query)).toBe(expected);
  });

  it('matches a row without a description by label and id only', () => {
    expect(matchesQuery(row({description: undefined}), 'trace')).toBe(false);
    expect(matchesQuery(row({description: undefined}), 'tools')).toBe(true);
  });

  it('sorts by label, then by id', () => {
    const rows = [
      row({id: 'z', label: 'Zulu'}),
      row({id: 'b', label: 'Bravo'}),
      row({id: 'y', label: 'Yankee'}),
      row({id: 'a2', label: 'Alpha'}),
      row({id: 'a1', label: 'Alpha'}),
    ];

    expect(rows.sort((left, right) => compareRows(left, right, 'en')).map((entry) => entry.id))
      .toEqual(['a1', 'a2', 'b', 'y', 'z']);
  });

  it('orders labels with the given locale', () => {
    const rows = [row({id: 'e', label: 'Ёлка'}), row({id: 'a', label: 'Арбуз'}), row({id: 'ya', label: 'Яблоко'})];

    expect(rows.sort((left, right) => compareRows(left, right, 'ru')).map((entry) => entry.id))
      .toEqual(['a', 'e', 'ya']);
  });
});
