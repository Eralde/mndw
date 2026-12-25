import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {Command} from 'commander';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {buildVersionEntryFromFiles} from './entry.js';
import {addEntryCommand} from './entry-command.js';
import {zipFiles} from './test-helpers.js';

const temporaryDirectories: string[] = [];

function writeArchive(): string {
  const directory = mkdtempSync(join(tmpdir(), 'mndw-repo-entry-command-'));

  temporaryDirectories.push(directory);

  const path = join(directory, 'sample-widget.zip');
  const manifest = {
    manifestVersion: 1,
    name: 'sample-widget',
    version: '1.2.3',
    type: 'widget',
    label: 'Sample',
    entry: 'index.js',
    i18n: {defaultLocale: 'en', locales: {en: 'i18n/en.json', ru: 'i18n/ru.json'}},
    size: {w: 4, h: 4},
  };
  const files: Record<string, string | Uint8Array> = {
    'manifest.json': JSON.stringify(manifest),
    'mndw.lock.json': JSON.stringify({
      lockVersion: 1,
      plugin: {name: 'sample-widget', version: '1.2.3'},
      framework: 'svelte',
      sdkVersion: '0.7.0',
      sharedDependencies: {},
    }),
    'mndw-artifact.json': JSON.stringify({
      schemaVersion: 1,
      plugin: 'sample-widget',
      entry: 'index.js',
      staticBackends: [],
    }),
    'i18n/en.json': JSON.stringify({manifest: {label: 'Sample', description: 'Sample description.'}}),
    'i18n/ru.json': JSON.stringify({manifest: {label: 'Пример', description: 'Описание примера.'}}),
    'index.js': 'export {};',
  };

  writeFileSync(path, zipFiles(files));

  return path;
}

afterEach(() => {
  vi.restoreAllMocks();

  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

describe('addEntryCommand', () => {
  it('registers entry on the repository command and writes its JSON entry', async () => {
    const path = writeArchive();
    const program = new Command('mndw');
    const repo = program.command('repo');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    expect(addEntryCommand(repo)).toBe(repo);
    expect(repo.commands.map((command) => command.name())).toEqual(['entry']);

    await program.parseAsync(['node', 'mndw', 'repo', 'entry', path], {from: 'node'});

    const output = stdout.mock.calls.map(([chunk]) => String(chunk)).join('');

    expect(JSON.parse(output)).toEqual(buildVersionEntryFromFiles([path]));
  });
});
