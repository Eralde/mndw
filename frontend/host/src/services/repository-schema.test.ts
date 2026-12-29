import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe, expect, it} from 'vitest';
import {decodeRepositoryCatalog, decodeRepositoryStatus, repositoryWireEnumSchemas} from './repository-schema.js';

const readFixture = (name: string): unknown => {
  return JSON.parse(readFileSync(resolve(process.cwd(), 'src/runtime/fixtures/mgmt', name), 'utf8')) as unknown;
};

describe('repository wire contract', () => {
  it.each(['repository-status.json', 'repository-status-never.json', 'repository-status-stale.json'])(
    'decodes %s losslessly',
    (name) => {
      const fixture = readFixture(name);

      // Zod strips unknown keys, so equality proves every daemon field is modelled.
      expect(decodeRepositoryStatus(fixture)).toEqual(fixture);
    },
  );

  it.each(['repository-catalog.json', 'repository-catalog-empty.json'])('decodes %s losslessly', (name) => {
    const fixture = readFixture(name);

    expect(decodeRepositoryCatalog(fixture)).toEqual(fixture);
  });

  it('pins wire enums to the shared contract', () => {
    const enums = readFixture('repository-enums.json') as Record<keyof typeof repositoryWireEnumSchemas, string[]>;

    expect(repositoryWireEnumSchemas.results.options).toEqual(enums.results);
    expect(repositoryWireEnumSchemas.compatibility.options).toEqual(enums.compatibility);
    expect(repositoryWireEnumSchemas.archiveTargets.options).toEqual(enums.archiveTargets);
    expect(repositoryWireEnumSchemas.installStates.options).toEqual(enums.installStates);
  });

  describe('refuses a body that breaks the contract', () => {
    type Row = Record<string, unknown>;
    interface Body {
      plugins: Row[];
      checkedAt: unknown;
      expiresAt: unknown;
    }
    const body = (): Body => structuredClone(readFixture('repository-catalog.json')) as Body;
    const row = (candidate: Body, name: string): Row => candidate.plugins.find((plugin) => plugin.name === name) as Row;

    it.each<[string, (candidate: Body) => void]>([
      ['a checkedAt that is not a time', (c) => void (c.checkedAt = 'yesterday')],
      ['a checkedAt with an offset', (c) => void (c.checkedAt = '2026-12-20T10:00:00+03:00')],
      ['an expiresAt that is not a real date', (c) => void (c.expiresAt = '2026-13-45T10:00:00Z')],
      ['texts without ru', (c) => void delete (row(c, 'sample-widget').texts as Row).ru],
      ['texts without en', (c) => void delete (row(c, 'sample-widget').texts as Row).en],
      ['an author id with a capital', (c) => void ((row(c, 'sample-widget').author as Row).id = 'A-Team')],
      ['a sha256 that is not hex', (c) => void ((row(c, 'sample-widget').archive as Row).sha256 = 'z'.repeat(64))],
      ['an upper-case sha256', (c) => void ((row(c, 'sample-widget').archive as Row).sha256 = 'A'.repeat(64))],
      ['an archive of 0 bytes', (c) => void ((row(c, 'sample-widget').archive as Row).size = 0)],
      ['an archive above 10 MiB', (c) => void ((row(c, 'sample-widget').archive as Row).size = 10 * 1024 * 1024 + 1)],
      ['no archive though the device has one', (c) => void (row(c, 'sample-widget').archive = null)],
      ['an archive though there is none for the device', (c) => {
        row(c, 'sample-mips-only').archive = row(c, 'sample-widget').archive;
      }],
      ['an installed version on a plugin that is not installed', (c) => {
        row(c, 'sample-widget').installedVersion = '1.0.0';
      }],
      ['no installed version on an installed plugin', (c) => void (row(c, 'sample-page').installedVersion = null)],
      ['an update offered for a plugin installed from a file', (c) => {
        row(c, 'sample-file').updateAvailable = true;
      }],
    ])('refuses %s', (_defect, change) => {
      const candidate = body();

      change(candidate);

      expect(() => decodeRepositoryCatalog(candidate)).toThrow();
    });

    it('refuses a status with a key id that is not 16 lower-case hex characters', () => {
      const status = readFixture('repository-status.json') as Record<string, unknown>;

      expect(() => decodeRepositoryStatus({...status, keyId: '7AF2C35DAFBD16BA'})).toThrow();
      expect(() => decodeRepositoryStatus({...status, keyId: '7af2'})).toThrow();
    });
  });
});

describe('repository catalog levels', () => {
  interface Body {
    plugins: Array<Record<string, unknown>>;
  }

  const body = (): Body => structuredClone(readFixture('repository-catalog.json')) as Body;

  it.each<[string, unknown]>([
    ['no levels', undefined],
    ['a level that is not a mndw level', ['next']],
    ['a level with a patch part', ['0.7.1']],
    ['levels that are not a list', '0.7'],
  ])('refuses %s', (_defect, levels) => {
    const candidate = body();

    candidate.plugins[0].levels = levels;

    expect(() => decodeRepositoryCatalog(candidate)).toThrow();
  });

  it('accepts a plugin with no installable level', () => {
    const candidate = body();

    candidate.plugins[0].levels = [];

    expect(decodeRepositoryCatalog(candidate).plugins[0]?.levels).toEqual([]);
  });
});
