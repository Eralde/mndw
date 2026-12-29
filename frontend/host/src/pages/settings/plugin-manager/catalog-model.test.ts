import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';

import {decodeRepositoryCatalog} from '../../../services/repository-schema.js';
import {catalogRowModel, catalogRows} from './catalog-model.js';

const KEY = 'settings.plugin-manager.catalog';
const catalog = decodeRepositoryCatalog(
  JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt/repository-catalog.json'), 'utf8')),
);

function model(name: string, locale = 'en'): ReturnType<typeof catalogRowModel> {
  const plugin = catalog.plugins.find((candidate) => candidate.name === name);

  if (plugin === undefined) {
    throw new Error(`no ${name} in the catalog fixture`);
  }

  return catalogRowModel(plugin, locale);
}

describe('catalog row model', () => {
  it.each([
    ['sample-widget', 'install', {key: `${KEY}.install`}, undefined],
    ['sample-page', 'install', {key: 'settings.plugin-manager.update-to', values: {version: '0.2.0'}}, undefined],
    ['sample-file', 'install', {key: `${KEY}.replace-from-file`}, {key: `${KEY}.note-from-file`}],
    ['sample-old', 'install', {key: `${KEY}.install`}, {key: `${KEY}.warning-older-build`, values: {level: '0.6'}}],
    ['sample-current', 'installed', {key: `${KEY}.installed`}, undefined],
    ['sample-new', 'disabled', {key: `${KEY}.install`}, {key: `${KEY}.reason-needs-newer`, values: {level: '0.9'}}],
    ['sample-mips-only', 'disabled', {key: `${KEY}.install`}, {key: `${KEY}.reason-no-archive`}],
    ['sample-builtin', 'disabled', {key: `${KEY}.install`}, {key: `${KEY}.reason-builtin`}],
    [
      'sample-other',
      'install',
      {key: `${KEY}.replace-from-other-repository`},
      {key: `${KEY}.note-other-repository`},
    ],
  ])('decides the action of %s: %s', (name, action, actionLabel, note) => {
    expect(model(name)).toMatchObject({action, actionLabel, note});
  });

  it.each(['sample-current', 'sample-page', 'sample-file', 'sample-widget'])(
    'says that %s waits for the approval and offers no install while it does',
    (name) => {
      const plugin = catalog.plugins.find((candidate) => candidate.name === name);

      if (plugin === undefined) {
        throw new Error(`no ${name} in the catalog fixture`);
      }

      expect(catalogRowModel(plugin, 'en', new Set([name]))).toMatchObject({
        action: 'installed',
        actionLabel: {key: 'settings.plugin-manager.runtime-state-not-approved'},
        note: undefined,
      });
      expect(catalogRowModel(plugin, 'en', new Set(['another-plugin'])).actionLabel).toEqual(model(name).actionLabel);
    },
  );

  it('leaves a builtin row as it is even if the name is in the waiting set', () => {
    const plugin = catalog.plugins.find((candidate) => candidate.name === 'sample-builtin');

    if (plugin === undefined) {
      throw new Error('no sample-builtin in the catalog fixture');
    }

    expect(catalogRowModel(plugin, 'en', new Set(['sample-builtin'])).note)
      .toEqual({key: `${KEY}.reason-builtin`});
  });

  it('passes the waiting set to every row of the list', () => {
    const rows = catalogRows(catalog.plugins, 'en', '', new Set(['sample-current']));

    expect(rows.find((row) => row.plugin.name === 'sample-current')?.actionLabel)
      .toEqual({key: 'settings.plugin-manager.runtime-state-not-approved'});
    expect(rows.find((row) => row.plugin.name === 'sample-widget')?.actionLabel).toEqual({key: `${KEY}.install`});
  });

  it('marks the plugins that bring a backend program, and no archive is not one', () => {
    expect(model('sample-backend').hasBackend).toBe(true);
    expect(model('sample-widget').hasBackend).toBe(false);
    expect(model('sample-mips-only').hasBackend).toBe(false);
  });

  it('uses the texts of the interface language and falls back to English', () => {
    expect(model('sample-widget', 'ru')).toMatchObject({label: 'Пример виджета',
      description: 'Виджет без серверной части.'});
    expect(model('sample-widget', 'de').label).toBe('Sample widget');
  });

  it('keeps a source link only when it is https', () => {
    const [plugin] = catalog.plugins;

    expect(catalogRowModel(plugin, 'en').sourceHref).toBe('https://github.com/Eralde/mndw-examples');
    expect(catalogRowModel({...plugin, source: 'javascript:alert(1)'}, 'en').sourceHref).toBeUndefined();
    expect(catalogRowModel({...plugin, source: 'http://example.org/'}, 'en').sourceHref).toBeUndefined();
    expect(catalogRowModel({...plugin, source: 'not a link'}, 'en').sourceHref).toBeUndefined();
  });

  it('searches the label, description, name and author of the language in use', () => {
    const names = (query: string, locale = 'en'): string[] =>
      catalogRows(catalog.plugins, locale, query).map((row) => row.plugin.name);

    expect(names('')).toHaveLength(catalog.plugins.length);
    expect(names('speed')).toEqual([]);
    expect(names('SAMPLE BACKEND')).toEqual(['sample-backend']);
    expect(names('A plugin with a backend')).toEqual(['sample-backend']);
    expect(names('mips-only')).toEqual(['sample-mips-only']);
    expect(names('mndw team')).toHaveLength(catalog.plugins.length);
    expect(names('с серверной частью', 'ru')).toEqual(['sample-backend']);
  });
});
