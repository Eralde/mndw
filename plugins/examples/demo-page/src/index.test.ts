import {afterEach, describe, expect, it, vi} from 'vitest';
import type {PluginContext, PluginI18n, PluginInstance} from '@mndw/sdk';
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
  readonly saved?: string | null;
  readonly i18n?: PluginI18n;
}

function createDemoContext(
  options: DemoContextOptions = {},
): {ctx: PluginContext; storageSet: ReturnType<typeof vi.fn>} {
  const storageSet = vi.fn().mockResolvedValue(undefined);
  const fixture = createTestPluginContext({
    instanceId: 'demo-1',
    i18n: options.i18n ?? createTestI18n(enCatalog),
  });

  fixtures.push(fixture);

  const ctx = withOverrides(fixture.context, {
    device: {...fixture.context.device,
      info: {...fixture.context.device.info, deviceName: 'Router', vendor: 'Keenetic'}},
    storage: {...fixture.context.storage, instance: {
      ...fixture.context.storage.instance,
      get: vi.fn().mockResolvedValue(options.saved ?? null),
      set: storageSet,
    }},
  });

  return {ctx, storageSet};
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
    i18n.setLocale('ru', {
      'instance-id': 'Экземпляр RU',
      'device': 'Устройство RU',
      'vendor': 'Производитель RU',
      'count': 'Счётчик RU: {count}',
      'save': 'Сохранить RU',
    });

    expect(host.querySelector('#demo-page-save')).toBe(save);
    expect(save?.textContent).toBe('Сохранить RU');
    expect(device?.textContent).toContain('Устройство RU');
  });
});
