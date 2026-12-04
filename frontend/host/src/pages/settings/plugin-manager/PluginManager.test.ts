// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve as resolvePath} from 'node:path';
import {defineMndwUi} from '@mndw/ui';
import {type Mocked, afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, unmount} from 'svelte';

import {decodeMgmtList} from '../../../runtime/mgmt-list-schema.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {type MgmtClient, MgmtError, type UploadResult} from '../../../services/mgmt-client.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {toast} from '../../../services/toast/toast.svelte.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import PluginManager from './PluginManager.svelte';

const {services, context, setLocale} = createTestLocaleController();
const pluginRegistry = services.registry;

const emptyBackend = {routes: {}};

function plugin(overrides: Partial<PluginListEntry> = {}): PluginListEntry {
  return {
    type: 'widget',
    name: 'network-tools',
    version: '1.0.0',
    label: 'Network Tools',
    entry: 'index.js',
    source: 'upload',
    approval: 'approved',
    enabled: true,
    size: {w: 4, h: 3},
    backend: emptyBackend,
    ...overrides,
  } as PluginListEntry;
}

function clientWith(items: PluginListEntry[]): Mocked<MgmtClient> {
  return {
    listPlugins: vi.fn().mockResolvedValue(items),
    uploadPlugin: vi.fn(),
    approvePlugin: vi.fn().mockResolvedValue(items[0]),
    enablePlugin: vi.fn().mockResolvedValue(items[0]),
    disablePlugin: vi.fn().mockResolvedValue(items[0]),
    setPluginCapability: vi.fn().mockResolvedValue(items[0]),
    denyPlugin: vi.fn().mockResolvedValue(undefined),
    deletePlugin: vi.fn().mockResolvedValue(undefined),
    restartPlugin: vi.fn().mockResolvedValue(undefined),
    getRuntime: vi.fn().mockResolvedValue({
      maxConcurrentExecTotal: 8,
      maxConcurrentExecPerPlugin: 4,
      maxSupervisedServices: 8,
      currentExec: 0,
      reservedServices: 0,
      supportedServiceProtocols: [1],
    }),
    getDeviceHardware: vi.fn().mockResolvedValue({
      switchports: {list: [], layout: [], hasPortStats: false},
      usbPortCount: 0,
    }),
    getPalette: vi.fn().mockResolvedValue(null),
    putPalette: vi.fn().mockResolvedValue(undefined),
    deletePalette: vi.fn().mockResolvedValue(undefined),
    getTelemetry: vi.fn().mockResolvedValue({enabled: false}),
    setTelemetry: vi.fn().mockResolvedValue(undefined),
  } as Mocked<MgmtClient>;
}

async function mountManager(
  client: Mocked<MgmtClient>,
  capabilities: {capabilityVisible?: boolean; capabilityAvailable?: boolean} = {},
): Promise<{component: ReturnType<typeof mount>; target: HTMLElement}> {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(PluginManager, {target, context, props: {client, ...capabilities}});

  await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));
  flushSync();

  return {component, target};
}

function dropPlugin(target: HTMLElement): void {
  const dataTransfer = new DataTransfer();

  dataTransfer.items.add(new File(['plugin'], 'plugin.zip', {type: 'application/zip'}));

  const event = new DragEvent('drop', {bubbles: true});

  Object.defineProperty(event, 'dataTransfer', {value: dataTransfer});
  target.querySelector<HTMLElement>('.mndw-upload__zone')?.dispatchEvent(event);
}

function deferred<T>(): {promise: Promise<T>; resolve: (value: T) => void} {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });

  return {
    promise,
    resolve(value: T): void {
      resolve?.(value);
    },
  };
}

describe('PluginManager', () => {
  beforeAll(() => {
    defineMndwUi();
  });

  afterEach(() => {
    document.body.innerHTML = '';
    toast.clear();
  });

  it('uses a Settings subsection heading hierarchy', async () => {
    const {component, target} = await mountManager(clientWith([plugin()]));

    expect(target.querySelector('.mndw-plugin-manager h2')?.textContent).toBe('Plugin manager');
    expect(target.querySelector('.mndw-plugin-manager h1')).toBeNull();

    void unmount(component);
  });

  it('updates manager labels after a locale commit', async () => {
    const {component, target} = await mountManager(clientWith([plugin()]));

    try {
      expect(target.querySelector('.mndw-plugin-manager h2')?.textContent).toBe('Plugin manager');

      await setLocale('ru');
      flushSync();

      expect(target.querySelector('.mndw-plugin-manager h2')?.textContent).toBe('Менеджер плагинов');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('loads plugins and partitions pending approvals from installed plugins', async () => {
    const client = clientWith([
      plugin(),
      plugin({name: 'needs-review', label: 'Needs Review', approval: 'pending', enabled: false}),
    ]);
    const {component, target} = await mountManager(client);

    expect(target.querySelector('.mndw-pending')?.textContent).toContain('Needs Review');
    expect(target.querySelector('.mndw-installed')?.textContent).toContain('Network Tools');
    expect(target.querySelector('.mndw-installed')?.textContent).not.toContain('Needs Review');

    void unmount(component);
  });

  it('names what a host-incompatible plugin lacks instead of listing supported protocols', async () => {
    const listJson = JSON.parse(
      readFileSync(resolvePath(process.cwd(), 'src/runtime/fixtures/mgmt/list.json'), 'utf8'),
    ) as unknown;
    const eta = decodeMgmtList(listJson).find((item) => item.name === 'eta-hosted');

    expect(eta?.runtime?.missing).toHaveLength(2);

    const {component, target} = await mountManager(clientWith([eta as PluginListEntry]));
    const lines = [...target.querySelectorAll('.mndw-plugin-diagnostics__item span')].map((line) =>
      line.textContent?.replace(/\s+/g, ' ').trim()
    );

    expect(lines).toContain('dns: requires version 1, this mndw does not provide it');
    expect(lines).toContain('process: requires version 2, this mndw has 1');
    expect(target.textContent).not.toContain('Supported service protocols:');

    try {
      await setLocale('ru');
      flushSync();

      expect(target.querySelector('.mndw-plugin-diagnostics__item')?.textContent).toContain(
        'dns: нужна версия 1, в этой версии mndw такого сервиса нет',
      );
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('reads a missing host API entry as the host version', async () => {
    const {component, target} = await mountManager(clientWith([
      plugin({
        runtime: {
          state: 'stopped',
          restartCount: 0,
          consecutiveFailures: 0,
          compatible: false,
          missing: [{name: 'hostApi', required: 2, supported: 1}],
        },
      }),
    ]));
    const item = target.querySelector('.mndw-plugin-diagnostics__item');

    expect(item?.textContent).toContain('Plugin host version: requires 2, this mndw has 1');
    expect(item?.textContent).not.toContain('hostApi');

    void unmount(component);
  });

  it('keeps the supported protocols line for a plugin that lacks no host service', async () => {
    const {component, target} = await mountManager(clientWith([
      plugin({
        runtime: {
          state: 'stopped',
          restartCount: 0,
          consecutiveFailures: 0,
          requiredProtocol: 9,
          compatible: false,
          supportedProtocols: [1],
        },
      }),
    ]));

    expect(target.querySelector('.mndw-plugin-diagnostics__item')?.textContent?.replace(/\s+/g, ' ')).toContain(
      'Supported service protocols: 1',
    );

    void unmount(component);
  });

  it('does not render pending approvals when none are pending', async () => {
    const {component, target} = await mountManager(clientWith([plugin()]));

    expect(target.querySelector('.mndw-pending')).toBeNull();
    expect(target.querySelector('.mndw-installed')).not.toBeNull();

    void unmount(component);
  });

  it('shows reload after remount when runtime still has an older approved plugin version', async () => {
    const name = 'plugin-manager-remount';
    const runtimeEntry = plugin({name, version: '1.0.0'});

    pluginRegistry.register({
      entry: runtimeEntry,
      module: {createInstance: () => ({unmount: () => {}})},
    });

    try {
      const client = clientWith([plugin({name, version: '1.0.0'})]);
      const first = await mountManager(client);

      expect(first.target.querySelector('.mndw-reload')).toBeNull();
      await unmount(first.component);

      client.listPlugins.mockResolvedValue([plugin({name, version: '2.0.0'})]);

      const second = await mountManager(client);

      await vi.waitFor(() => expect(second.target.querySelector('.mndw-reload')).not.toBeNull());

      await unmount(second.component);
    } finally {
      pluginRegistry.remove(name);
    }
  });

  it('calls injected upload client with its receiver bound', async () => {
    const client = clientWith([plugin()]);

    client.uploadPlugin = vi.fn(function(this: MgmtClient, _file: File): Promise<UploadResult> {
      return this.listPlugins().then(() => ({status: 'installed', entry: plugin()}));
    });

    const {component, target} = await mountManager(client);

    dropPlugin(target);
    await vi.waitFor(() => expect(toast.toasts[0]?.message).toContain('Installed'));
    expect(target.querySelector('.mndw-upload__success')).toBeNull();

    expect(client.uploadPlugin.mock.calls).toHaveLength(1);

    void unmount(component);
  });

  it('keeps newer plugins when an older list request resolves last', async () => {
    const initial = deferred<PluginListEntry[]>();
    const refreshed = deferred<PluginListEntry[]>();
    const client = clientWith([]);

    client.listPlugins
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(refreshed.promise);
    client.uploadPlugin.mockResolvedValue({status: 'installed', entry: plugin()});

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(PluginManager, {target, context, props: {client}});

    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));

    dropPlugin(target);
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(2));
    refreshed.resolve([plugin({label: 'Newest Plugin'})]);
    await vi.waitFor(() => expect(target.textContent).toContain('Newest Plugin'));
    initial.resolve([plugin({label: 'Older Plugin'})]);
    await Promise.resolve();
    flushSync();

    expect(target.textContent).toContain('Newest Plugin');
    expect(target.textContent).not.toContain('Older Plugin');

    void unmount(component);
  });

  it('disables a plugin and refreshes the list without offering reload', async () => {
    const client = clientWith([plugin()]);
    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();

    target.querySelector<HTMLButtonElement>('.mndw-installed__toggle')?.click();
    await vi.waitFor(() => expect(client.disablePlugin.mock.calls).toContainEqual(['network-tools']));
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));

    expect(target.querySelector('.mndw-reload')).toBeNull();

    void unmount(component);
  });

  it('keeps only the active plugin row busy while another row remains interactive', async () => {
    const disabled = deferred<PluginListEntry>();
    const disablePlugin = vi.fn().mockReturnValue(disabled.promise);
    const approved = deferred<PluginListEntry>();
    const approvePlugin = vi.fn().mockReturnValue(approved.promise);
    const client = clientWith([
      plugin(),
      plugin({name: 'needs-review', label: 'Needs Review', approval: 'pending', enabled: false}),
    ]);

    client.disablePlugin = disablePlugin;
    client.approvePlugin = approvePlugin;

    const {component, target} = await mountManager(client);
    const toggle = target.querySelector<HTMLButtonElement>('.mndw-installed__toggle');

    toggle?.click();
    await vi.waitFor(() => expect(disablePlugin).toHaveBeenCalledWith('network-tools'));
    expect(toggle?.disabled).toBe(true);

    const approve = target.querySelector<HTMLButtonElement>('.mndw-pending__approve');

    approve?.click();
    await vi.waitFor(() => expect(approvePlugin).toHaveBeenCalledWith('needs-review'));

    expect(toggle?.disabled).toBe(true);

    disabled.resolve(plugin({enabled: false}));
    approved.resolve(plugin({name: 'needs-review', approval: 'approved', enabled: true}));
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(3));
    await vi.waitFor(() => expect(toggle?.disabled).toBe(false));

    void unmount(component);
  });

  it('refreshes after a failed mutation and shows its error on matching row', async () => {
    const client = clientWith([plugin()]);

    client.disablePlugin.mockRejectedValue(new Error('Disable failed'));

    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();

    target.querySelector<HTMLButtonElement>('.mndw-installed__toggle')?.click();
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));

    expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain('Disable failed');
    expect(target.querySelector('.mndw-reload')).toBeNull();

    void unmount(component);
  });

  it('offers Retry after a refresh failure and clears the alert when recovered', async () => {
    const client = clientWith([plugin()]);
    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear()
      .mockRejectedValueOnce(new Error('private refresh detail'))
      .mockResolvedValueOnce([plugin({enabled: false})]);

    target.querySelector<HTMLButtonElement>('.mndw-installed__toggle')?.click();

    await vi.waitFor(() =>
      expect(target.querySelector('[role="alert"]')?.textContent).toContain('private refresh detail')
    );

    const alert = target.querySelector('[role="alert"]');
    const retry = [...(alert?.querySelectorAll('mndw-button') ?? [])].find((button) => {
      return button.textContent?.trim() === 'Retry';
    });

    expect(retry).toBeDefined();
    retry?.click();
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(2));
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).toBeNull());

    void unmount(component);
  });

  it('does not poll after maintenance rejection and clears its notice when retried', async () => {
    const retry = deferred<PluginListEntry>();
    const client = clientWith([plugin()]);

    client.disablePlugin
      .mockRejectedValueOnce(new MgmtError('busy', 'BACKEND_MAINTENANCE'))
      .mockReturnValueOnce(retry.promise);

    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();
    target.querySelector<HTMLButtonElement>('.mndw-installed__toggle')?.click();

    await vi.waitFor(() => expect(target.textContent).toContain('another maintenance operation'));
    expect(client.listPlugins.mock.calls).toHaveLength(0);

    target.querySelector<HTMLButtonElement>('.mndw-installed__toggle')?.click();
    await vi.waitFor(() => expect(client.disablePlugin.mock.calls).toHaveLength(2));
    expect(target.textContent).not.toContain('another maintenance operation');

    retry.resolve(plugin({enabled: false}));
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));

    void unmount(component);
  });

  it('keeps a finishing notice until refreshed state reaches its predicate', async () => {
    const client = clientWith([plugin()]);

    client.disablePlugin.mockRejectedValue(new TypeError('network error'));

    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();
    target.querySelector<HTMLButtonElement>('.mndw-installed__toggle')?.click();
    await vi.waitFor(() => expect(target.textContent).toContain('still finishing'), {timeout: 4000});

    const toggle = target.querySelector<HTMLButtonElement>('.mndw-installed__toggle');

    expect(toggle?.disabled).toBe(false);
    target.querySelector<HTMLButtonElement>('.mndw-installed__refresh')?.click();
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(4));
    expect(target.textContent).toContain('still finishing');

    client.listPlugins.mockResolvedValue([plugin({enabled: false})]);
    target.querySelector<HTMLButtonElement>('.mndw-installed__refresh')?.click();
    await vi.waitFor(() => expect(target.textContent).not.toContain('still finishing'));

    void unmount(component);
  });

  it('changes a capability, refreshes without offering a reload, and keeps grant state authoritative', async () => {
    const initial = plugin({capabilities: ['persistent-rci-session:write']});
    const granted = plugin({
      capabilities: ['persistent-rci-session:write'],
      capabilityGrants: {'persistent-rci-session:write': true},
    });
    const client = clientWith([initial]);

    client.setPluginCapability.mockResolvedValue(granted);

    const {component, target} = await mountManager(client, {
      capabilityVisible: true,
      capabilityAvailable: true,
    });

    client.listPlugins.mockClear();
    target.querySelector<HTMLElement>('.mndw-installed__capability-switch mndw-switch')?.click();
    await vi.waitFor(() =>
      expect(client.setPluginCapability.mock.calls).toContainEqual([
        'network-tools',
        'persistent-rci-session:write',
        true,
      ])
    );
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));

    expect(target.querySelector('.mndw-reload')).toBeNull();

    void unmount(component);
  });

  it('shows socket-start error while refreshed capability grant remains checked', async () => {
    const initial = plugin({capabilities: ['persistent-rci-session:write']});
    const granted = plugin({
      capabilities: ['persistent-rci-session:write'],
      capabilityGrants: {'persistent-rci-session:write': true},
    });
    const client = clientWith([initial]);

    client.setPluginCapability.mockRejectedValue(new MgmtError('socket down', 'RCI_SOCKET_START_FAILED'));
    client.listPlugins.mockResolvedValueOnce([initial]).mockResolvedValueOnce([granted]);

    const {component, target} = await mountManager(client, {
      capabilityVisible: true,
      capabilityAvailable: true,
    });

    client.listPlugins.mockClear();
    target.querySelector<HTMLElement>('.mndw-installed__capability-switch mndw-switch')?.click();
    await vi.waitFor(() =>
      expect(client.setPluginCapability.mock.calls).toContainEqual([
        'network-tools',
        'persistent-rci-session:write',
        true,
      ])
    );
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));
    await vi.waitFor(() =>
      expect(target.querySelector('.mndw-installed__item > .mndw-alert--danger')?.textContent).toContain(
        hostT('errors.rci-socket-start-failed'),
      )
    );

    const control = target.querySelector<HTMLElement & {checked: boolean}>(
      '.mndw-installed__capability-switch mndw-switch',
    );

    expect(control?.checked).toBe(true);
    expect(target.querySelector('.mndw-reload')).toBeNull();

    void unmount(component);
  });

  it('approves a plugin and refreshes without offering reload', async () => {
    const client = clientWith([plugin({approval: 'pending', enabled: false})]);
    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();

    target.querySelector<HTMLButtonElement>('.mndw-pending__approve')?.click();
    await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toContainEqual(['network-tools']));
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));

    expect(target.querySelector('.mndw-reload')).toBeNull();

    void unmount(component);
  });

  it('shows failed approval on pending row after refreshing', async () => {
    const client = clientWith([plugin({approval: 'pending', enabled: false})]);

    client.approvePlugin.mockRejectedValue(new Error('Approval failed'));

    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();

    target.querySelector<HTMLButtonElement>('.mndw-pending__approve')?.click();
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));

    expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain('Approval failed');
    expect(target.querySelector('.mndw-reload')).toBeNull();

    void unmount(component);
  });

  it('confirms denial, refreshes, and does not offer reload', async () => {
    const client = clientWith([plugin({approval: 'pending', enabled: false})]);
    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();

    target.querySelector<HTMLButtonElement>('.mndw-pending__deny')?.click();
    flushSync();
    expect(target.querySelector('.mndw-pending__confirm')).not.toBeNull();
    target.querySelector<HTMLButtonElement>('.mndw-pending__confirm')?.click();
    await vi.waitFor(() => expect(client.denyPlugin.mock.calls).toContainEqual(['network-tools']));
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));

    expect(target.querySelector('.mndw-reload')).toBeNull();

    void unmount(component);
  });
});
