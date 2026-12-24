import {readFile, readdir} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {describe, expect, it} from 'vitest';
import {TOKENS_REQUIRED} from './tokens-required.js';

const TOKEN_REFERENCE = /var\(\s*(--mndw-[a-z0-9-]+)([^)]*)\)/g;
// Optional per-component overrides that a caller may set and that have no design token behind them. The fallback is
// the component's own default and stays in that component's file. A value is what TOKEN_REFERENCE captures: up to the
// first closing parenthesis, so a nested var() is cut before its own.
const COMPONENT_LOCAL_FALLBACKS = new Map([
  ['--mndw-spinner-period', {fileSuffix: '/spinner/spinner.ts', value: ', 900ms'}],
  ['--mndw-table-last-row-border', {fileSuffix: '/table/table.ts', value: ', 1px solid var(--mndw-border'}],
]);

// Declared by the shared scrollbar core on the element it draws on, not by tokens.css; a caller reserves the bar's width
// with it and falls back to zero where no bar is drawn.
const CORE_VARIABLE_FALLBACKS = new Map([
  ['--mndw-scrollbar-gutter', ', 0px'],
]);

interface SourceFile {
  path: string;
  url: URL;
}

async function sourceFiles(directory: string): Promise<SourceFile[]> {
  const entries = await readdir(directory, {withFileTypes: true});
  const files: SourceFile[] = [];

  for (const entry of entries) {
    const path = join(directory, entry.name);
    const url = pathToFileURL(path);

    if (entry.isDirectory()) {
      files.push(...await sourceFiles(path));
    } else if ((entry.name.endsWith('.ts') || entry.name.endsWith('.css')) && !entry.name.endsWith('.test.ts')) {
      files.push({path: url.pathname, url});
    }
  }

  return files;
}

describe('TOKENS_REQUIRED', () => {
  it('requires the minimum target size token', () => {
    expect(TOKENS_REQUIRED).toContain('--mndw-target-min');
  });

  it('declares design tokens and scopes local timing fallbacks to kit.css', async () => {
    const files = await sourceFiles(resolve(process.cwd(), 'src'));
    const references = new Map<string, string[]>();

    for (const file of files) {
      const source = await readFile(file.url, 'utf8');

      for (const match of source.matchAll(TOKEN_REFERENCE)) {
        const token = match[1];
        const details = match[2];
        const locations = references.get(token) ?? [];

        locations.push(file.path);
        references.set(token, locations);

        const componentLocalFallback = COMPONENT_LOCAL_FALLBACKS.get(token);
        const coreFallback = CORE_VARIABLE_FALLBACKS.get(token);

        if (coreFallback !== undefined) {
          expect(details, `${token} fallback`).toBe(coreFallback);
        } else if (componentLocalFallback === undefined) {
          expect(details, `${token} in ${file.path}`).not.toContain(',');
        } else {
          expect(file.path.endsWith(componentLocalFallback.fileSuffix), `${token} is local to its component`).toBe(
            true,
          );
          expect(details, `${token} fallback`).toBe(componentLocalFallback.value);
        }
      }
    }

    const required = new Set<string>(TOKENS_REQUIRED);
    const undeclared = [...references.keys()].filter((token) =>
      !required.has(token) && !COMPONENT_LOCAL_FALLBACKS.has(token) && !CORE_VARIABLE_FALLBACKS.has(token)
    );

    expect(undeclared).toEqual([]);
    expect(TOKENS_REQUIRED.length).toBeGreaterThan(0);
  });
});
