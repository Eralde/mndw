import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

import {describe, expect, it} from 'vitest';
import {createServer} from 'vite';
import {svelte} from '@sveltejs/vite-plugin-svelte';
import vue from '@vitejs/plugin-vue';

import {pluginDependencies, sharedImportMap} from '@mndw/sdk-internal/shared-dependencies';
import {sharedExternals} from './shared-externals.js';

const FIXTURES = new URL('../../fixtures/', import.meta.url).pathname;
const FRAMEWORKS = ['vanilla', 'svelte', 'vue', 'angular'] as const;

describe('sharedExternals', () => {
  it('keeps Vue shared imports root-relative through Vite import analysis', async () => {
    const server = await createServer({
      root: `${FIXTURES}dev-plugin-vue`,
      configFile: false,
      appType: 'custom',
      optimizeDeps: {exclude: pluginDependencies('vue')},
      plugins: [vue({isProduction: true}), sharedExternals('vue')],
      server: {origin: 'http://127.0.0.1:4173', middlewareMode: true},
    });

    try {
      const transformed = await server.transformRequest('/src/App.vue');

      expect(transformed?.code).toContain(sharedImportMap().vue);
      expect(transformed?.code).toContain(sharedImportMap()['@mndw/ui']);
      expect(transformed?.code).not.toContain('http://127.0.0.1:4173');
      expect(transformed?.code).not.toContain('/node_modules/');
      expect(transformed?.code).not.toContain('/.vite/deps/');
    } finally {
      await server.close();
    }
  });

  it('keeps Svelte local and other host-shared imports root-relative', async () => {
    const server = await createServer({
      root: `${FIXTURES}dev-plugin-svelte`,
      configFile: false,
      appType: 'custom',
      optimizeDeps: {exclude: pluginDependencies('svelte'), noDiscovery: true, include: []},
      plugins: [svelte(), sharedExternals('svelte')],
      server: {origin: 'http://127.0.0.1:4175', middlewareMode: true},
    });

    try {
      const transformed = await server.transformRequest('/src/App.svelte');

      expect(transformed?.code).toMatch(/\.vite\/deps\/svelte_internal_client\.js/);
      expect(transformed?.code).not.toContain('shared/svelte@');
      expect(transformed?.code).toContain(sharedImportMap()['@mndw/ui']);
      expect(transformed?.code).toContain(sharedImportMap()['rxjs/operators']);
      expect(transformed?.code).not.toContain('http://127.0.0.1:4175');
    } finally {
      await server.close();
    }
  });
});

describe('sharedExternals framework dependencies', () => {
  it.each(FRAMEWORKS)('keeps %s shared dependencies on the page origin', async (framework) => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-shared-externals-'));
    const dependencies = pluginDependencies(framework);
    const source = dependencies.map((specifier) => `import ${JSON.stringify(specifier)};`).join('\n');

    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'index.ts'), source);

    const server = await createServer({
      root,
      configFile: false,
      appType: 'custom',
      optimizeDeps: {exclude: dependencies},
      plugins: [sharedExternals(framework)],
      server: {middlewareMode: true},
    });

    try {
      const transformed = await server.transformRequest('/src/index.ts');

      for (const specifier of dependencies) {
        const target = sharedImportMap()[specifier];

        expect(target).toMatch(/^\/shared\//);
        expect(transformed?.code).toContain(`import ${JSON.stringify(target)};`);
      }

      for (const pageOrigin of ['http://localhost:4177/', 'http://127.0.0.1:4177/']) {
        const sharedTargets = dependencies.map((specifier) => sharedImportMap()[specifier]);
        const pageUrls = sharedTargets.map((target) => new URL(target, pageOrigin).href);

        expect(pageUrls.every((url) => new URL(url).origin === new URL(pageOrigin).origin)).toBe(true);
        expect(new Set(pageUrls).size).toBe(new Set(sharedTargets).size);
      }
    } finally {
      await server.close();
      rmSync(root, {recursive: true, force: true});
    }
  });

  it.each([
    ['static import', 'import {HttpClient} from "@angular/common/http";\nexport const client = HttpClient;\n'],
    ['dynamic import', 'export const loadHttp = () => import("@angular/common/http");\n'],
  ])('refuses an unmapped shared %s in dev with the same guidance as pack', async (_kind, source) => {
    const root = mkdtempSync(join(tmpdir(), 'mndw-shared-subpath-'));

    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src/index.ts'), source);

    const server = await createServer({
      root,
      configFile: false,
      appType: 'custom',
      optimizeDeps: {exclude: pluginDependencies('angular')},
      plugins: [sharedExternals('angular', root)],
      server: {middlewareMode: true},
    });

    try {
      await expect(server.transformRequest('/src/index.ts')).rejects.toThrow(
        'src/index.ts imports @angular/common/http: the host does not provide this entry, so the plugin will not load. '
          + 'Use ctx.device.rci to talk to the device, or ctx.backend for everything else.',
      );
    } finally {
      await server.close();
      rmSync(root, {recursive: true, force: true});
    }
  });
});
