import {readFileSync} from 'node:fs';
import path from 'node:path';
import {expect, it, vi} from 'vitest';

vi.mock('@mndw/angular-compiler/vite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mndw/angular-compiler/vite')>();

  return {
    ...actual,
    angularSandboxPlugin: () => ({name: 'mndw-angular-sandbox'}),
  };
});

import viteConfig from '../vite.config.js';

const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');
const rootVersion =
  (JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as {version: string}).version;
const hostVersion = (JSON.parse(readFileSync(path.join(repoRoot, 'frontend/host/package.json'), 'utf8')) as {
  version: string;
}).version;

it('injects the root release version into host builds', () => {
  const config = viteConfig({command: 'build', mode: 'production', isPreview: false});

  expect(config.define?.__MNDW_VERSION__).toBe(JSON.stringify(rootVersion));
  expect(config.define?.__MNDW_VERSION__).not.toBe(JSON.stringify(hostVersion));
});
