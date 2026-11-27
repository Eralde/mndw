import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {packPlugin} from './pack.js';

// Zod is host-only. A plugin that imports any value from the @mndw/sdk root must not bundle it.
const BUDGET_BYTES = 16 * 1024;

// Zod v4 `$constructor` names are string literals, so they survive minification.
const ZOD_MARKER = '$ZodType';

describe('@mndw/sdk root imports in a packed plugin', () => {
  let dir: string;

  const packProbe = async (source: string): Promise<void> => {
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({
        manifestVersion: 1,
        name: 'sdk-budget-widget',
        version: '0.1.0',
        type: 'widget',
        label: 'SDK budget',
        entry: 'index.js',
        size: {w: 3, h: 2},
      }),
    );
    mkdirSync(join(dir, 'src'), {recursive: true});
    writeFileSync(join(dir, 'src', 'index.ts'), source);

    await packPlugin(dir);
  };

  const readPacked = (file: string): string => readFileSync(join(dir, 'dist', file), 'utf8');

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mndw-sdk-budget-'));
  });

  afterEach(() => {
    rmSync(dir, {recursive: true, force: true});
  });

  it('packs historyStatus and BackendDisabled without Zod and under the budget', async () => {
    await packProbe([
      'import {BackendDisabled, historyStatus} from \'@mndw/sdk\';',
      'export const probe = {BackendDisabled, historyStatus};',
      'export const createInstance = () => ({unmount() {}});',
      '',
    ].join('\n'));

    const js = readPacked('index.js');

    expect(js).toContain('BackendDisabled'); // the import was kept, not tree-shaken away
    // includes() keeps a failure readable; toContain would print the whole minified bundle.
    expect(js.includes(ZOD_MARKER), 'bundle contains Zod').toBe(false);
    expect(Buffer.byteLength(js)).toBeLessThan(BUDGET_BYTES);
  });

  it('packs every value the @mndw/sdk root exports without Zod and under the budget', async () => {
    await packProbe([
      'import * as sdk from \'@mndw/sdk\';',
      'export const probe = {...sdk};',
      'export const createInstance = () => ({unmount() {}});',
      '',
    ].join('\n'));

    const js = readPacked('index.js');

    expect(js).toContain('mndw updating'); // isBackendMaintenanceClose is in the bundle
    expect(js.includes(ZOD_MARKER), 'bundle contains Zod').toBe(false);
    expect(Buffer.byteLength(js)).toBeLessThan(BUDGET_BYTES);
  });

  it('keeps the token CSS for a side-effect import of @mndw/sdk/tokens.css', async () => {
    await packProbe([
      'import \'@mndw/sdk/tokens.css\';',
      'export const createInstance = () => ({unmount() {}});',
      '',
    ].join('\n'));

    expect(readPacked('index.css')).toContain('--mndw-');
  });
});
