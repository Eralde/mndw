import {execFileSync} from 'node:child_process';
import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, relative, sep} from 'node:path';
import {afterAll, beforeAll, describe, expect, it} from 'vitest';

const repoRoot = join(import.meta.dirname, '..');
// Plugins that ship an Angular build and that the host brings to every device.
const BUILTIN_ANGULAR_PLUGINS = ['mws-page', 'tx-rx-chart-widget'];
// A message only the compiler holds: a bundle that holds it has inlined the compiler.
const COMPILER_ONLY_TEXT = 'Unexpected closing tag';
// Build products and dependencies; a clean checkout has none of them, and a copy must not depend on them.
const LEFT_OUT = new Set(['node_modules', 'backend', 'dist', '.ngc-cache']);

let workDir = '';

/**
 * Packs a copy of a builtin plugin the way a clean checkout can: without `node_modules` copied, without the Go binary
 * that only a backend build makes (a placeholder takes its place), and into a folder beside the copy.
 */
function packCopy(name: string): string {
  const source = join(repoRoot, 'plugins/builtin', name);
  const copy = join(workDir, 'src', name);
  const out = join(workDir, 'out', name);

  cpSync(
    source,
    copy,
    {
      recursive: true,
      filter: (path) => !LEFT_OUT.has(relative(source, path).split(sep)[0] ?? ''),
    },
  );
  symlinkSync(join(source, 'node_modules'), join(copy, 'node_modules'), 'dir');

  const manifest = JSON.parse(readFileSync(join(copy, 'manifest.json'), 'utf8')) as {backend?: {command?: string}};
  const command = manifest.backend?.command;

  if (command !== undefined) {
    mkdirSync(dirname(join(copy, command)), {recursive: true});
    writeFileSync(join(copy, command), '#!/bin/sh\n', {mode: 0o755});
  }

  execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      join(repoRoot, 'tooling/cli/src/index.ts'),
      'pack',
      copy,
      '--out-dir',
      out,
      '--skip-backend-build',
    ],
    {cwd: repoRoot, stdio: 'pipe'},
  );

  return readFileSync(join(out, 'index.js'), 'utf8');
}

beforeAll(() => {
  workDir = mkdtempSync(join(tmpdir(), 'mndw-angular-plugins-'));
});

afterAll(() => {
  rmSync(workDir, {recursive: true, force: true});
});

describe('builtin Angular plugins and the compiler', () => {
  // Plugins are compiled ahead of time when they are packed, so the browser has no use for the compiler: a plugin that
  // imports it makes every visitor download it.
  it.each(BUILTIN_ANGULAR_PLUGINS)('%s does not import or contain the Angular compiler', (name) => {
    const code = packCopy(name);

    expect(code).toContain('@angular/core');
    expect(code).not.toContain('@angular/compiler');
    expect(code).not.toContain(COMPILER_ONLY_TEXT);
  }, 60_000);
});
