import {afterEach, describe, expect, it, vi} from 'vitest';
import type {HostTarget, PluginContext, PluginI18n, PluginInstance} from '@mndw/sdk';
import {createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {createInstance} from './index';
import enCatalog from '../i18n/en.json';

let host: HTMLElement;
let instance: PluginInstance | null = null;
const fixtures: Array<{unmount(): void}> = [];

afterEach(() => {
  instance?.unmount();

  instance = null;

  host?.remove();

  for (const fixture of fixtures.splice(0)) {
    fixture.unmount();
  }
});

function withOverrides(context: PluginContext, overrides: Partial<PluginContext>): PluginContext {
  const copy = Object.create(null) as Record<string, unknown>;
  const descriptors = Object.getOwnPropertyDescriptors(context);

  for (const descriptor of Object.values(descriptors)) {
    descriptor.configurable = true;
  }

  Object.defineProperties(copy, descriptors);
  Object.defineProperties(
    copy,
    Object.fromEntries(
      Object.entries(overrides).map(([key, value]) => [key, {configurable: true, enumerable: true, value}]),
    ),
  );

  return Object.freeze(copy) as unknown as PluginContext;
}

interface DemoContextOptions {
  readonly kind?: 'widget' | 'page';
  readonly saved?: string | null;
  readonly i18n?: PluginI18n;
}

function createDemoContext(
  options: DemoContextOptions = {},
): {ctx: PluginContext; storageSet: ReturnType<typeof vi.fn>; navigationCalls: HostTarget[]} {
  const storageSet = vi.fn().mockResolvedValue(undefined);
  const fixture = options.kind === 'widget'
    ? createTestPluginContext({
      kind: 'widget',
      instanceId: 'demo-page:2',
      i18n: options.i18n ?? createTestI18n(enCatalog),
    })
    : createTestPluginContext({
      kind: 'page',
      instanceId: 'demo-page:page',
      i18n: options.i18n ?? createTestI18n(enCatalog),
    });

  fixtures.push(fixture);

  const ctx = withOverrides(
    fixture.context,
    {
      device: {...fixture.context.device,
        info: {...fixture.context.device.info, deviceName: 'Router', vendor: 'Keenetic'}},
      storage: {...fixture.context.storage, instance: {
        ...fixture.context.storage.instance,
        get: vi.fn().mockResolvedValue(options.saved ?? null),
        set: storageSet,
      }},
    },
  );

  return {ctx, storageSet, navigationCalls: fixture.navigationCalls};
}

describe('createInstance', () => {
  it('renders a shared save control and persists the current count', async () => {
    const {ctx, storageSet} = createDemoContext();

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    expect(host.querySelector('.demo-page')).not.toBeNull();
    expect(host.querySelector('.demo-page__content')).not.toBeNull();
    expect(host.querySelector('.demo-page__actions')).not.toBeNull();
    expect(host.querySelector('button')).toBeNull();

    const saveButton = host.querySelector<HTMLElement>('#demo-page-save');

    if (saveButton === null) {
      throw new Error('save button was not rendered');
    }

    saveButton.click();
    await vi.waitFor(() => expect(storageSet).toHaveBeenCalledWith('count', '0'));
    expect(host.textContent).toContain('Saved: 0');
  });

  it('uses demo-page element ids', async () => {
    const {ctx} = createDemoContext();

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    for (const id of ['instance-label', 'device', 'vendor', 'counter', 'stored', 'save']) {
      expect(host.querySelector(`#demo-page-${id}`)).not.toBeNull();
    }

    expect(host.querySelector('[id^="hello-page-"]')).toBeNull();
  });

  it('keeps layout styles out of the rendered markup', async () => {
    const {ctx} = createDemoContext();

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    expect(host.querySelector('[style]')).toBeNull();
  });

  it('translates the restored and saved storage notices', async () => {
    const {ctx, storageSet} = createDemoContext({saved: '3'});

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    expect(host.querySelector('#demo-page-stored')?.textContent).toBe('Restored from storage: 3');

    const saveButton = host.querySelector<HTMLElement>('#demo-page-save');

    if (saveButton === null) {
      throw new Error('save button was not rendered');
    }

    saveButton.click();
    await vi.waitFor(() => expect(storageSet).toHaveBeenCalledWith('count', '3'));
    expect(host.querySelector('#demo-page-stored')?.textContent).toBe('Saved: 3');
  });

  it('updates visible text and control after a locale switch', async () => {
    const i18n = createTestI18n({
      'instance-id': 'Instance EN',
      'device': 'Device EN',
      'vendor': 'Vendor EN',
      'count': 'Count EN: {count}',
      'save': 'Save EN',
    });
    const {ctx} = createDemoContext({i18n});

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    const save = host.querySelector<HTMLElement>('#demo-page-save');
    const device = host.querySelector('#demo-page-device');

    expect(save?.textContent).toBe('Save EN');
    expect(device?.textContent).toContain('Device EN');
    i18n.setLocale(
      'ru',
      {
        'instance-id': 'Экземпляр RU',
        'device': 'Устройство RU',
        'vendor': 'Производитель RU',
        'count': 'Счётчик RU: {count}',
        'save': 'Сохранить RU',
      },
    );

    expect(host.querySelector('#demo-page-save')).toBe(save);
    expect(save?.textContent).toBe('Сохранить RU');
    expect(device?.textContent).toContain('Устройство RU');
  });

  it('mounts the page for a page context and not the tile', async () => {
    const {ctx} = createDemoContext({kind: 'page'});

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    expect(host.querySelector('.demo-page')).not.toBeNull();
    expect(host.querySelector('.demo-page--tile')).toBeNull();
    expect(host.querySelector('#demo-page-instance-id')?.textContent).toBe('demo-page:page');
  });
});

describe('createInstance as a dashboard tile', () => {
  it('mounts the tile and not the page for a widget context', async () => {
    const {ctx} = createDemoContext({kind: 'widget'});

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    expect(host.querySelector('.demo-page.demo-page--tile')).not.toBeNull();
    expect(host.querySelector('.demo-page__content')).toBeNull();
    expect(host.querySelector('#demo-page-save')).toBeNull();
    expect(host.querySelector('#demo-tile-instance-id')?.textContent).toBe('demo-page:2');
    expect(host.querySelector('#demo-tile-hint')?.textContent).toBe(enCatalog['tile-hint']);
    expect(host.querySelector('#demo-tile-open')?.textContent).toBe('Open the page');
    expect(host.querySelector('[style]')).toBeNull();
  });

  it('opens the plugin page once per button click', async () => {
    const {ctx, navigationCalls} = createDemoContext({kind: 'widget'});

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    expect(navigationCalls).toEqual([]);
    host.querySelector<HTMLElement>('#demo-tile-open')?.click();
    expect(navigationCalls).toEqual([{kind: 'plugin-page', plugin: 'demo-page'}]);
  });

  it('does not touch instance storage', async () => {
    const {ctx, storageSet} = createDemoContext({kind: 'widget', saved: '5'});

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    expect(storageSet).not.toHaveBeenCalled();
    expect(host.textContent).not.toContain('Restored');
  });

  it('updates the tile text after a locale switch', async () => {
    const i18n = createTestI18n({
      'instance-id': 'Instance EN',
      'tile-hint': 'Hint EN',
      'open-page': 'Open EN',
    });
    const {ctx} = createDemoContext({kind: 'widget', i18n});

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    const open = host.querySelector<HTMLElement>('#demo-tile-open');

    expect(open?.textContent).toBe('Open EN');
    i18n.setLocale(
      'ru',
      {
        'instance-id': 'Экземпляр RU',
        'tile-hint': 'Подсказка RU',
        'open-page': 'Открыть RU',
      },
    );

    expect(host.querySelector('#demo-tile-open')).toBe(open);
    expect(open?.textContent).toBe('Открыть RU');
    expect(host.querySelector('#demo-tile-hint')?.textContent).toBe('Подсказка RU');
  });

  it('clears the tile and stops reacting to clicks after unmount', async () => {
    const {ctx, navigationCalls} = createDemoContext({kind: 'widget'});

    host = document.createElement('div');

    document.body.append(host);

    instance = await createInstance(host, ctx);

    const open = host.querySelector<HTMLElement>('#demo-tile-open');

    instance.unmount();

    instance = null;

    expect(host.childElementCount).toBe(0);
    open?.click();
    expect(navigationCalls).toEqual([]);
  });
});
