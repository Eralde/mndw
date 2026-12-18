import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {runLocaleCatalogGeneration} from './locale-catalog';

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, {recursive: true, force: true});
  }
});

function createLocaleFixture(): {sourceDir: string; outputFile: string} {
  const root = mkdtempSync(join(tmpdir(), 'mndw-ui-locale-'));
  const sourceDir = join(root, 'i18n');

  temporaryRoots.push(root);
  mkdirSync(sourceDir);

  return {sourceDir, outputFile: join(sourceDir, 'catalogs.ts')};
}

describe('UI locale catalog generator', () => {
  it('generates a TypeScript module from the JSON sources', () => {
    const fixture = createLocaleFixture();

    writeFileSync(join(fixture.sourceDir, 'en.json'), JSON.stringify({select: {placeholder: 'Select…'}}));
    writeFileSync(join(fixture.sourceDir, 'ru.json'), JSON.stringify({select: {placeholder: 'Выберите…'}}));

    expect(runLocaleCatalogGeneration({...fixture, check: false})).toEqual({status: 'ok', written: true});
    expect(readFileSync(fixture.outputFile, 'utf8')).toContain('export const enCatalog = {\n  "select": {');
    expect(readFileSync(fixture.outputFile, 'utf8')).toContain('Выберите…');
  });

  it('reports stale output without changing it in check mode', () => {
    const fixture = createLocaleFixture();

    writeFileSync(join(fixture.sourceDir, 'en.json'), JSON.stringify({select: {placeholder: 'Select…'}}));
    writeFileSync(join(fixture.sourceDir, 'ru.json'), JSON.stringify({select: {placeholder: 'Выберите…'}}));
    writeFileSync(fixture.outputFile, 'stale');

    expect(runLocaleCatalogGeneration({...fixture, check: true})).toEqual({status: 'stale', written: false});
    expect(readFileSync(fixture.outputFile, 'utf8')).toBe('stale');
  });
});
