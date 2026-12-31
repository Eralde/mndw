// @vitest-environment happy-dom
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {defineMndwUi} from '@mndw/ui';
import {flushSync, mount, unmount} from 'svelte';
import type {LoadedWidget, PluginRegistry} from '../runtime/plugin-registry.js';
import {pluginIcons} from '../runtime/plugin-icons.js';
import {applyPluginListSnapshot} from '../runtime/plugin-load-state.svelte.js';
import {appState} from '../state/app.svelte.js';
import {createHostServices} from '../host-services.js';
import {createHostServicesContext} from '../host-services-context.js';
import FloatingAddPanel from './FloatingAddPanel.svelte';

const transport = vi.hoisted(() => ({fetch: undefined as typeof fetch | undefined}));

vi.mock('../services/pristine-fetch.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/pristine-fetch.js')>(),
  pristineFetch: (...args: Parameters<typeof fetch>) => transport.fetch?.(...args),
}));

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></svg>';

const widget = (name: string, icon?: string): LoadedWidget => ({
  entry: {
    name,
    version: '1.0.0',
    label: name,
    description: `About ${name}.`,
    entry: 'index.js',
    ...(icon === undefined ? {} : {icon}),
    source: 'builtin',
    approval: 'approved',
    enabled: true,
    backend: {routes: {}},
    type: 'widget',
    size: {w: 4, h: 3},
  },
  module: {createInstance: vi.fn()},
});

describe('FloatingAddPanel icons', () => {
  const fetchMock = vi.fn<(url: string) => Promise<Response>>();
  let target: HTMLElement;
  let component: ReturnType<typeof mount>;

  beforeAll(() => {
    defineMndwUi();
  });

  beforeEach(() => {
    target = document.createElement('div');

    document.body.append(target);
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(new Response(SVG)));

    transport.fetch = fetchMock as unknown as typeof fetch;

    appState.authenticated = true;
    appState.locale = 'en';

    const registry = {
      getWidgets: () => [widget('alpha', 'assets/icon.svg'), widget('beta')],
    } as unknown as PluginRegistry;

    component = mount(
      FloatingAddPanel,
      {
        target,
        props: {onAddWidget: vi.fn(), close: vi.fn()},
        context: createHostServicesContext({...createHostServices(), registry}),
      },
    );

    flushSync();
  });

  afterEach(() => {
    void unmount(component);

    pluginIcons.clear();
    target.remove();

    transport.fetch = undefined;

    applyPluginListSnapshot([]);

    appState.authenticated = false;
  });

  it('draws one icon in each row and leaves the name of the button as label and description', async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();

    const rows = [...target.querySelectorAll('.mndw-floating-panel > mndw-button')]
      .filter((button) => button.getAttribute('aria-label') !== 'Close');

    expect(rows.map((row) => row.querySelectorAll('.item-icon').length)).toEqual([1, 1]);
    expect(rows[0]?.querySelector('.item-icon')?.getAttribute('style')).toContain('data:image/svg+xml;base64,');
    expect(rows[1]?.querySelector('.item-icon')?.childElementCount).toBe(0);
    expect(rows[1]?.querySelector('.item-icon')?.getAttribute('style')).toBeNull();
    expect(rows.map((row) => row.getAttribute('aria-label'))).toEqual(['alpha About alpha.', 'beta About beta.']);
  });

  it('asks for the icon of the plugin list after an update, as the sidebar does', async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));

    applyPluginListSnapshot([{...widget('alpha', 'assets/new.svg').entry, version: '2.0.0'}]);
    flushSync();

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/plugins/alpha/assets/icon.svg?v=1.0.0',
      '/plugins/alpha/assets/new.svg?v=2.0.0',
    ]);
  });
});
