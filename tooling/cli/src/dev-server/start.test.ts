import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';

import {describe, expect, it, vi} from 'vitest';
import {createServer} from 'vite';

import {pluginDependencies} from '@mndw/sdk-internal/shared-dependencies';
import {pluginDevDataWatchIgnore, startPluginDevServer} from './start.js';

const FIXTURES = new URL('../../fixtures/', import.meta.url).pathname;

describe('startPluginDevServer', () => {
  it('serves Vue production-SFC output while leaving dependency discovery enabled', async () => {
    const handle = await startPluginDevServer({
      pluginDir: `${FIXTURES}dev-plugin-vue`,
      hostBundleDir: `${FIXTURES}dev-plugin-vue`,
      port: 36001,
      daemonUrl: 'http://127.0.0.1:9090',
      framework: 'vue',
    });

    try {
      expect(handle.url).toBe('http://127.0.0.1:36001/');

      const response = await fetch(new URL('/src/App.vue', handle.url));
      const code = await response.text();

      expect(response.status).toBe(200);
      expect(code).toContain('__VUE_HMR_RUNTIME__');
      expect(code).toContain('shared/vue@');
      expect(code).toContain('shared/mndw-ui@');
      expect(code).not.toContain('/.vite/deps/');
    } finally {
      await handle.close();
    }
  });

  it('serves the Svelte plugin entry without forcing author CJS includes', async () => {
    const handle = await startPluginDevServer({
      pluginDir: `${FIXTURES}dev-plugin-svelte`,
      hostBundleDir: `${FIXTURES}dev-plugin-svelte`,
      port: 36002,
      daemonUrl: 'http://127.0.0.1:9090',
      framework: 'svelte',
    });

    try {
      const response = await fetch(new URL('/@mndw-dev/plugin.js', handle.url));
      const code = await response.text();

      expect(response.status).toBe(200);
      expect(code).toContain('/src/index.ts');
      expect(pluginDependencies('svelte')).not.toContain('cjs-probe');
    } finally {
      await handle.close();
    }
  }, 15000);
});

describe('dev data HTTP access', () => {
  it('ignores persistent data in Vite watch configuration', () => {
    const pluginDir = resolve(FIXTURES, 'dev-plugin-vue');

    expect(pluginDevDataWatchIgnore(pluginDir)).toEqual([resolve(pluginDir, '.dev-data', '**')]);
  });

  it('does not watch data writes but still watches plugin source edits', async () => {
    const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-dev-watch-'));
    const dataDir = join(pluginDir, '.dev-data');
    const sourceDir = join(pluginDir, 'src');
    const dataPath = join(dataDir, 'state.json');
    const sourcePath = join(sourceDir, 'index.ts');
    const server = await createServer({
      root: pluginDir,
      configFile: false,
      appType: 'custom',
      server: {watch: {ignored: pluginDevDataWatchIgnore(pluginDir)}},
    });
    const changes: string[] = [];

    mkdirSync(dataDir);
    mkdirSync(sourceDir);
    writeFileSync(dataPath, '{}');
    writeFileSync(sourcePath, 'export const value = 1;');

    try {
      server.watcher.on('all', (_event, filePath) => changes.push(resolve(filePath)));
      writeFileSync(dataPath, '{"updated":true}');
      await new Promise((resolveWait) => setTimeout(resolveWait, 250));
      expect(changes).not.toContain(resolve(dataPath));

      writeFileSync(sourcePath, 'export const value = 2;');
      await vi.waitFor(() => expect(changes).toContain(resolve(sourcePath)));
    } finally {
      await server.close();
      rmSync(pluginDir, {recursive: true, force: true});
    }
  });

  it('blocks .dev-data through direct, encoded, and /@fs requests with Vite resource queries', async () => {
    const pluginDir = mkdtempSync(join(tmpdir(), 'mndw-dev-http-'));
    const dataDir = join(pluginDir, '.dev-data');
    const secretPath = join(dataDir, 'private.json');
    const gitDir = join(pluginDir, '.git');
    const gitConfig = join(gitDir, 'config');
    const secret = 'dev-data-secret-7d412';
    const gitSecret = 'git-credential-secret-4426';
    const hostBundleDir = `${FIXTURES}dev-plugin-vue`;

    mkdirSync(dataDir);
    mkdirSync(gitDir);
    writeFileSync(secretPath, secret);
    writeFileSync(gitConfig, gitSecret);

    const handle = await startPluginDevServer({
      pluginDir,
      hostBundleDir,
      port: 36003,
      daemonUrl: 'http://127.0.0.1:9090',
      framework: 'vanilla',
    });

    try {
      const requestPaths = [
        '/.dev-data/private.json',
        '/.dev-data/private.json?raw',
        '/.dev-data/private.json?url',
        '/%2Edev-data/private.json',
        '/%2Edev-data/private.json?raw',
        '/%2Edev-data/private.json?url',
        `/@fs${secretPath}?raw`,
        `/@fs${secretPath}?url`,
        '/.git/config',
        '/.git/config?raw',
        `/@fs${gitConfig}?raw`,
        `/@fs${gitConfig}?url`,
        `/@fs${pluginDir}/%2Edev-data/private.json?raw`,
        `/@fs${pluginDir}/%2Edev-data/private.json?url`,
      ];

      for (const requestPath of requestPaths) {
        const response = await fetch(`${handle.url}${requestPath}`);
        const body = await response.text();

        expect(response.status, requestPath).not.toBe(200);
        expect(body, requestPath).not.toContain(secret);
        expect(body, requestPath).not.toContain(gitSecret);
      }
    } finally {
      await handle.close();
      rmSync(pluginDir, {recursive: true, force: true});
    }
  });
});
