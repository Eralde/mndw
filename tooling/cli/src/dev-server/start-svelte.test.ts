import {beforeEach, describe, expect, it, vi} from 'vitest';

const {createServer, loadViteSveltePlugin} = vi.hoisted(() => ({
  createServer: vi.fn(() => ({
    listen: () => Promise.resolve(),
    close: () => Promise.resolve(),
    resolvedUrls: {local: ['http://127.0.0.1:1/']},
    ws: {send: () => undefined},
  })),
  loadViteSveltePlugin: vi.fn(() => () => [{name: 'probe-svelte'}]),
}));

vi.mock('vite', () => ({createServer}));
vi.mock('../svelte-dev.js', () => ({loadViteSveltePlugin}));

const {startPluginDevServer} = await import('./start.js');

describe('the dev server of a Svelte plugin', () => {
  beforeEach(() => {
    createServer.mockClear();
    loadViteSveltePlugin.mockClear();
  });

  it('asks for the Vite plugin that fits the folder of that plugin and serves with it', async () => {
    await startPluginDevServer({
      pluginDir: '/probe/plugin',
      hostBundleDir: '/probe/host',
      port: 1,
      daemonUrl: 'http://127.0.0.1:2',
      framework: 'svelte',
    });

    const config = (createServer.mock.calls[0] as unknown as [{plugins: {name: string}[]}])[0];

    expect(loadViteSveltePlugin).toHaveBeenCalledExactlyOnceWith('/probe/plugin');
    expect(config.plugins[0]?.name).toBe('probe-svelte');
  });
});
