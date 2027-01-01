// @vitest-environment happy-dom
import {
  type ClientAccessOptionsInput,
  type ClientApplyResult,
  type ClientSettings,
  ClientWriteError,
  type PluginClients,
  type PluginContext,
  type PolicySnapshot,
} from '@mndw/sdk';
import {type TestPluginContext, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {nextTick} from 'vue';
import enCatalog from '../../i18n/en.json';
import ruCatalog from '../../i18n/ru.json';
import type {ClientRecord} from './clients.js';
import {type ClientSettingsDialogOptions, openClientSettingsDialog} from './open-client-settings.js';

const MAC = '02:7d:4a:91:c3:43';

let fixture: TestPluginContext | undefined;

type MndwInputHost = HTMLElement & {value: string};

function client(): ClientRecord {
  return {
    mac: MAC,
    displayName: 'Client A',
    hostname: 'client-a',
    ip: '192.168.1.46',
    link: 'up',
    active: true,
    connectionType: 'unknown',
    connection: null,
    uptime: null,
    lastSeen: null,
    traffic: null,
    remembered: null,
  };
}

function settings(overrides: Partial<ClientSettings> = {}): ClientSettings {
  return {
    mac: MAC,
    name: 'Client A',
    fixedIp: null,
    lanNetworks: [],
    wifi: null,
    access: {kind: 'permit'},
    storedSchedule: null,
    priority: 6,
    speedLimit: {kind: 'none'},
    schedules: [],
    policyIds: ['Policy0'],
    readAt: 1,
    ...overrides,
  };
}

function mountFixture(apply?: () => ClientApplyResult | Promise<ClientApplyResult>): {
  ctx: PluginContext;
  clients: PluginClients;
} {
  fixture = createTestPluginContext({
    device: {
      domain: {
        clients: {
          settings: () => settings(),
          ...(apply === undefined ? {} : {apply}),
        },
      },
    },
  });

  const source = {...(fixture.clients?.source as PluginClients)} as Record<string, unknown>;

  Reflect.deleteProperty(source, 'priorities');

  return {
    ctx: fixture.context,
    clients: source as unknown as PluginClients,
  };
}

function policySnapshot(overrides: Partial<PolicySnapshot> = {}): PolicySnapshot {
  return {
    policies: [{id: 'Policy0', label: 'Work', multipath: false, auto: false, members: [], hasRateLimit: false}],
    connections: null,
    hosts: [],
    segments: [],
    defaultPolicy: null,
    issues: [],
    writable: true,
    readAt: 1,
    configChecksum: null,
    ...overrides,
  };
}

function options(ctx: PluginContext, clients: PluginClients, overrides: Partial<ClientSettingsDialogOptions> = {}) {
  return {
    ctx,
    options: {
      clients,
      client: client(),
      translator: createTestI18n(enCatalog),
      ...overrides,
    },
  };
}

async function settle(): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    await Promise.resolve();
    await nextTick();

    const layer = fixture?.overlay.layers.at(-1);
    const elements = layer === undefined
      ? []
      : [...layer.contentElement.querySelectorAll<HTMLElement & {updateComplete?: Promise<unknown>}>('*')];

    await Promise.all(
      elements
        .map((element) => element.updateComplete)
        .filter((value): value is Promise<unknown> => value !== undefined),
    );
  }
}

afterEach(() => {
  fixture?.unmount();

  fixture = undefined;
});

describe('openClientSettingsDialog', () => {
  it('opens a modal with the accepted title and the host default outside-click behavior, and returns void', () => {
    const {ctx, clients} = mountFixture();
    const {options: dialogOptions} = options(ctx, clients);

    expect(openClientSettingsDialog(ctx, dialogOptions)).toBeUndefined();

    const layer = fixture?.overlay.layers[0];

    expect(layer?.options).toMatchObject({
      kind: 'modal',
      title: 'Client settings',
      width: 420,
    });
    expect(layer?.options.closeOnOutsideClick).toBeUndefined();
    expect(layer?.contentElement.querySelector('.client-settings')).not.toBeNull();
  });

  it('uses the Russian title', () => {
    const {ctx, clients} = mountFixture();
    const {options: dialogOptions} = options(ctx, clients, {translator: createTestI18n(ruCatalog, 'ru')});

    openClientSettingsDialog(ctx, dialogOptions);

    expect(fixture?.overlay.layers[0]?.options.title).toBe('Настройки клиента');
  });

  it('unmounts the app in the layer cleanup and reports closing', async () => {
    const {ctx, clients} = mountFixture();
    const onClosed = vi.fn();
    const {options: dialogOptions} = options(ctx, clients, {onClosed});

    openClientSettingsDialog(ctx, dialogOptions);
    await settle();

    const layer = fixture?.overlay.layers[0];

    layer?.cancel();

    await layer?.closed;
    expect(layer?.contentElement.querySelector('.client-settings')).toBeNull();
    expect(onClosed).toHaveBeenCalledOnce();
  });

  it('closes through Cancel and calls onClosed', async () => {
    const {ctx, clients} = mountFixture();
    const onClosed = vi.fn();
    const {options: dialogOptions} = options(ctx, clients, {onClosed});

    openClientSettingsDialog(ctx, dialogOptions);
    await settle();

    const layer = fixture?.overlay.layers[0];
    const cancel = [...(layer?.contentElement.querySelectorAll<HTMLElement>('mndw-button') ?? [])]
      .find((button) => button.textContent?.trim() === 'Cancel');

    cancel?.click();
    await layer?.closed;

    expect(layer?.closeEvent).toEqual({reason: 'action', result: undefined});
    expect(onClosed).toHaveBeenCalledOnce();
  });

  it('shows the saved toast and closes after a confirmed write', async () => {
    const {ctx, clients} = mountFixture(() => ({
      kind: 'written',
      settings: settings({name: 'Client B'}),
      unconfirmed: [],
    }));

    openClientSettingsDialog(ctx, options(ctx, clients).options);
    await settle();

    const layer = fixture?.overlay.layers[0];
    const input = layer?.contentElement.querySelector<MndwInputHost>('mndw-input');

    if (input === null || input === undefined) {
      throw new Error('no name input');
    }

    input.value = 'Client B';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    await settle();

    const save = [...(layer?.contentElement.querySelectorAll<HTMLElement>('mndw-button') ?? [])]
      .find((button) => button.textContent?.trim() === 'Save');

    save?.click();
    await layer?.closed;

    expect(fixture?.toastCalls).toEqual([
      expect.objectContaining({type: 'success', message: 'Settings saved.'}),
    ]);
    expect(layer?.closeEvent).toEqual({reason: 'action', result: undefined});
  });

  it('passes the host policies to the dialog', async () => {
    const policies = policySnapshot({
      issues: [{section: 'hosts', path: 'show sc ip hotspot host', index: 0}],
    });
    const seen: (ClientAccessOptionsInput | undefined)[] = [];

    fixture = createTestPluginContext({
      device: {
        domain: {
          policies: {snapshot: policies},
          clients: {
            settings: () => settings(),
            accessOptions: (_value, input) => {
              seen.push(input);

              const blocked = input?.policies?.issues.some((issue) => issue.section === 'hosts') === true;

              return [{access: {kind: 'permit'}, label: {kind: 'default'}, disabled: blocked}];
            },
          },
        },
      },
    });

    openClientSettingsDialog(
      fixture.context,
      options(fixture.context, fixture.clients?.source as PluginClients).options,
    );
    await settle();

    const layer = fixture.overlay.layers.at(-1);
    const select = layer?.contentElement.querySelector<HTMLElement & {disabled: boolean}>('mndw-select');

    expect(seen.at(-1)).toEqual({policies, segmentPolicyLabel: null});
    expect(select?.disabled).toBe(true);
    expect(layer?.contentElement.textContent).toContain(
      'The device stores this client\'s access in a form this page does not support.',
    );
  });

  it('shows the accepted warning toast for NOT_SAVED after the dialog closed', async () => {
    let rejectApply: (reason: unknown) => void = () => {};
    const pending = new Promise<ClientApplyResult>((_resolve, reject) => {
      rejectApply = reject;
    });
    const {ctx, clients} = mountFixture(() => pending);

    openClientSettingsDialog(ctx, options(ctx, clients).options);
    await settle();

    const layer = fixture?.overlay.layers[0];
    const input = layer?.contentElement.querySelector<MndwInputHost>('mndw-input');

    if (input === null || input === undefined) {
      throw new Error('no name input');
    }

    input.value = 'Client B';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    await settle();

    const save = [...(layer?.contentElement.querySelectorAll<HTMLElement>('mndw-button') ?? [])]
      .find((button) => button.textContent?.trim() === 'Save');

    save?.click();
    await settle();
    layer?.cancel();
    await layer?.closed;
    rejectApply(new ClientWriteError('NOT_SAVED', 'not saved', {settings: settings({name: 'Client B'})}));
    await settle();

    expect(fixture?.toastCalls).toEqual([
      expect.objectContaining({
        type: 'warning',
        message: 'The changes work now but are not saved and will be lost when the device restarts.',
      }),
    ]);
  });
});
