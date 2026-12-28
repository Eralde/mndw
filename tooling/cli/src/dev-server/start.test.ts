import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';

import {describe, expect, it, vi} from 'vitest';
import {createServer} from 'vite';

import {pluginDependencies} from '@mndw/sdk-internal/shared-dependencies';
import {planCreate} from '../create.js';
import {type PluginDevServerHandle, pluginDevDataWatchIgnore, startPluginDevServer} from './start.js';

const FIXTURES = new URL('../../fixtures/', import.meta.url).pathname;
const CLI_ROOT = new URL('../../', import.meta.url).pathname;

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

/** The starter from `mndw create`, plus a component whose template is a separate file. */
function writeAngularPlugin(pluginDir: string): void {
  const plan = planCreate({name: 'ng-dev', framework: 'angular', type: 'widget', outDir: pluginDir});
  const write = (path: string, contents: string): void => {
    mkdirSync(dirname(join(pluginDir, path)), {recursive: true});
    writeFileSync(join(pluginDir, path), contents);
  };

  for (const file of plan.files) {
    write(
      file.path,
      file.path === 'src/index.ts'
        ? `${file.contents}\nexport {PanelComponent} from './panel.component';\n`
        : file.contents,
    );
  }

  write(
    'src/panel.component.ts',
    `import {Component} from '@angular/core';

@Component({selector: 'app-panel', standalone: true, templateUrl: './panel.component.html'})
export class PanelComponent {}
`,
  );
  write('src/panel.component.html', '<p>first-template-text</p>\n');
}

describe('startPluginDevServer with an Angular plugin', () => {
  // The plugin lives inside the CLI package so that it resolves Angular and the SDK from the workspace.
  it(
    'serves the scaffold and a templateUrl component compiled ahead of time, without the Angular compiler',
    async () => {
      const pluginDir = mkdtempSync(join(CLI_ROOT, '.dev-angular-'));
      let handle: PluginDevServerHandle | undefined;
      const source = async (path: string): Promise<string> => {
        const response = await fetch(new URL(path, handle?.url));

        expect(response.status, path).toBe(200);

        return response.text();
      };

      // The folder is in the repository, so everything after it is made is inside the `try`.
      try {
        writeAngularPlugin(pluginDir);

        handle = await startPluginDevServer({
          pluginDir,
          hostBundleDir: pluginDir,
          port: 36003,
          daemonUrl: 'http://127.0.0.1:9090',
          framework: 'angular',
        });

        const entry = await source('/src/index.ts');

        // The dev server turns a shared import into the URL of its bundle, so the compiler would show as its bundle name.
        expect(entry).not.toContain('angular-compiler');

        for (const path of ['/src/app.component.ts', '/src/panel.component.ts']) {
          const code = await source(path);

          expect(code, path).toContain('ɵɵdefineComponent');
          expect(code, path).not.toContain('angular-compiler');
        }

        expect(await source('/src/panel.component.ts')).toContain('first-template-text');

        writeFileSync(join(pluginDir, 'src/panel.component.html'), '<p>second-template-text</p>\n');

        // The watcher reports the edit some time after the write; the deadline only bounds a missing report.
        const deadline = Date.now() + 15000;
        let panel = await source('/src/panel.component.ts');

        while (!panel.includes('second-template-text') && Date.now() < deadline) {
          await new Promise((done) => setTimeout(done, 100));
          panel = await source('/src/panel.component.ts');
        }

        expect(panel).toContain('second-template-text');
      } finally {
        await handle?.close();
        rmSync(pluginDir, {recursive: true, force: true});
      }
    },
    60000,
  );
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
