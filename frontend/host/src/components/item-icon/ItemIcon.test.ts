// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';
import {type PluginIconSource, pluginIcons} from '../../runtime/plugin-icons.js';
import {appState} from '../../state/app.svelte.js';
import ItemIcon from './ItemIcon.svelte';

const transport = vi.hoisted(() => ({fetch: undefined as typeof fetch | undefined}));

vi.mock('../../services/pristine-fetch.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/pristine-fetch.js')>(),
  pristineFetch: (...args: Parameters<typeof fetch>) => transport.fetch?.(...args),
}));

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0h16v16z"/></svg>';
const plugin = (patch: Partial<PluginIconSource> = {}): PluginIconSource => ({
  name: 'alpha',
  icon: 'assets/icon.svg',
  source: 'registry',
  version: '1.0.0',
  ...patch,
});
const settle = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));

  flushSync();
};

describe('ItemIcon', () => {
  let target: HTMLElement;
  let component: ReturnType<typeof mount> | undefined;
  const fetchMock = vi.fn();
  const draw = (props: {id: string; source?: PluginIconSource; active?: boolean}): void => {
    component = mount(ItemIcon, {target, props});

    flushSync();
  };
  const slot = (): HTMLElement | null => target.querySelector('.item-icon');
  const glyph = (): string | null | undefined => target.querySelector('mndw-icon')?.getAttribute('name');

  const unmountCurrent = (): void => {
    if (component !== undefined) {
      void unmount(component);
    }

    component = undefined;
  };

  beforeEach(() => {
    target = document.createElement('div');

    document.body.append(target);
    fetchMock.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(new Response(SVG)));

    transport.fetch = fetchMock as unknown as typeof fetch;

    appState.authenticated = true;
  });

  afterEach(() => {
    unmountCurrent();

    pluginIcons.clear();
    target.remove();

    transport.fetch = undefined;

    appState.authenticated = false;
  });

  it('draws the glyph of a host page without asking for a file', () => {
    draw({id: 'host:packages'});

    expect(glyph()).toBe('package');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the slot at its size, empty, while the file is on its way, then draws it as a mask', async () => {
    draw({id: 'plugin:alpha', source: plugin()});

    expect(slot()).not.toBeNull();
    expect(slot()?.childElementCount).toBe(0);
    expect(slot()?.style.getPropertyValue('mask-image')).toBe('');

    await settle();

    expect(slot()?.style.getPropertyValue('mask-image')).toContain('data:image/svg+xml;base64,');
    expect(glyph()).toBeUndefined();
    expect(target.querySelector('svg, img')).toBeNull();
  });

  it('is decoration: hidden from assistive technology', () => {
    draw({id: 'plugin:alpha', source: plugin({icon: undefined})});

    expect(slot()?.getAttribute('aria-hidden')).toBe('true');
  });

  it('keeps an empty slot for a plugin without an icon, and asks for nothing', () => {
    draw({id: 'plugin:alpha', source: plugin({icon: undefined})});

    expect(slot()).not.toBeNull();
    expect(slot()?.childElementCount).toBe(0);
    expect(slot()?.classList.contains('item-icon--mask')).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps the empty slot when the file is missing, and the same when the file is refused', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(new Response('', {status: 404})));
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    draw({id: 'plugin:alpha', source: plugin()});

    await settle();

    expect(slot()?.childElementCount).toBe(0);
    expect(slot()?.classList.contains('item-icon--mask')).toBe(false);
    expect(console.warn).toHaveBeenCalledTimes(1);

    unmountCurrent();
    pluginIcons.clear();

    fetchMock.mockImplementation(() => Promise.resolve(new Response('<html></html>')));

    draw({id: 'plugin:alpha', source: plugin()});

    await settle();

    expect(slot()?.childElementCount).toBe(0);
    expect(slot()?.classList.contains('item-icon--mask')).toBe(false);
  });
});
