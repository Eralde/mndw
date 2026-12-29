import {describe, expect, it} from 'vitest';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import type {RepositoryCatalog} from '../../../services/repository-schema.js';
import {type PluginCoverageInput, pluginsWithoutLevel, updateLevelChange} from './plugin-coverage.js';

type Installed = Pick<PluginListEntry, 'name' | 'source'>;

const installed = (name: string, source: Installed['source'] = 'registry'): Installed => ({name, source});

const catalog = (
  plugins: Record<string, string[]>,
  result: RepositoryCatalog['result'] = 'ok',
): Pick<RepositoryCatalog, 'result' | 'plugins'> => ({
  result,
  plugins: Object.entries(plugins).map(([name, levels]) => ({name, levels}) as RepositoryCatalog['plugins'][number]),
});

const base: PluginCoverageInput = {
  currentVersion: '0.8.2',
  targetVersion: '0.9.0',
  updateAvailable: true,
  installed: [installed('one')],
  catalog: catalog({one: ['0.8']}),
};

interface Case {
  name: string;
  input: Partial<PluginCoverageInput>;
  expected: ReturnType<typeof pluginsWithoutLevel>;
}

const CASES: Case[] = [
  {
    name: 'counts a listed plugin whose levels lack the level of the new mndw',
    input: {},
    expected: {count: 1, level: '0.9'},
  },
  {
    name: 'does not count a listed plugin that has the level',
    input: {catalog: catalog({one: ['0.8', '0.9']})},
    expected: null,
  },
  {
    name: 'mixed list: only listed, non-built-in plugins without the level',
    input: {
      installed: [
        installed('a'),
        installed('b'),
        installed('c', 'upload'),
        installed('d'),
        installed('f', 'builtin'),
      ],
      catalog: catalog({a: ['0.8'], b: ['0.9'], c: ['0.8', '1'], f: []}),
    },
    expected: {count: 2, level: '0.9'},
  },
  {
    name: 'says nothing when the check named no version',
    input: {targetVersion: undefined},
    expected: null,
  },
  {
    name: 'says nothing for a minor release inside a major level',
    input: {currentVersion: '1.2.0', targetVersion: '1.3.0', catalog: catalog({one: ['0.8']})},
    expected: null,
  },
  {
    name: 'says nothing without a stored catalog',
    input: {catalog: null},
    expected: null,
  },
  {
    name: 'says nothing for a catalog in a newer format',
    input: {catalog: catalog({one: ['0.8']}, 'unsupported-format')},
    expected: null,
  },
  {
    name: 'says nothing before the plugin list is loaded',
    input: {installed: null},
    expected: null,
  },
  {
    name: 'keeps the stored copy after a failed check',
    input: {catalog: catalog({one: ['0.8']}, 'unreachable')},
    expected: {count: 1, level: '0.9'},
  },
];

describe('pluginsWithoutLevel', () => {
  it.each(CASES)('$name', ({input, expected}) => {
    expect(pluginsWithoutLevel({...base, ...input})).toEqual(expected);
  });
});

describe('updateLevelChange', () => {
  it.each(
    [
      {current: '0.8.2', target: '0.9.0', available: true, expected: '0.9'},
      {current: '0.8.2', target: '0.8.9', available: true, expected: null},
      {current: '0.9.0', target: '1.0.0-1', available: true, expected: '1'},
      {current: '0.8.2', target: '0.9.0', available: false, expected: null},
      {current: 'dev', target: '0.9.0', available: true, expected: null},
    ],
  )('$current to $target (available $available) is $expected', ({current, target, available, expected}) => {
    expect(updateLevelChange(current, target, available)).toBe(expected);
  });
});
