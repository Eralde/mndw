import {describe, expect, it} from 'vitest';
import {type PluginFilterRow, compareRows, countByState, matchesQuery, matchesState} from './plugin-filter.js';

function row(over: Partial<PluginFilterRow> = {}): PluginFilterRow {
  return {id: 'net-tools', label: 'Network Tools', description: 'Ping and trace', enabled: true, attention: false,
    ...over};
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

  it.each(
    [
      ['all', row(), true],
      ['all', row({enabled: false}), true],
      ['enabled', row(), true],
      ['enabled', row({enabled: false}), false],
      ['disabled', row({enabled: false}), true],
      ['disabled', row(), false],
      ['attention', row({attention: true}), true],
      ['attention', row(), false],
    ] as const,
  )('state %s on %j', (state, subject, expected) => {
    expect(matchesState(subject, state)).toBe(expected);
  });

  it('counts every state for the rows the search keeps', () => {
    const rows = [
      row({id: 'a', label: 'Alpha'}),
      row({id: 'b', label: 'Bravo', enabled: false}),
      row({id: 'c', label: 'Charlie', attention: true}),
      row({id: 'd', label: 'Delta', enabled: false, attention: true}),
    ];

    expect(countByState(rows, '')).toEqual({all: 4, enabled: 2, disabled: 2, attention: 2});
    expect(countByState(rows, 'a')).toEqual({all: 4, enabled: 2, disabled: 2, attention: 2});
    expect(countByState(rows, 'bravo')).toEqual({all: 1, enabled: 0, disabled: 1, attention: 0});
    expect(countByState(rows, 'nothing')).toEqual({all: 0, enabled: 0, disabled: 0, attention: 0});
  });

  it('sorts rows that need attention first, then by label, then by id', () => {
    const rows = [
      row({id: 'z', label: 'Zulu'}),
      row({id: 'b', label: 'Bravo'}),
      row({id: 'y', label: 'Yankee', attention: true}),
      row({id: 'a2', label: 'Alpha'}),
      row({id: 'a1', label: 'Alpha'}),
    ];

    expect(rows.sort((left, right) => compareRows(left, right, 'en')).map((entry) => entry.id))
      .toEqual(['y', 'a1', 'a2', 'b', 'z']);
  });

  it('sorts by priority when given, so an attention-only row keeps its label position', () => {
    const rows = [
      row({id: 'z', label: 'Zulu', attention: true, priority: true}),
      row({id: 'b', label: 'Bravo', attention: true, priority: false}),
      row({id: 'a', label: 'Alpha'}),
    ];

    expect(rows.sort((left, right) => compareRows(left, right, 'en')).map((entry) => entry.id))
      .toEqual(['z', 'a', 'b']);
  });

  it('orders labels with the given locale', () => {
    const rows = [row({id: 'e', label: 'Ёлка'}), row({id: 'a', label: 'Арбуз'}), row({id: 'ya', label: 'Яблоко'})];

    expect(rows.sort((left, right) => compareRows(left, right, 'ru')).map((entry) => entry.id))
      .toEqual(['a', 'e', 'ya']);
  });
});
