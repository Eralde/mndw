import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createServer, resolveConfig} from 'vite';
import {contentSecurityPolicyHeaders, inlineScriptHashes} from '@mndw/sdk-internal/content-security-policy';

vi.mock('@mndw/angular-compiler/vite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@mndw/angular-compiler/vite')>();

  return {
    ...actual,
    angularSandboxPlugin: () => ({name: 'mndw-angular-sandbox'}),
  };
});

import viteConfig from '../vite.config.js';

const repoRoot = path.resolve(import.meta.dirname, '..', '..', '..');

describe('host Vite config', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps workspace root in the filesystem allow list for sandbox source HMR', () => {
    vi.stubEnv('MNDW_SANDBOX_PLUGIN', path.join(repoRoot, 'plugins/builtin', 'clients-widget'));

    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});

    expect(config.server?.fs?.allow).toContain(repoRoot);
  });

  it('keeps Vite filesystem defaults and denies plugin data', async () => {
    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});
    const defaults = await resolveConfig({configFile: false}, 'serve');

    expect(config.server?.fs?.deny).toEqual([...defaults.server.fs.deny, '**/.dev-data/**']);
  });

  it('ignores only the sandbox plugin data in Vite watch configuration', () => {
    const pluginDir = path.join(repoRoot, 'plugins/examples/sample-page');

    vi.stubEnv('MNDW_SANDBOX_PLUGIN', pluginDir);

    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});

    expect(config.server?.watch?.ignored).toEqual([path.resolve(pluginDir, '.dev-data', '**')]);
    expect(config.server?.watch?.ignored).not.toContain(path.resolve(repoRoot, '.dev-data', '**'));
  });

  it('blocks workspace HTTP reads from plugin data through /@fs and plugin asset routes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mndw-workspace-data-'));
    const pluginRoot = path.join(root, 'plugins');
    const pluginDir = path.join(pluginRoot, 'sample-page');
    const dataDir = path.join(pluginDir, '.dev-data');
    const secretPath = path.join(dataDir, 'state.json');
    const secret = 'workspace-dev-data-secret';

    fs.mkdirSync(dataDir, {recursive: true});
    fs.writeFileSync(secretPath, secret);
    vi.stubEnv('MNDW_SANDBOX_PLUGIN', pluginDir);
    vi.stubEnv('MNDW_BUILTIN_PLUGINS_DIR', pluginRoot);

    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});
    const server = await createServer({
      ...config,
      configFile: false,
      root: repoRoot,
      server: {...config.server, host: '127.0.0.1', port: 45006, strictPort: true},
    });

    try {
      await server.listen();

      const baseUrl = server.resolvedUrls?.local[0];

      if (baseUrl === undefined) {
        throw new Error('Vite dev server did not report a local URL');
      }

      const requestPaths = [
        `/@fs${secretPath}?raw`,
        `/@fs${secretPath}?url`,
        '/plugins/sample-page/.dev-data/state.json',
        '/plugins/sample-page/%2Edev-data/state.json?raw',
        '/plugins/sample-page/.DEV-DATA/state.json?url',
      ];

      for (const requestPath of requestPaths) {
        const response = await fetch(new URL(requestPath, baseUrl));
        const body = await response.text();

        expect(response.status, requestPath).not.toBe(200);
        expect(body, requestPath).not.toContain(secret);
      }
    } finally {
      await server.close();
      fs.rmSync(root, {recursive: true, force: true});
    }
  });

  it('does not register sentinel reload without a sentinel environment variable', () => {
    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});
    const pluginNames = config.plugins?.map((plugin) => plugin && 'name' in plugin ? plugin.name : undefined);

    expect(pluginNames).not.toContain('mndw-reload-on-sentinel');
  });

  it('registers sentinel reload when the dev supervisor provides its path', () => {
    vi.stubEnv('MNDW_DEV_RELOAD_SENTINEL', path.join(repoRoot, '.dev-data', 'sentinel'));

    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});
    const pluginNames = config.plugins?.map((plugin) => plugin && 'name' in plugin ? plugin.name : undefined);

    expect(pluginNames).toContain('mndw-reload-on-sentinel');
  });

  it('registers Angular source compilation only for Angular sandbox plugins', () => {
    vi.stubEnv('MNDW_SANDBOX_PLUGIN', path.join(repoRoot, 'plugins/builtin', 'tx-rx-chart-widget'));

    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});
    const pluginNames = config.plugins?.map((plugin) => plugin && 'name' in plugin ? plugin.name : undefined);

    expect(pluginNames).toContain('mndw-angular-sandbox');
  });

  it('leaves non-Angular sandbox plugins on existing source-HMR path', () => {
    vi.stubEnv('MNDW_SANDBOX_PLUGIN', path.join(repoRoot, 'plugins/builtin', 'clients-widget'));

    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});
    const pluginNames = config.plugins?.map((plugin) => plugin && 'name' in plugin ? plugin.name : undefined);

    expect(pluginNames).not.toContain('mndw-angular-sandbox');
  });

  it('keeps browser origin and disables Vite CORS on daemon proxies', () => {
    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});
    const apiProxy = config.server?.proxy?.['/api'];
    const wsProxy = config.server?.proxy?.['/ws'];

    expect(config.server?.cors).toBe(false);
    expect(apiProxy && typeof apiProxy !== 'function' && typeof apiProxy !== 'string' && apiProxy.changeOrigin).toBe(
      false,
    );
    expect(wsProxy && typeof wsProxy !== 'function' && typeof wsProxy !== 'string' && wsProxy.changeOrigin).toBe(false);
  });

  it('routes the event WebSocket through the existing /ws proxy', () => {
    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});
    const wsProxy = config.server?.proxy?.['/ws'];

    expect('/ws/events'.startsWith('/ws')).toBe(true);
    expect(wsProxy && typeof wsProxy !== 'function' && typeof wsProxy !== 'string' && wsProxy.ws).toBe(true);
  });

  it('exposes pseudo locale only in development builds', () => {
    const development = viteConfig({command: 'serve', mode: 'development', isPreview: false});
    const production = viteConfig({command: 'build', mode: 'production', isPreview: false});

    expect(development.define?.__MNDW_PSEUDO_LOCALE_ENABLED__).toBe('true');
    expect(production.define?.__MNDW_PSEUDO_LOCALE_ENABLED__).toBe('false');
  });

  it('selects URL sandbox modules for the prebuilt dev-host build', () => {
    const config = viteConfig({command: 'build', mode: 'dev-host', isPreview: false});

    expect(config.define?.__MNDW_SANDBOX__).toBe('"url"');
  });

  it('sends enforced CSP headers with hashes for the final Vite HTML', async () => {
    vi.stubEnv('MNDW_CSP', 'off');

    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mndw-host-csp-'));

    try {
      const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});
      const server = await createServer({
        ...config,
        cacheDir,
        configFile: false,
        root: path.resolve(repoRoot, 'frontend/host'),
        server: {...config.server, host: '127.0.0.1', port: 45005},
      });

      try {
        await server.listen();

        const address = server.resolvedUrls?.local[0];

        if (address === undefined) {
          throw new Error('Vite dev server did not report a local URL');
        }

        const response = await fetch(address);
        const html = await response.text();
        const policy = contentSecurityPolicyHeaders({html, scriptSources: []});
        const scriptDirective = response.headers.get('content-security-policy')?.split('; ')
          .find((directive) => directive.startsWith('script-src ')) ?? '';

        expect(response.status).toBe(200);
        expect(html).toContain('/@vite/client');
        expect(inlineScriptHashes(html)).toHaveLength(2);
        expect(response.headers.get('content-security-policy')).toBe(policy.enforced);
        expect(response.headers.get('content-security-policy-report-only')).toBe(policy.reportOnly);
        expect(scriptDirective.match(/'sha256-[^']+'/g) ?? []).toEqual(inlineScriptHashes(html));
      } finally {
        await server.close();
      }
    } finally {
      fs.rmSync(cacheDir, {recursive: true, force: true});
    }
  });
});

describe('host inline scripts', () => {
  it('keeps exactly the theme and import map as inline scripts', () => {
    const config = viteConfig({command: 'serve', mode: 'development', isPreview: false});
    const importMapPlugin = config.plugins?.find((candidate) => {
      if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) {
        return false;
      }

      return 'name' in candidate && candidate.name === 'mndw-import-map';
    });

    if (importMapPlugin === undefined || typeof importMapPlugin !== 'object' || Array.isArray(importMapPlugin)) {
      throw new Error('mndw-import-map Vite plugin was not registered');
    }

    const transformIndexHtml = (importMapPlugin as {transformIndexHtml?: (html: string) => string}).transformIndexHtml;

    if (transformIndexHtml === undefined) {
      throw new Error('mndw-import-map Vite plugin has no HTML transform');
    }

    const indexHtml = fs.readFileSync(path.resolve(repoRoot, 'frontend/host/index.html'), 'utf8');
    const transformedHtml = transformIndexHtml(indexHtml);
    const inlineScripts = [...transformedHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]
      .filter((match) => !/(?:^|\s)src(?:\s*=|\s|$)/i.test(match[1] ?? ''));

    expect(inlineScripts).toHaveLength(2);
    expect(inlineScripts[0]?.[2]).toContain('First paint');
    expect(inlineScripts[1]?.[1]).toContain('type="importmap"');
    expect(inlineScriptHashes(transformedHtml)).toHaveLength(2);
  });
});
