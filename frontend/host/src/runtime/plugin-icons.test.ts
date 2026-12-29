// @vitest-environment happy-dom
import {describe, expect, it, vi} from 'vitest';

const transport = vi.hoisted(() => ({fetch: undefined as typeof fetch | undefined}));

vi.mock('../services/pristine-fetch.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/pristine-fetch.js')>(),
  pristineFetch: (...args: Parameters<typeof fetch>) => transport.fetch?.(...args),
}));

import {ToastStore} from '../services/toast/toast.svelte.js';
import {appState, resetToLogin} from '../state/app.svelte.js';
import {PluginIconCache, type PluginIconSource, pluginIconSource, pluginIconUrl, pluginIcons} from './plugin-icons.js';
import {applyPluginListSnapshot} from './plugin-load-state.svelte.js';
import type {PluginListEntry} from './plugin-types.js';

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></svg>';

const source = (patch: Partial<PluginIconSource> = {}): PluginIconSource => ({
  name: 'alpha',
  icon: 'assets/icon.svg',
  source: 'registry',
  version: '1.0.0',
  ...patch,
});

const svgResponse = (body: string = SVG, status = 200): Response => new Response(body, {status});

const setup = (answer: () => Promise<Response> | Response = () => svgResponse()) => {
  const fetch = vi.fn(() => Promise.resolve(answer()));
  const warn = vi.fn();
  let authenticated = true;
  const cache = new PluginIconCache({
    fetch: fetch as unknown as typeof globalThis.fetch,
    isAuthenticated: () => authenticated,
    warn,
  });
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  return {cache, fetch, warn, settle, logOut: (): void => void (authenticated = false)};
};

describe('pluginIconUrl', () => {
  it('asks the folder of the plugin by its source, with the revision in one query value', () => {
    expect(pluginIconUrl(source({source: 'builtin'}))).toBe('/plugins/alpha/assets/icon.svg?v=1.0.0');
    expect(pluginIconUrl(source({installedAt: '2026-12-01T10:00:00Z'}))).toBe(
      '/user-plugins/alpha/assets/icon.svg?v=1.0.0%402026-12-01T10%3A00%3A00Z',
    );
  });

  it('asks the root of a developer session, whose base is "/"', () => {
    expect(pluginIconUrl(source({catalogBaseUrl: '/'}))).toBe('/assets/icon.svg?v=1.0.0');
  });

  it('keeps a file named like a step up inside the folder of the plugin', () => {
    const url = pluginIconUrl(source({icon: '%2e%2e/%2e%2e/rci/show/x.svg'})) ?? '';

    expect(url).toBe('/user-plugins/alpha/%252e%252e/%252e%252e/rci/show/x.svg?v=1.0.0');
    expect(new URL(url, 'http://device').pathname).toBe('/user-plugins/alpha/%252e%252e/%252e%252e/rci/show/x.svg');
  });

  it.each(['a?b.svg', 'a#b.svg'])('asks for the file %s, not for what the browser cuts off', (icon) => {
    const url = new URL(pluginIconUrl(source({icon})) ?? '', 'http://device');

    expect(decodeURIComponent(url.pathname)).toBe(`/user-plugins/alpha/${icon}`);
    expect(url.search).toBe('?v=1.0.0');
    expect(url.hash).toBe('');
  });

  it('has no address for a plugin without an icon', () => {
    expect(pluginIconUrl(source({icon: undefined}))).toBeUndefined();
  });
});

describe('PluginIconCache', () => {
  it('draws the file as a base64 mask once the bytes pass the check', async () => {
    const {cache, settle} = setup();

    cache.request('alpha', '/a.svg');

    expect(cache.state('/a.svg')).toEqual({status: 'loading'});

    await settle();

    expect(cache.state('/a.svg')).toEqual({
      status: 'ready',
      mask: expect.stringMatching(/^url\("data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+"\)$/u),
    });
  });

  it('asks for an address once, however many rows want it', async () => {
    const {cache, fetch, settle} = setup();

    cache.request('alpha', '/a.svg');
    cache.request('alpha', '/a.svg');

    await settle();

    cache.request('alpha', '/a.svg');

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('asks for nothing before login', () => {
    const {cache, fetch, logOut} = setup();

    logOut();
    cache.request('alpha', '/a.svg');

    expect(fetch).not.toHaveBeenCalled();
    expect(cache.state('/a.svg')).toBeUndefined();
  });

  it('asks each revision once, so two rows with two revisions of one plugin do not ask for ever', async () => {
    const {cache, fetch, settle} = setup();

    for (let round = 0; round < 3; round++) {
      cache.request('alpha', '/a.svg?v=1');
      cache.request('alpha', '/a.svg?v=2');
    }

    await settle();

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(cache.state('/a.svg?v=1')?.status).toBe('ready');
    expect(cache.state('/a.svg?v=2')?.status).toBe('ready');
  });

  it('keeps a failure for the revision: one warning, no second request', async () => {
    const {cache, fetch, warn, settle} = setup(() => svgResponse(SVG, 404));

    cache.request('alpha', '/a.svg');

    await settle();
    cache.request('alpha', '/a.svg');
    await settle();

    expect(cache.state('/a.svg')).toEqual({status: 'failed'});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain('"alpha"');
  });

  it.each([
    ['a file over the size of an icon', 'x'.repeat(9000)],
    ['a file the check refuses', '<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>'],
  ])('refuses %s without drawing it', async (_name, body) => {
    const {cache, warn, settle} = setup(() => svgResponse(body));

    cache.request('alpha', '/a.svg');

    await settle();

    expect(cache.state('/a.svg')).toEqual({status: 'failed'});
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('stops reading a file that never ends', async () => {
    let canceled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(4096)),
      cancel: () => {
        canceled = true;
      },
    });
    const {cache, settle} = setup(() => new Response(endless));

    cache.request('alpha', '/a.svg');

    await settle();

    expect(cache.state('/a.svg')).toEqual({status: 'failed'});
    expect(canceled).toBe(true);
  });

  it('turns a network error into the same quiet failure', async () => {
    const {cache, warn, settle} = setup(() => Promise.reject(new TypeError('offline')) as never);

    cache.request('alpha', '/a.svg');

    await settle();

    expect(cache.state('/a.svg')).toEqual({status: 'failed'});
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('drops an answer that arrives after the session ended', async () => {
    const {cache, settle} = setup();

    cache.request('alpha', '/a.svg');
    cache.clear();

    await settle();

    expect(cache.state('/a.svg')).toBeUndefined();
  });
});

describe('the cache of the running host', () => {
  const toast = new ToastStore();
  const answers: Array<(response: Response) => void> = [];

  it('empties on the way back to login, and an answer from before is not taken after a new login', async () => {
    transport.fetch = (() => new Promise<Response>((resolve) => answers.push(resolve))) as typeof fetch;
    appState.authenticated = true;

    pluginIcons.request('alpha', '/a.svg');

    expect(pluginIcons.state('/a.svg')).toEqual({status: 'loading'});

    resetToLogin(toast);

    expect(pluginIcons.state('/a.svg')).toBeUndefined();

    appState.authenticated = true;

    pluginIcons.request('alpha', '/a.svg');
    answers[0]?.(svgResponse());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(answers).toHaveLength(2);
    expect(pluginIcons.state('/a.svg')).toEqual({status: 'loading'});

    answers[1]?.(svgResponse());
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(pluginIcons.state('/a.svg')?.status).toBe('ready');

    resetToLogin(toast);

    transport.fetch = undefined;
  });
});

describe('pluginIconSource', () => {
  const listed = (version: string, icon: string): PluginListEntry => ({
    name: 'alpha',
    type: 'widget',
    version,
    label: 'alpha',
    entry: 'index.js',
    icon,
    source: 'upload',
    approval: 'approved',
    enabled: true,
    size: {w: 4, h: 3},
    backend: {routes: {}},
  });

  it('takes the plugin list over the loaded entry, which an update leaves as it was until a reload', () => {
    applyPluginListSnapshot([listed('2.0.0', 'assets/new.svg')]);

    expect(pluginIconSource(listed('1.0.0', 'assets/old.svg'))).toMatchObject({version: '2.0.0',
      icon: 'assets/new.svg'});
  });

  it('takes the loaded entry of a developer session, whose list is the older of the two', () => {
    applyPluginListSnapshot([{...listed('1.0.0', 'assets/old.svg'), catalogBaseUrl: '/@fs/dev/alpha'}]);

    const reloaded = {...listed('1.0.1', 'assets/new.svg'), catalogBaseUrl: '/@fs/dev/alpha'};

    expect(pluginIconSource(reloaded)).toBe(reloaded);
  });

  it('takes the loaded entry when the list does not know the plugin', () => {
    applyPluginListSnapshot([]);

    const loaded = listed('1.0.0', 'assets/old.svg');

    expect(pluginIconSource(loaded)).toBe(loaded);
  });
});
