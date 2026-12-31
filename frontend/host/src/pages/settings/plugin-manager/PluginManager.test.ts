// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {resolve as resolvePath} from 'node:path';
import {type MndwAccordionItem, type MndwSpinner, defineMndwUi} from '@mndw/ui';
import {type Mocked, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {flushSync, mount, tick, unmount} from 'svelte';
import {SvelteMap} from 'svelte/reactivity';

import type {RefusedPlugin} from '../../../runtime/mgmt-list-schema.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {applyPluginListSnapshot} from '../../../runtime/plugin-load-state.svelte.js';
import {FALLBACK_DEVICE_INFO, PLUGIN_STORAGE_PREFIX} from '../../../constants.js';
import {type MgmtClient, MgmtError, type RuntimeLimits, type UploadResult} from '../../../services/mgmt-client.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {decodeRepositoryCatalog, decodeRepositoryStatus} from '../../../services/repository-schema.js';
import {createTestLocaleController} from '../../../testing/test-locale.js';
import {UPDATE_DIGEST, withPendingUpdate} from '../../../testing/plugin-update.js';
import {syncPlugins} from '../../../runtime/plugin-loader.js';
import {appState} from '../../../state/app.svelte.js';
import OverlayHost from '../../../components/overlay/OverlayHost.svelte';
import PluginManager from './PluginManager.svelte';

// The real loader keeps working; only a test that needs the "reload required" answer overrides it for one call.
vi.mock('../../../runtime/plugin-loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../runtime/plugin-loader.js')>();

  return {...actual, syncPlugins: vi.fn(actual.syncPlugins)};
});

const {services, context, setLocale} = createTestLocaleController();
const toast = services.toast;
const pluginRegistry = services.registry;

const emptyBackend = {routes: {}};

function readFixture(name: string): unknown {
  return JSON.parse(readFileSync(resolvePath(process.cwd(), 'src/runtime/fixtures/mgmt', name), 'utf8')) as unknown;
}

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

const emptyCatalog = decodeRepositoryCatalog(readFixture('repository-catalog-empty.json'));
const repositoryStatus = decodeRepositoryStatus(readFixture('repository-status.json'));
const catalogFixture = decodeRepositoryCatalog(readFixture('repository-catalog.json'));

function clientWith(items: PluginListEntry[], refused: RefusedPlugin[] = []): Mocked<MgmtClient> {
  const client = {
    listPlugins: vi.fn().mockResolvedValue(items),
    listPluginsWithRefused: vi.fn(),
    uploadPlugin: vi.fn(),
    refreshRepository: vi.fn().mockResolvedValue(repositoryStatus),
    getRepository: vi.fn().mockResolvedValue(repositoryStatus),
    setRepositorySettings: vi.fn().mockResolvedValue(repositoryStatus),
    getRepositoryCatalog: vi.fn().mockResolvedValue(emptyCatalog),
    installFromRepository: vi.fn(),
    approvePlugin: vi.fn().mockResolvedValue(items[0]),
    enablePlugin: vi.fn().mockResolvedValue(items[0]),
    disablePlugin: vi.fn().mockResolvedValue(items[0]),
    setPluginCapability: vi.fn().mockResolvedValue(items[0]),
    denyPlugin: vi.fn().mockResolvedValue(undefined),
    getDeletePackages: vi.fn().mockResolvedValue([]),
    deletePlugin: vi.fn().mockResolvedValue({cleanup: 'none', dataKept: false, packages: []}),
    restartPlugin: vi.fn().mockResolvedValue(undefined),
    getRuntime: vi.fn().mockResolvedValue({
      maxConcurrentExecTotal: 8,
      maxConcurrentExecPerPlugin: 4,
      maxSupervisedServices: 8,
      currentExec: 0,
      reservedServices: 0,
      supportedServiceProtocols: [1],
      maxUploadBytes: 10 * 1024 * 1024,
      opkgTimeoutMs: 180_000,
    }),
    getDeviceHardware: vi.fn().mockResolvedValue({
      switchports: {list: [], layout: [], hasPortStats: false},
      usbPortCount: 0,
    }),
    getPalette: vi.fn().mockResolvedValue(null),
    putPalette: vi.fn().mockResolvedValue(undefined),
    deletePalette: vi.fn().mockResolvedValue(undefined),
    getMenu: vi.fn().mockResolvedValue(null),
    putMenu: vi.fn().mockResolvedValue(undefined),
    deleteMenu: vi.fn().mockResolvedValue(undefined),
    getMenuIcons: vi.fn().mockResolvedValue([]),
    uploadMenuIcon: vi.fn(),
    deleteMenuIcon: vi.fn().mockResolvedValue(undefined),
    getTelemetry: vi.fn().mockResolvedValue({enabled: false}),
    setTelemetry: vi.fn().mockResolvedValue(undefined),
    getHistoryStorage: vi.fn(),
    setHistoryLimit: vi.fn().mockResolvedValue(undefined),
    deletePluginHistory: vi.fn().mockResolvedValue({historyKept: false}),
    getPluginStorageStatus: vi.fn().mockResolvedValue({filled: true}),
    importPluginStorage: vi.fn(),
    readPluginStorage: vi.fn(),
    patchPluginStorage: vi.fn(),
  } as Mocked<MgmtClient>;

  // The manager reads the list through this method; the plugins come from `listPlugins`, so a test that changes them
  // there still sees the change here.
  client.listPluginsWithRefused.mockImplementation(async () => {
    return {plugins: await client.listPlugins(), refused};
  });

  return client;
}

async function mountManager(
  client: Mocked<MgmtClient>,
  capabilities: {capabilityVisible?: boolean; capabilityAvailable?: boolean; controllerSupport?: 'invalid'} = {},
): Promise<{component: ReturnType<typeof mount>; target: HTMLElement}> {
  const target = document.createElement('div');

  document.body.appendChild(target);

  const component = mount(PluginManager, {target, context, props: {client, ...capabilities}});

  // The check that runs on opening reads the list once more when it ends, so the first read is not the only one.
  await vi.waitFor(() => expect(client.listPlugins.mock.calls.length).toBeGreaterThan(0));
  flushSync();

  return {component, target};
}

const zipFile = (): File => new File(['plugin'], 'plugin.zip', {type: 'application/zip'});

/** Chooses a file the way the browser's file dialog hands it over to the page. */
function chooseZip(target: HTMLElement, file: File = zipFile()): void {
  const input = target.querySelector<HTMLInputElement>('.mndw-upload input[type="file"]');

  if (input === null) {
    throw new Error('file input is missing');
  }

  Object.defineProperty(input, 'files', {configurable: true, value: [file]});
  input.dispatchEvent(new Event('change', {bubbles: true}));
}

/** What the page shows for the file: its progress line or its error line. */
const uploadLine = (target: HTMLElement): HTMLElement | null =>
  target.querySelector<HTMLElement>('.mndw-upload__status, .mndw-upload__error');

async function expandRows(target: HTMLElement): Promise<void> {
  for (const row of target.querySelectorAll<MndwAccordionItem>('[data-plugin]')) {
    await row.updateComplete;
    row.shadowRoot?.querySelector<HTMLButtonElement>('[part="trigger"]')?.click();
  }

  flushSync();
}

const nextFrame = (): Promise<void> => new Promise((resolve) => requestAnimationFrame(() => resolve()));

/** Presses "Add plugin" on the page and waits for the dialog with the catalog. */
async function openAddDialog(target: HTMLElement): Promise<HTMLElement> {
  target.querySelector<HTMLElement>('.mndw-plugin-manager__add')?.click();

  await vi.waitFor(() => expect(document.querySelector('.mndw-add')).not.toBeNull());
  // The focus trap takes the dialog a frame after it opens.
  await nextFrame();
  await nextFrame();

  return document.querySelector<HTMLElement>('.mndw-add') as HTMLElement;
}

/** The dialog "Add plugin" is a layer of its own: it is not inside the page's target. */
const addDialog = (): HTMLElement | null => document.querySelector<HTMLElement>('.mndw-add');

/** Opens "Add plugin" and presses the install button of one catalog plugin. */
async function installFromAddDialog(target: HTMLElement, name: string): Promise<void> {
  const dialog = await openAddDialog(target);
  const install = (): HTMLElement | null =>
    dialog.querySelector<HTMLElement>(`[data-name="${name}"] .mndw-add__install`);

  await vi.waitFor(() => expect(install()).not.toBeNull());
  install()?.click();
}

/** Presses the Review button: the first one in the list, or the named plugin's. */
async function review(target: HTMLElement, name?: string): Promise<void> {
  const scope = name === undefined ? target : target.querySelector(`[data-plugin="${name}"]`);

  scope?.querySelector<HTMLElement>('.mndw-installed__review')?.click();

  await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).not.toBeNull());
  // The focus trap takes the dialog a frame after it opens.
  await nextFrame();
  await nextFrame();
}

/** Presses a button of the approval dialog that Review opened. */
function decideInDialog(decision: 'approve' | 'deny'): void {
  document.querySelector<HTMLElement>(`.mndw-approval__${decision}`)?.click();
}

/** Opens a row by its accordion trigger, as a press on the row does. */
async function expandRow(target: HTMLElement, name: string): Promise<void> {
  const row = target.querySelector<MndwAccordionItem>(`[data-plugin="${name}"]`);

  await row?.updateComplete;

  row?.shadowRoot?.querySelector<HTMLButtonElement>('[part="trigger"]')?.click();

  await tick();
  flushSync();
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

  // The approval dialog of every first install and every staged update opens in this host.
  let overlayHost: ReturnType<typeof mount> | undefined;

  beforeEach(() => {
    localStorage.clear();
    vi.spyOn(services.sharedStorage, 'fill').mockResolvedValue(undefined);

    const root = document.createElement('div');

    document.body.appendChild(root);

    overlayHost = mount(OverlayHost, {target: root, props: {runtime: services.overlayRuntime}});
  });

  afterEach(async () => {
    vi.restoreAllMocks();

    // A dialog left open by a test would hold every later one back.
    services.hostOverlay.closeAll();

    if (overlayHost !== undefined) {
      await unmount(overlayHost);
    }

    overlayHost = undefined;
    document.body.innerHTML = '';

    toast.clear();
    localStorage.clear();
  });

  it('uses a Settings subsection heading hierarchy', async () => {
    const {component, target} = await mountManager(clientWith([plugin()]));

    const headings = target.querySelectorAll('.mndw-plugin-manager h2');

    // The tab's own heading, shown like the ones of its neighbors: the only h2, and not hidden from sight.
    expect(headings).toHaveLength(1);
    expect(headings[0]?.textContent).toBe('Plugins');
    expect(headings[0]?.classList.contains('mndw-visually-hidden')).toBe(false);
    expect(target.querySelector('.mndw-plugin-manager h1')).toBeNull();

    void unmount(component);
  });

  it('keeps the Add plugin button and the upload line in one item of the tab grid, so an empty line adds no gap', async () => {
    const {component, target} = await mountManager(clientWith([plugin()]));
    const section = target.querySelector('.mndw-plugin-manager');
    const addLine = target.querySelector('.mndw-plugin-manager__add')?.parentElement;

    expect(addLine?.parentElement).toBe(section);
    expect(target.querySelector('.mndw-upload')?.parentElement).toBe(addLine);

    void unmount(component);
  });

  it('updates manager labels after a locale commit', async () => {
    const {component, target} = await mountManager(clientWith([plugin()]));

    try {
      expect(target.querySelector('.mndw-plugin-manager h2')?.textContent).toBe('Plugins');

      await setLocale('ru');
      flushSync();

      expect(target.querySelector('.mndw-plugin-manager h2')?.textContent).toBe('Плагины');
    } finally {
      await unmount(component);
      await setLocale('en');
    }
  });

  it('lists a plugin that waits for approval in the same list as the installed ones, and first', async () => {
    const client = clientWith([
      plugin(),
      plugin({name: 'needs-review', label: 'Needs Review', approval: 'pending', enabled: false}),
    ]);
    const {component, target} = await mountManager(client);
    const labels = Array.from(target.querySelectorAll('.mndw-installed__identity')).map((node) =>
      node.textContent?.trim()
    );

    expect(labels).toEqual(['Needs Review', 'Network Tools']);

    void unmount(component);
  });

  it('updates from the shared plugin list without another manager request', async () => {
    const client = clientWith([plugin()]);

    applyPluginListSnapshot([plugin()]);

    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();
    applyPluginListSnapshot([plugin({label: 'Updated in another tab'})]);
    flushSync();

    expect(target.querySelector('.mndw-installed')?.textContent).toContain('Updated in another tab');
    expect(client.listPlugins.mock.calls).toHaveLength(0);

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

    chooseZip(target);
    await vi.waitFor(() => expect(toast.toasts[0]?.message).toContain('Installed'));
    expect(target.querySelector('.mndw-upload__success')).toBeNull();

    expect(client.uploadPlugin.mock.calls).toHaveLength(1);

    void unmount(component);
  });

  it('keeps newer plugins when an older list request resolves last', async () => {
    const initial = deferred<PluginListEntry[]>();
    const refreshed = deferred<PluginListEntry[]>();
    const client = clientWith([]);

    // The check that runs when the manager opens would read the list too; this test is about two reads in flight.
    client.refreshRepository.mockReturnValue(new Promise(() => undefined));
    client.listPlugins
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(refreshed.promise);
    client.uploadPlugin.mockResolvedValue({status: 'installed', entry: plugin()});

    const target = document.createElement('div');

    document.body.appendChild(target);

    const component = mount(PluginManager, {target, context, props: {client}});

    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));

    chooseZip(target);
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

    target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__toggle')?.click();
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

    // The check that runs when the manager opens would add a list read; this test counts the mutations' reads.
    client.refreshRepository.mockReturnValue(new Promise(() => undefined));

    const {component, target} = await mountManager(client);
    const toggle = target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__toggle');

    toggle?.click();
    await vi.waitFor(() => expect(disablePlugin).toHaveBeenCalledWith('network-tools'));
    expect(toggle?.disabled).toBe(true);

    await review(target, 'needs-review');

    decideInDialog('approve');
    await vi.waitFor(() => expect(approvePlugin).toHaveBeenCalledWith('needs-review'));

    expect(toggle?.disabled).toBe(true);

    disabled.resolve(plugin({enabled: false}));
    approved.resolve(plugin({name: 'needs-review', approval: 'approved', enabled: true}));
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(4));
    await vi.waitFor(() => expect(toggle?.disabled).toBe(false));

    void unmount(component);
  });

  it('refreshes after a failed mutation and shows its error on matching row', async () => {
    const client = clientWith([plugin()]);

    client.disablePlugin.mockRejectedValue(new Error('Disable failed'));

    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();

    target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__toggle')?.click();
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

    target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__toggle')?.click();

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
    target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__toggle')?.click();

    await vi.waitFor(() => expect(target.textContent).toContain('another maintenance operation'));
    expect(client.listPlugins.mock.calls).toHaveLength(0);

    target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__toggle')?.click();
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
    target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__toggle')?.click();
    await vi.waitFor(() => expect(target.textContent).toContain('still finishing'), {timeout: 4000});

    const toggle = target.querySelector<HTMLElement & {disabled: boolean}>('.mndw-installed__toggle');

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

    const {component, target} = await mountManager(
      client,
      {
        capabilityVisible: true,
        capabilityAvailable: true,
      },
    );

    client.listPlugins.mockClear();
    await expandRows(target);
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

  it('passes a rejected controller token down to the rows of plugins that use persistent RCI', async () => {
    const client = clientWith([
      plugin({
        capabilities: ['persistent-rci-session:write'],
        review: {kind: 'service'},
        runtime: {state: 'ready', restartCount: 0, consecutiveFailures: 0},
      }),
    ]);
    const {component, target} = await mountManager(client, {capabilityVisible: true, controllerSupport: 'invalid'});

    expect(target.querySelector('.mndw-installed__status')?.textContent).toContain('controller token rejected');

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
    // The check that runs when the manager opens would take one of the two answers below.
    client.refreshRepository.mockReturnValue(new Promise(() => undefined));
    client.listPlugins.mockResolvedValueOnce([initial]).mockResolvedValueOnce([granted]);

    const {component, target} = await mountManager(
      client,
      {
        capabilityVisible: true,
        capabilityAvailable: true,
      },
    );

    client.listPlugins.mockClear();
    await expandRows(target);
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
      expect(target.querySelector('[data-plugin] [slot="status"] > .mndw-alert--danger')?.textContent).toContain(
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

  describe('a plugin without a backend that waits for its first approval', () => {
    const waiting = plugin({
      name: 'clock-face',
      label: 'Clock face',
      approval: 'pending',
      enabled: false,
      capabilities: ['events:wan'],
    });

    it('is listed as waiting with its capabilities, not as running, and nothing of it is loaded', async () => {
      const client = clientWith([plugin(), waiting]);
      const {component, target} = await mountManager(client);
      const row = (): Element | null => target.querySelector('[data-plugin="clock-face"]');

      expect(row()?.textContent).toContain('Clock face');
      expect(row()?.querySelector('.mndw-installed__status')?.textContent).toContain('Awaiting approval');
      expect(row()?.querySelector('.mndw-installed__toggle')).toBeNull();

      await review(target, 'clock-face');

      expect(document.querySelector('.mndw-approval')?.textContent).toContain('events:wan');
      expect(document.querySelector('.mndw-approval .mndw-cap__kind')).toBeNull();

      const listed = vi.mocked(syncPlugins).mock.calls.at(-1)?.[0] ?? [];

      expect(listed.find((entry) => entry.name === 'clock-face')).toMatchObject({approval: 'pending', enabled: false});
      expect(pluginRegistry.getAll().map((loaded) => loaded.entry.name)).not.toContain('clock-face');

      void unmount(component);
    });

    it('appears among the installed plugins without a reload once it is approved', async () => {
      const client = clientWith([plugin(), waiting]);
      const approved = {...waiting, approval: 'approved', enabled: true} as PluginListEntry;

      client.approvePlugin.mockImplementation(() => {
        client.listPlugins.mockResolvedValue([plugin(), approved]);

        return Promise.resolve(approved);
      });

      const {component, target} = await mountManager(client);

      await review(target, 'clock-face');
      decideInDialog('approve');
      await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toContainEqual(['clock-face']));
      await vi.waitFor(() =>
        expect(target.querySelector('[data-plugin="clock-face"] .mndw-installed__toggle')).not.toBeNull()
      );

      // The approved plugin is the same row, not a second one beside it.
      expect(target.querySelectorAll('[data-plugin="clock-face"]')).toHaveLength(1);
      expect(target.querySelector('.mndw-installed__review')).toBeNull();
      expect(target.querySelector('.mndw-reload')).toBeNull();
      expect(vi.mocked(syncPlugins).mock.calls.at(-1)?.[0].find((entry) => entry.name === 'clock-face'))
        .toMatchObject({approval: 'approved', enabled: true});

      void unmount(component);
    });

    it('leaves nothing behind when it is denied', async () => {
      const client = clientWith([plugin(), waiting]);

      client.denyPlugin.mockImplementation(() => {
        client.listPlugins.mockResolvedValue([plugin()]);

        return Promise.resolve();
      });

      const {component, target} = await mountManager(client);

      await review(target, 'clock-face');
      decideInDialog('deny');
      await vi.waitFor(() => expect(client.denyPlugin.mock.calls).toContainEqual(['clock-face']));
      await vi.waitFor(() => expect(target.querySelector('[data-plugin="clock-face"]')).toBeNull());

      expect(target.textContent).not.toContain('Clock face');

      void unmount(component);
    });
  });

  it('approves a plugin and refreshes without offering reload', async () => {
    const client = clientWith([plugin({approval: 'pending', enabled: false})]);
    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();

    await review(target);
    decideInDialog('approve');
    await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toContainEqual(['network-tools']));
    // One read before the request (the file is still the one shown) and one after it.
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(2));

    expect(target.querySelector('.mndw-reload')).toBeNull();

    void unmount(component);
  });

  it('shows failed approval on pending row after refreshing', async () => {
    const client = clientWith([plugin({approval: 'pending', enabled: false})]);

    client.approvePlugin.mockRejectedValue(new Error('Approval failed'));

    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();

    await review(target);
    decideInDialog('approve');
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(2));

    expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain('Approval failed');
    expect(target.querySelector('.mndw-reload')).toBeNull();

    void unmount(component);
  });

  it('confirms denial, refreshes, and does not offer reload', async () => {
    const client = clientWith([plugin({approval: 'pending', enabled: false})]);
    const {component, target} = await mountManager(client);

    client.listPlugins.mockClear();

    await review(target);
    decideInDialog('deny');
    await vi.waitFor(() => expect(client.denyPlugin.mock.calls).toContainEqual(['network-tools']));
    await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));

    expect(target.querySelector('.mndw-reload')).toBeNull();

    void unmount(component);
  });
  describe('an installed plugin the daemon refuses', () => {
    const refusedPlugin = (overrides: Partial<RefusedPlugin> = {}): RefusedPlugin => ({
      name: 'old-widget',
      version: '1.2.0',
      label: 'Old widget',
      source: 'upload',
      approval: 'approved',
      reason: {code: 'invalid', detail: 'manifest contains unknown field "Method"'},
      ...overrides,
    });

    // What the daemon answers to the next read of the list.
    const answerWith = (client: Mocked<MgmtClient>, plugins: PluginListEntry[], refused: RefusedPlugin[]): void => {
      client.listPlugins.mockResolvedValue(plugins);
      client.listPluginsWithRefused.mockResolvedValue({plugins, refused});
    };

    it('lists it with the reason, first among the plugins that run, and offers only Delete', async () => {
      const client = clientWith([plugin()], [refusedPlugin()]);
      const {component, target} = await mountManager(client);
      const row = target.querySelector('[data-plugin="old-widget"]');

      expect(row?.textContent).toContain('Old widget');
      expect(row?.textContent).toContain(hostT('settings.plugin-manager.refused-reason-invalid'));
      expect(target.querySelector('.mndw-installed')?.textContent).toContain('Network Tools');
      expect(target.querySelector('.mndw-installed__identity')?.textContent).toBe('Old widget');

      await expandRow(target, 'old-widget');

      expect(row?.textContent).toContain('old-widget · 1.2.0');
      expect(row?.textContent).toContain('manifest contains unknown field "Method"');
      expect(row?.querySelectorAll('mndw-button')).toHaveLength(1);

      void unmount(component);
    });

    it('says when the manifest is written for another version of mndw', async () => {
      const client = clientWith([], [refusedPlugin({reason: {code: 'unsupported-version'}})]);
      const {component, target} = await mountManager(client);

      expect(target.querySelector('[data-plugin="old-widget"]')?.textContent)
        .toContain(hostT('settings.plugin-manager.refused-reason-unsupported-version'));

      await expandRow(target, 'old-widget');

      expect(target.querySelector('.mndw-installed__detail')).toBeNull();

      void unmount(component);
    });

    it('deletes it after a confirmation, with no package choice', async () => {
      const client = clientWith([], [refusedPlugin()]);
      const {component, target} = await mountManager(client);

      await expandRow(target, 'old-widget');
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      expect(client.deletePlugin.mock.calls).toHaveLength(0);
      expect(client.getDeletePackages.mock.calls).toHaveLength(0);

      // After the delete the daemon no longer names the plugin.
      client.deletePlugin.mockImplementation(() => {
        answerWith(client, [], []);

        return Promise.resolve({cleanup: 'none', dataKept: false, packages: [], historyKept: false});
      });

      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(client.deletePlugin.mock.calls).toEqual([
          ['old-widget', {deleteData: true, deletePackages: false, packages: []}],
        ])
      );
      await vi.waitFor(() => expect(target.querySelector('[data-plugin="old-widget"]')).toBeNull());

      void unmount(component);
    });

    it('does not delete a name that came back healthy since the row was drawn, and closes the confirmation', async () => {
      const client = clientWith([], [refusedPlugin()]);
      const {component, target} = await mountManager(client);

      await expandRow(target, 'old-widget');
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();

      // Another tab deleted it and installed a good version of the same name; this tab has not heard yet.
      answerWith(client, [plugin({name: 'old-widget', label: 'New widget'})], []);

      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() => expect(target.querySelector('.mndw-installed__status--failed')).toBeNull());
      expect(client.deletePlugin.mock.calls).toHaveLength(0);
      expect(target.querySelector('.mndw-installed')?.textContent).toContain('New widget');

      void unmount(component);
    });

    it('takes a name that comes back healthy out of the section at once and closes its confirmation', async () => {
      const client = clientWith([], [refusedPlugin()]);
      const {component, target} = await mountManager(client);

      await expandRow(target, 'old-widget');
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      expect(target.querySelector('.mndw-installed__confirmation')).not.toBeNull();

      // Held back: the point is what the page shows before any new read of the refused part arrives.
      client.listPluginsWithRefused.mockReturnValue(new Promise(() => {}));
      applyPluginListSnapshot([plugin({name: 'old-widget', label: 'New widget'})]);
      flushSync();

      expect(target.querySelector('.mndw-installed__status--failed')).toBeNull();
      expect(target.querySelector('.mndw-installed__confirmation')).toBeNull();
      expect(target.querySelector('.mndw-installed')?.textContent).toContain('New widget');
      // The open question must not move to the healthy plugin that has the same name.
      expect(target.querySelector('.mndw-installed__confirmation')).toBeNull();

      void unmount(component);
    });

    it('drops a plugin that another tab deleted when the shared list changes', async () => {
      const client = clientWith([plugin()], [refusedPlugin()]);
      const {component, target} = await mountManager(client);

      answerWith(client, [plugin()], []);
      applyPluginListSnapshot([plugin()]);
      flushSync();

      await vi.waitFor(() => expect(target.querySelector('[data-plugin="old-widget"]')).toBeNull());

      void unmount(component);
    });

    it('keeps the row when the shared list arrives while its first read is running', async () => {
      const client = clientWith([], [refusedPlugin()]);
      let finish: (value: Awaited<ReturnType<MgmtClient['listPluginsWithRefused']>>) => void = () => {};

      // Only the first read is held; any later one fails, so nothing but that read can bring the section back.
      client.listPluginsWithRefused.mockRejectedValue(new Error('down'));
      client.listPluginsWithRefused.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

      const target = document.createElement('div');

      document.body.appendChild(target);

      const component = mount(PluginManager, {target, context, props: {client}});

      flushSync();
      await vi.waitFor(() => expect(client.listPluginsWithRefused.mock.calls).toHaveLength(1));
      applyPluginListSnapshot([]);
      flushSync();
      finish({plugins: [], refused: [refusedPlugin()]});

      await vi.waitFor(() =>
        expect(target.querySelector('[data-plugin="old-widget"] .mndw-installed__status--failed')).not.toBeNull()
      );

      void unmount(component);
    });

    it('does not let an older read that ends later replace the refused part of a newer read', async () => {
      const client = clientWith([plugin()], [refusedPlugin()]);
      const {component, target} = await mountManager(client);
      let finishOlder: (value: Awaited<ReturnType<MgmtClient['listPluginsWithRefused']>>) => void = () => {};

      // Let the reads the page makes when it opens end, so the two below are the only ones left.
      await new Promise((resolve) => setTimeout(resolve, 50));
      client.listPluginsWithRefused.mockClear();

      // The first shared list starts a read that stays open; the second one starts a read that ends at once.
      client.listPluginsWithRefused.mockReturnValueOnce(new Promise((resolve) => (finishOlder = resolve)));
      client.listPluginsWithRefused.mockResolvedValueOnce({
        plugins: [plugin()],
        refused: [refusedPlugin({name: 'newer-widget', label: 'Newer widget'})],
      });

      applyPluginListSnapshot([plugin()]);
      flushSync();
      await vi.waitFor(() => expect(client.listPluginsWithRefused.mock.calls).toHaveLength(1));
      applyPluginListSnapshot([plugin({version: '1.0.1'})]);
      flushSync();
      await vi.waitFor(() => expect(target.querySelector('[data-plugin="newer-widget"]')).not.toBeNull());

      finishOlder({plugins: [plugin()], refused: [refusedPlugin({name: 'stale-widget', label: 'Stale widget'})]});
      await Promise.resolve();
      await Promise.resolve();
      flushSync();

      expect(target.querySelector('[data-plugin="newer-widget"]')).not.toBeNull();
      expect(target.querySelector('[data-plugin="stale-widget"]')).toBeNull();

      void unmount(component);
    });

    it('does not bring a healthy name back from a refused part that was read before the shared list', async () => {
      const client = clientWith([], [refusedPlugin()]);
      let finish: (value: Awaited<ReturnType<MgmtClient['listPluginsWithRefused']>>) => void = () => {};

      // Only the first read is held; any later one fails, so nothing but that read can bring the section back.
      client.listPluginsWithRefused.mockRejectedValue(new Error('down'));
      client.listPluginsWithRefused.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

      const target = document.createElement('div');

      document.body.appendChild(target);

      const component = mount(PluginManager, {target, context, props: {client}});

      flushSync();
      // The page's own first read is running now.
      await vi.waitFor(() => expect(client.listPluginsWithRefused.mock.calls).toHaveLength(1));
      applyPluginListSnapshot([plugin({name: 'old-widget', label: 'New widget'})]);
      flushSync();
      finish({plugins: [], refused: [refusedPlugin()]});

      await vi.waitFor(() => expect(target.textContent ?? '').toContain('New widget'));
      await Promise.resolve();
      flushSync();

      expect(target.querySelector('.mndw-installed__status--failed')).toBeNull();

      void unmount(component);
    });

    it('shows the device-settings line only for a plugin that was approved', async () => {
      const client = clientWith([], [refusedPlugin(), refusedPlugin({name: 'never-approved', approval: 'pending'})]);
      const {component, target} = await mountManager(client);
      const line = hostT('settings.plugin-manager.delete-keeps-device-settings');
      const confirmationOf = async (name: string): Promise<string> => {
        await expandRow(target, name);

        target.querySelector<HTMLElement>(`[data-plugin="${name}"] .mndw-installed__delete`)?.click();
        flushSync();

        return target.querySelector('.mndw-installed__confirmation')?.textContent ?? '';
      };

      expect(await confirmationOf('never-approved')).not.toContain(line);

      target.querySelector<HTMLElement>('.mndw-installed__cancel')?.click();
      flushSync();

      expect(await confirmationOf('old-widget')).toContain(line);

      void unmount(component);
    });

    it('does not call an unconfirmed delete of it done when the answer is lost', async () => {
      const client = clientWith([], [refusedPlugin()]);

      client.deletePlugin.mockRejectedValue(new TypeError('Failed to fetch'));

      const {component, target} = await mountManager(client);

      await expandRow(target, 'old-widget');
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      // The plugin is still refused after every poll, so the row stays with a note instead of vanishing as deleted.
      await vi.waitFor(
        () =>
          expect(target.querySelector('[data-plugin="old-widget"]')?.textContent)
            .toContain(hostT('settings.plugin-manager.operation-finishing')),
        {timeout: 6000},
      );
      expect(target.querySelector('[data-plugin="old-widget"]')?.textContent).toContain('Old widget');

      // A refresh or another tab's event does not call the delete done while the daemon still names the plugin.
      applyPluginListSnapshot([]);
      flushSync();
      await vi.waitFor(() => expect(client.listPluginsWithRefused.mock.calls.length).toBeGreaterThan(1));

      expect(target.querySelector('[data-plugin="old-widget"]')?.textContent)
        .toContain(hostT('settings.plugin-manager.operation-finishing'));

      void unmount(component);
    });
  });

  describe('update of an installed plugin', () => {
    const staged = (): PluginListEntry => withPendingUpdate(plugin());

    it('lists the plugin as waiting for the update and decides it by digest', async () => {
      const client = clientWith([staged()]);
      const {component, target} = await mountManager(client);
      const storagePrefix = `${PLUGIN_STORAGE_PREFIX}:network-tools:`;
      const initialListCalls = client.listPlugins.mock.calls.length;

      localStorage.setItem(`${storagePrefix}shared:settings`, 'keep');
      localStorage.setItem(`${storagePrefix}instance:network-tools:1:settings`, 'keep');
      client.listPlugins.mockResolvedValue([plugin({version: '1.1.0'})]);

      expect(target.querySelector('.mndw-installed__update-texts')?.textContent).toContain('Update to 1.1.0 waiting');

      await review(target);

      expect(document.querySelector('.mndw-approval')?.textContent).toContain('Network Tools has an update');

      decideInDialog('approve');
      await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toContainEqual(['network-tools', UPDATE_DIGEST]));
      await vi.waitFor(() => expect(client.listPlugins.mock.calls.length).toBeGreaterThan(initialListCalls));
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).toBeNull());
      expect(target.querySelector('.mndw-installed__update-texts')).toBeNull();
      expect(localStorage.getItem(`${storagePrefix}shared:settings`)).toBe('keep');
      expect(localStorage.getItem(`${storagePrefix}instance:network-tools:1:settings`)).toBe('keep');

      void unmount(component);
    });

    it('declines the update by digest after the confirmation', async () => {
      const client = clientWith([staged()]);
      const {component, target} = await mountManager(client);

      await review(target);
      decideInDialog('deny');
      await vi.waitFor(() => expect(client.denyPlugin.mock.calls).toContainEqual(['network-tools', UPDATE_DIGEST]));

      void unmount(component);
    });

    it.each(['approvePlugin', 'denyPlugin'] as const)(
      'reloads the list and asks for a new review when %s meets a replaced update',
      async (method) => {
        const client = clientWith([staged()]);

        client[method].mockRejectedValue(new MgmtError('the pending update changed', 'CONFLICT', undefined, 409));

        const {component, target} = await mountManager(client);

        client.listPlugins.mockClear();
        client.listPlugins.mockResolvedValue([withPendingUpdate(plugin(), {digest: 'd'.repeat(64), version: '1.2.0'})]);

        if (method === 'approvePlugin') {
          await review(target);
          decideInDialog('approve');
        } else {
          await review(target);
          decideInDialog('deny');
        }

        await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(1));
        await vi.waitFor(() =>
          expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain(
            'The update changed. Review it again.',
          )
        );
        expect(target.querySelector('[data-plugin="network-tools"]')?.textContent).toContain('Update to 1.2.0 waiting');
        expect(toast.toasts.map((item) => item.message)).not.toContain('The update changed. Review it again.');

        void unmount(component);
      },
    );

    it.each([
      [502, 'BACKEND_UNAVAILABLE', 'The update could not be applied and was dropped. The previous version is back.'],
      [500, 'INTERNAL', 'The update failed and the plugin could not be restored.'],
    ])('says what happened when applying the update fails with %d %s', async (status, code, message) => {
      const client = clientWith([staged()]);

      client.approvePlugin.mockRejectedValue(new MgmtError('daemon text', code, undefined, status));

      const {component, target} = await mountManager(client);

      await review(target);
      decideInDialog('approve');
      await vi.waitFor(() => expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain(message));

      void unmount(component);
    });

    it('does not reword a failure of a first-install approval', async () => {
      const client = clientWith([plugin({approval: 'pending', enabled: false})]);

      client.approvePlugin.mockRejectedValue(new MgmtError('daemon text', 'BACKEND_UNAVAILABLE', undefined, 502));

      const {component, target} = await mountManager(client);

      await review(target);
      decideInDialog('approve');
      await vi.waitFor(() =>
        expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain('The backend is unavailable.')
      );

      void unmount(component);
    });

    it('says the update was already decided when nothing waits after the conflict', async () => {
      const client = clientWith([staged()]);

      client.approvePlugin.mockRejectedValue(new MgmtError('not pending approval', 'CONFLICT', undefined, 409));

      const {component, target} = await mountManager(client);

      client.listPlugins.mockResolvedValue([plugin({version: '1.1.0'})]);
      await review(target);
      decideInDialog('approve');
      await vi.waitFor(() =>
        expect(target.querySelector('.mndw-alert--danger')?.textContent).toContain('This update was already decided.')
      );
      expect(toast.toasts.map((item) => item.message)).not.toContain('This update was already decided.');

      void unmount(component);
    });

    it('uses a toast and clears row state when a refused update is no longer in the list', async () => {
      const client = clientWith([staged()]);

      client.approvePlugin.mockRejectedValue(new MgmtError('plugin is gone', 'NOT_FOUND', undefined, 404));

      const {component, target} = await mountManager(client);

      client.listPlugins.mockClear();
      client.listPlugins.mockResolvedValue([]);
      await review(target);
      decideInDialog('approve');

      await vi.waitFor(() =>
        expect(toast.toasts.map((item) => item.message)).toContain('This update was already decided.')
      );
      expect(target.querySelector('[data-plugin="network-tools"]')).toBeNull();

      applyPluginListSnapshot([staged()]);
      flushSync();
      await vi.waitFor(() => expect(target.querySelector('[data-plugin="network-tools"]')).not.toBeNull());
      expect(target.querySelector('[data-plugin="network-tools"]')?.textContent)
        .not.toContain('This update was already decided.');

      void unmount(component);
    });

    it('tells the host the reload was prompted here so no second hint follows', async () => {
      const name = 'plugin-manager-prompted-update';
      const loaded = plugin({name, version: '1.0.0'});
      const markReloadPrompted = vi.spyOn(services.runtimeEvents, 'markReloadPrompted');

      vi.mocked(syncPlugins).mockResolvedValueOnce(true);

      try {
        const client = clientWith([withPendingUpdate(loaded)]);

        // The check that runs when the manager opens would use up the one reload answer queued above.
        client.refreshRepository.mockReturnValue(new Promise(() => undefined));

        const {component, target} = await mountManager(client);
        const updated = [plugin({name, version: '1.1.0'})];

        client.listPlugins.mockResolvedValue(updated);

        await review(target);
        decideInDialog('approve');
        await vi.waitFor(() => expect(markReloadPrompted).toHaveBeenCalledWith(updated));
        expect(target.querySelector('.mndw-reload')).not.toBeNull();

        void unmount(component);
      } finally {
        markReloadPrompted.mockRestore();
      }
    });

    it('offers a reload once the applied version differs from the one loaded in this tab', async () => {
      const name = 'plugin-manager-applied-update';
      const loaded = plugin({name, version: '1.0.0'});

      pluginRegistry.register({entry: loaded, module: {createInstance: () => ({unmount: () => {}})}});

      try {
        const client = clientWith([withPendingUpdate(loaded)]);
        const {component, target} = await mountManager(client);

        expect(target.querySelector('.mndw-reload')).toBeNull();
        client.listPlugins.mockResolvedValue([plugin({name, version: '1.1.0'})]);

        await review(target);
        decideInDialog('approve');
        await vi.waitFor(() => expect(target.querySelector('.mndw-reload')).not.toBeNull());

        void unmount(component);
      } finally {
        pluginRegistry.remove(name);
      }
    });
  });

  describe('install from a file', () => {
    const addButton = (target: HTMLElement): HTMLElement => {
      const found = target.querySelector<HTMLElement>('.mndw-plugin-manager__add');

      if (found === null) {
        throw new Error('add button is missing');
      }

      return found;
    };

    it('has no upload block, drop zone or stored open state on the page', async () => {
      localStorage.clear();

      const {component, target} = await mountManager(clientWith([plugin()]));

      expect(target.querySelector('mndw-dropzone')).toBeNull();
      expect(target.querySelector('.mndw-plugin-list-area')).toBeNull();
      expect(target.querySelector('.mndw-upload mndw-accordion-item')).toBeNull();
      expect(uploadLine(target)).toBeNull();
      expect(target.querySelector('.mndw-upload input[type="file"]')?.getAttribute('accept')).toBe('.zip');
      expect(localStorage.length).toBe(0);

      void unmount(component);
    });

    it('holds no backend status block: that moved to the tab "Diagnostics"', async () => {
      const {component, target} = await mountManager(
        clientWith([plugin({runtime: {state: 'ready', restartCount: 0, consecutiveFailures: 0}})]),
      );

      expect(target.querySelector('.mndw-plugin-diagnostics')).toBeNull();
      expect(target.querySelector('.mndw-backend-status')).toBeNull();
      expect(target.textContent).not.toContain('Plugin backend status');

      void unmount(component);
    });

    it('shows the empty state with an action that opens the dialog "Add plugin"', async () => {
      const {component, target} = await mountManager(clientWith([]));

      expect(target.querySelector('.mndw-installed mndw-empty-state')).not.toBeNull();

      target.querySelector<HTMLElement>('mndw-empty-state mndw-button')?.click();

      await vi.waitFor(() => expect(addDialog()).not.toBeNull());

      services.hostOverlay.closeAll();
      void unmount(component);
    });

    it('shows no full-access warning on the page or in the dialog "Add plugin", in every catalog state', async () => {
      for (const catalogState of ['empty', 'off'] as const) {
        const client = clientWith([]);

        client.getRepositoryCatalog.mockResolvedValue({
          ...emptyCatalog,
          result: catalogState === 'empty' ? 'ok' : 'not-configured',
        });

        const {component, target} = await mountManager(client);
        const dialog = await openAddDialog(target);

        await vi.waitFor(() => {
          if (catalogState === 'empty') {
            expect(dialog.querySelector('.mndw-add__empty')).not.toBeNull();
          } else {
            expect(dialog.querySelector('[data-state="not-configured"]')).not.toBeNull();
          }
        });

        expect(target.querySelector('.mndw-plugin-risk-warning')).toBeNull();
        expect(document.querySelector('.mndw-plugin-risk-warning')).toBeNull();
        expect(document.body.textContent).not.toContain('Plugins run with full access.');

        services.hostOverlay.closeAll();
        await vi.waitFor(() => expect(addDialog()).toBeNull());
        await unmount(component);
        target.remove();
      }
    });

    it('opens the file dialog from the button in "Add plugin", with no repository set', async () => {
      const client = clientWith([plugin()]);

      client.getRepositoryCatalog.mockResolvedValue({...emptyCatalog, result: 'not-configured'});

      const {component, target} = await mountManager(client);
      const click = vi.spyOn(HTMLInputElement.prototype, 'click');

      try {
        const dialog = await openAddDialog(target);

        dialog.querySelector<HTMLElement>('.mndw-add__file')?.click();

        expect(click).toHaveBeenCalledOnce();
        expect(addDialog()).not.toBeNull();
      } finally {
        click.mockRestore();
        services.hostOverlay.closeAll();
        void unmount(component);
      }
    });

    it('keeps the dialog open with the progress beside its file button, and closes it when the device has the file', async () => {
      const client = clientWith([plugin()]);
      const upload = deferred<UploadResult>();

      client.uploadPlugin.mockReturnValue(upload.promise);

      const {component, target} = await mountManager(client);
      const dialog = await openAddDialog(target);

      chooseZip(target, new File(['plugin'], 'my-widget.zip', {type: 'application/zip'}));

      await vi.waitFor(() =>
        expect(dialog.querySelector('.mndw-upload__status')?.textContent?.trim()).toBe('Uploading my-widget.zip…')
      );

      expect(addDialog()).not.toBeNull();
      expect(dialog.querySelector('.mndw-add__file-row')?.contains(dialog.querySelector('.mndw-upload__status'))).toBe(
        true,
      );
      expect(uploadLine(target)).toBeNull();

      upload.resolve({status: 'installed', entry: plugin()});
      await vi.waitFor(() => expect(addDialog()).toBeNull());

      expect(uploadLine(target)).toBeNull();

      void unmount(component);
    });

    it('carries the progress to the page when the dialog is closed while the file is on its way, and ends it there', async () => {
      const client = clientWith([plugin()]);
      const upload = deferred<UploadResult>();

      client.uploadPlugin.mockReturnValue(upload.promise);

      const {component, target} = await mountManager(client);

      await openAddDialog(target);
      chooseZip(target, new File(['plugin'], 'my-widget.zip', {type: 'application/zip'}));
      await vi.waitFor(() => expect(document.querySelector('.mndw-add .mndw-upload__status')).not.toBeNull());

      services.hostOverlay.closeAll();

      await vi.waitFor(() => expect(addDialog()).toBeNull());
      await vi.waitFor(() => expect(uploadLine(target)?.textContent?.trim()).toBe('Uploading my-widget.zip…'));

      const button = addButton(target);

      expect(button.getAttribute('aria-disabled')).toBe('true');
      expect(button.nextElementSibling?.classList.contains('mndw-upload')).toBe(true);

      upload.resolve({status: 'installed', entry: plugin()});
      await vi.waitFor(() => expect(button.getAttribute('aria-disabled')).toBeNull());

      expect(uploadLine(target)).toBeNull();

      void unmount(component);
    });

    it.each([
      ['a file that is not a ZIP', () => new File(['x'], 'notes.txt'), 'notes.txt: Choose a ZIP file.'],
      ['an empty file', () => new File([], 'empty.zip'), 'empty.zip: The ZIP file is empty.'],
    ])('keeps the dialog open and says why %s is refused beside its file button', async (_name, file, text) => {
      const client = clientWith([plugin()]);
      const {component, target} = await mountManager(client);
      const dialog = await openAddDialog(target);

      chooseZip(target, file());
      await vi.waitFor(() => expect(dialog.querySelector('.mndw-upload__error [role="alert"]')).not.toBeNull());

      expect(dialog.querySelector('.mndw-upload__error [role="alert"]')?.textContent).toBe(text);
      expect(addDialog()).not.toBeNull();
      expect(uploadLine(target)).toBeNull();
      expect(client.uploadPlugin.mock.calls).toHaveLength(0);

      services.hostOverlay.closeAll();
      void unmount(component);
    });

    it.each([
      ['a name that is taken', new MgmtError('exists', 'CONFLICT', undefined, 409), 'a plugin with this name'],
      ['a lost connection', new TypeError('Failed to fetch'), 'The connection to the device broke during the upload.'],
      [
        'a ZIP without a plugin',
        new MgmtError('no manifest', 'INVALID_ZIP', undefined, 400),
        'my-widget.zip: The file is not a valid ZIP archive.',
      ],
    ])('keeps the dialog open and says why the device refused the file for %s', async (_name, failure, text) => {
      const client = clientWith([plugin()]);

      client.uploadPlugin.mockRejectedValue(failure);

      const {component, target} = await mountManager(client);
      const dialog = await openAddDialog(target);

      chooseZip(target, new File(['plugin'], 'my-widget.zip', {type: 'application/zip'}));
      await vi.waitFor(() => expect(dialog.querySelector('.mndw-upload__error [role="alert"]')).not.toBeNull());

      expect(dialog.querySelector('.mndw-upload__error')?.textContent).toContain(text);
      expect(addDialog()).not.toBeNull();
      expect(uploadLine(target)).toBeNull();

      const file = dialog.querySelector('.mndw-add__file') as HTMLElement & {disabled: boolean};

      expect(file.disabled).toBe(false);
      expect(file.getAttribute('aria-disabled')).toBeNull();

      services.hostOverlay.closeAll();
      void unmount(component);
    });

    it('tells the same refusal again when the same file is chosen twice in a row, and goes on with a good file', async () => {
      const client = clientWith([plugin()]);
      const {component, target} = await mountManager(client);
      const dialog = await openAddDialog(target);

      chooseZip(target, new File(['x'], 'notes.txt'));
      await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).not.toBeNull());

      const first = dialog.querySelector('[role="alert"]');

      chooseZip(target, new File(['x'], 'notes.txt'));
      await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).not.toBe(first));

      expect(dialog.querySelector('[role="alert"]')).not.toBeNull();

      client.uploadPlugin.mockReturnValue(new Promise(() => undefined));
      chooseZip(target);
      await vi.waitFor(() => expect(dialog.querySelector('.mndw-upload__status')).not.toBeNull());

      expect(dialog.querySelector('[role="alert"]')).toBeNull();
      expect(addDialog()).not.toBeNull();

      services.hostOverlay.closeAll();
      void unmount(component);
    });

    it('moves a refusal to the page without telling it again when the dialog is closed, and back into a dialog opened again', async () => {
      const client = clientWith([plugin()]);
      const {component, target} = await mountManager(client);
      const dialog = await openAddDialog(target);

      chooseZip(target, new File(['x'], 'notes.txt'));
      await vi.waitFor(() => expect(dialog.querySelector('[role="alert"]')).not.toBeNull());

      document.querySelector('.mndw-add')?.dispatchEvent(
        new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, composed: true}),
      );
      await vi.waitFor(() => expect(addDialog()).toBeNull());
      await vi.waitFor(() => expect(uploadLine(target)).not.toBeNull());

      expect(uploadLine(target)?.textContent).toContain('notes.txt: Choose a ZIP file.');
      expect(target.querySelector('.mndw-upload [role="alert"]')).toBeNull();

      const again = await openAddDialog(target);

      expect(again.querySelector('.mndw-upload__error')?.textContent).toContain('notes.txt: Choose a ZIP file.');
      expect(uploadLine(target)).toBeNull();

      services.hostOverlay.closeAll();
      void unmount(component);
    });

    it('keeps the catalog installs off while a file is on its way, and the file button off while one installs', async () => {
      const client = clientWith([plugin()]);
      const upload = deferred<UploadResult>();
      const download = deferred<UploadResult>();

      client.uploadPlugin.mockReturnValue(upload.promise);
      client.installFromRepository.mockReturnValue(download.promise);
      client.getRepositoryCatalog.mockResolvedValue({
        ...catalogFixture,
        plugins: catalogFixture.plugins.filter((row) => row.name === 'sample-widget'),
      });

      const {component, target} = await mountManager(client);
      const dialog = await openAddDialog(target);

      await vi.waitFor(() => expect(dialog.querySelector('.mndw-add__install')).not.toBeNull());

      const install = (): HTMLElement & {disabled: boolean} => dialog.querySelector('.mndw-add__install') as never;

      chooseZip(target);
      await vi.waitFor(() => expect(client.uploadPlugin.mock.calls).toHaveLength(1));
      await vi.waitFor(() => expect(install().disabled).toBe(true));

      install().click();

      expect(client.installFromRepository.mock.calls).toHaveLength(0);

      upload.resolve({status: 'installed', entry: plugin()});
      await vi.waitFor(() => expect(addDialog()).toBeNull());

      const second = await openAddDialog(target);

      await vi.waitFor(() => expect(second.querySelector('.mndw-add__install')).not.toBeNull());

      (second.querySelector('.mndw-add__install') as HTMLElement).click();
      await vi.waitFor(() =>
        expect((second.querySelector('.mndw-add__file') as unknown as {disabled: boolean}).disabled).toBe(true)
      );

      expect(client.installFromRepository.mock.calls).toHaveLength(1);

      download.resolve({status: 'installed', entry: plugin()});
      services.hostOverlay.closeAll();
      void unmount(component);
    });

    it('does not open the dialog while a file is on its way', async () => {
      const client = clientWith([plugin()]);
      const upload = deferred<UploadResult>();

      client.uploadPlugin.mockReturnValue(upload.promise);

      const {component, target} = await mountManager(client);

      chooseZip(target);
      await vi.waitFor(() => expect(client.uploadPlugin.mock.calls).toHaveLength(1));
      addButton(target).click();
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(addDialog()).toBeNull();

      upload.resolve({status: 'installed', entry: plugin()});
      void unmount(component);
    });

    it('refuses a file that is not a ZIP in the line, with its name', async () => {
      const client = clientWith([plugin()]);
      const {component, target} = await mountManager(client);

      chooseZip(target, new File(['x'], 'notes.txt'));
      await vi.waitFor(() => expect(uploadLine(target)).not.toBeNull());

      expect(client.uploadPlugin.mock.calls).toHaveLength(0);
      expect(target.querySelector('.mndw-upload [role="alert"]')?.textContent).toBe('notes.txt: Choose a ZIP file.');

      void unmount(component);
    });

    it('reads the list again and says the link broke when the connection fails during the upload', async () => {
      const client = clientWith([plugin()]);

      client.uploadPlugin.mockRejectedValue(new TypeError('Failed to fetch'));

      const {component, target} = await mountManager(client);

      await new Promise((resolve) => setTimeout(resolve, 20));

      const reads = client.listPlugins.mock.calls.length;

      chooseZip(target);

      await vi.waitFor(() => expect(client.listPlugins.mock.calls.length).toBeGreaterThan(reads));
      await vi.waitFor(() =>
        expect(target.querySelector('.mndw-upload [role="alert"]')?.textContent).toContain(
          'The connection to the device broke during the upload.',
        )
      );

      void unmount(component);
    });

    it('says only the accepted text when the list cannot be read either after the connection broke', async () => {
      const client = clientWith([plugin()]);

      client.uploadPlugin.mockRejectedValue(new TypeError('Failed to fetch'));

      const {component, target} = await mountManager(client);

      await new Promise((resolve) => setTimeout(resolve, 20));
      client.listPluginsWithRefused.mockRejectedValue(new TypeError('Failed to fetch'));

      const reads = client.listPluginsWithRefused.mock.calls.length;

      chooseZip(target);

      await vi.waitFor(() => expect(client.listPluginsWithRefused.mock.calls.length).toBeGreaterThan(reads));
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(target.querySelector('.mndw-upload [role="alert"]')?.textContent).toContain(
        'The connection to the device broke during the upload.',
      );
      expect(target.querySelector('.mndw-plugin-manager__notice')).toBeNull();
      expect(target.textContent).not.toContain('Failed to fetch');

      void unmount(component);
    });

    it('leaves a plugin waiting, and opens no second dialog, when its answer comes while another approval is open', async () => {
      const client = clientWith([
        plugin(),
        plugin({name: 'clock-face', label: 'Clock face', approval: 'pending', enabled: false}),
      ]);
      const upload = deferred<UploadResult>();

      client.uploadPlugin.mockReturnValue(upload.promise);

      const {component, target} = await mountManager(client);

      chooseZip(target);
      await vi.waitFor(() => expect(client.uploadPlugin.mock.calls).toHaveLength(1));
      await review(target, 'clock-face');

      const reads = client.listPluginsWithRefused.mock.calls.length;

      upload.resolve({
        status: 'pending',
        entry: plugin({name: 'fresh-one', label: 'Fresh one', approval: 'pending', enabled: false}),
      });

      await vi.waitFor(() => expect(client.listPluginsWithRefused.mock.calls.length).toBeGreaterThan(reads));

      expect(document.querySelectorAll('.mndw-approval')).toHaveLength(1);
      expect(document.querySelector('.mndw-approval')?.textContent).toContain('Clock face');
      expect(client.approvePlugin.mock.calls).toHaveLength(0);
      expect(client.denyPlugin.mock.calls).toHaveLength(0);

      services.hostOverlay.closeAll();
      void unmount(component);
    });

    it('turns the button of a refused file\'s line off while an install from the dialog runs', async () => {
      const client = clientWith([plugin()]);
      const download = deferred<UploadResult>();

      client.installFromRepository.mockReturnValue(download.promise);
      client.getRepositoryCatalog.mockResolvedValue({
        ...catalogFixture,
        plugins: catalogFixture.plugins.filter((row) => row.name === 'sample-widget'),
      });

      const {component, target} = await mountManager(client);

      chooseZip(target, new File(['x'], 'notes.txt'));
      await vi.waitFor(() => expect(target.querySelector('.mndw-upload [role="alert"]')).not.toBeNull());

      const again = (): HTMLElement & {disabled: boolean} | null =>
        target.querySelector('.mndw-upload__error mndw-button');

      expect(again()?.disabled).toBe(false);

      // The refusal stands in the dialog while it is open; the page has it again once the install has closed it.
      await installFromAddDialog(target, 'sample-widget');
      await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));

      expect(addDialog()?.querySelector('.mndw-upload__error')).not.toBeNull();
      expect(again()).toBeNull();

      services.hostOverlay.closeAll();
      await vi.waitFor(() => expect(again()?.disabled).toBe(true));

      download.resolve({status: 'installed', entry: plugin()});
      await vi.waitFor(() => expect(again()?.disabled).toBe(false));

      services.hostOverlay.closeAll();
      void unmount(component);
    });

    it('does not read the list again for a file the daemon refused', async () => {
      const client = clientWith([plugin()]);

      client.uploadPlugin.mockRejectedValue(new MgmtError('exists', 'CONFLICT', undefined, 409));

      const {component, target} = await mountManager(client);

      await new Promise((resolve) => setTimeout(resolve, 20));

      const reads = client.listPlugins.mock.calls.length;

      chooseZip(target);
      await vi.waitFor(() => expect(target.querySelector('.mndw-upload [role="alert"]')).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(client.listPlugins.mock.calls.length).toBe(reads);
      expect(target.querySelector('.mndw-upload [role="alert"]')?.textContent).toContain('a plugin with this name');

      void unmount(component);
    });

    it('checks uploads against mndwd target when firmware reports a different architecture', async () => {
      const runtime = deferred<RuntimeLimits>();
      const client = clientWith([plugin()]);
      const originalDeviceInfo = appState.deviceInfo;

      client.getRuntime.mockReturnValue(runtime.promise);
      client.uploadPlugin.mockResolvedValue({status: 'installed', entry: plugin({name: 'fresh', label: 'Fresh'})});

      appState.deviceInfo = {...FALLBACK_DEVICE_INFO, architecture: 'mips'};

      const {component, target} = await mountManager(client);

      try {
        runtime.resolve({
          maxConcurrentExecTotal: 8,
          maxConcurrentExecPerPlugin: 4,
          maxSupervisedServices: 8,
          currentExec: 0,
          reservedServices: 0,
          supportedServiceProtocols: [1],
          backendTarget: 'mipsel',
        });
        await runtime.promise;
        flushSync();

        chooseZip(target, new File(['plugin'], 'sample-plugin-mipsel.zip', {type: 'application/zip'}));

        await vi.waitFor(() => expect(client.uploadPlugin.mock.calls).toHaveLength(1));
        await vi.waitFor(() => expect(toast.toasts[0]?.message).toContain('Installed'));

        chooseZip(target, new File(['plugin'], 'sample-plugin-mips.zip', {type: 'application/zip'}));
        await vi.waitFor(() => expect(target.querySelector('.mndw-upload [role="alert"]')).not.toBeNull());

        expect(client.uploadPlugin.mock.calls).toHaveLength(1);
        expect(target.querySelector('.mndw-upload [role="alert"]')?.textContent).toContain('mipsel');
      } finally {
        await unmount(component);

        appState.deviceInfo = originalDeviceInfo;
      }
    });

    it('shows the new plugin after an upload even through a search', async () => {
      // The search is there from the 21st plugin on.
      const others = Array.from(
        {length: 20},
        (_, index) => plugin({name: `other-${index}`, label: `Other ${index}`}),
      );
      const client = clientWith([plugin(), ...others]);
      const fresh = plugin({name: 'fresh', label: 'Fresh Plugin'});

      client.uploadPlugin.mockResolvedValue({status: 'installed', entry: fresh});

      const {component, target} = await mountManager(client);
      const input = target.querySelector<HTMLElement & {value: string}>('.mndw-installed__search');

      if (input === null) {
        throw new Error('search input is missing');
      }

      input.value = 'network';

      input.dispatchEvent(new Event('input', {bubbles: true}));
      flushSync();

      client.listPlugins.mockResolvedValue([plugin(), ...others, fresh]);
      chooseZip(target);

      await vi.waitFor(() => expect(target.querySelector('[data-plugin="fresh"]')).not.toBeNull());
      expect(input.value).toBe('');
      expect(target.querySelector('[data-plugin="fresh"] .mndw-installed__details')).not.toBeNull();

      void unmount(component);
    });
  });

  describe('the line about a failed check for updates', () => {
    const line = (target: HTMLElement): HTMLElement | null => target.querySelector('.mndw-installed__check-failed');
    const failedCatalog = (result: 'unreachable' | 'ok' | 'not-configured' | 'never'): typeof emptyCatalog => ({
      ...emptyCatalog,
      result,
    });

    it('shows when the result of the last check names a problem, and its link opens "Add plugin" with the reason', async () => {
      const client = clientWith([plugin()]);

      client.getRepositoryCatalog.mockResolvedValue(failedCatalog('unreachable'));

      const {component, target} = await mountManager(client);

      await vi.waitFor(() => expect(line(target)).not.toBeNull());

      expect(line(target)?.textContent?.replace(/\s+/g, ' ').trim()).toBe('Could not check for updates. Details');

      line(target)?.querySelector<HTMLElement>('button')?.click();

      await vi.waitFor(() => expect(addDialog()).not.toBeNull());
      await vi.waitFor(() => expect(addDialog()?.querySelector('[data-state="unreachable"]')).not.toBeNull());

      services.hostOverlay.closeAll();
      void unmount(component);
    });

    it('shows when the request of the check itself failed', async () => {
      const client = clientWith([plugin()]);

      client.refreshRepository.mockRejectedValue(new Error('daemon down'));

      const {component, target} = await mountManager(client);

      await vi.waitFor(() => expect(line(target)).not.toBeNull());

      void unmount(component);
    });

    it.each(['ok', 'not-configured', 'never'] as const)('stays away when the result is %s', async (result) => {
      const client = clientWith([plugin()]);

      client.getRepositoryCatalog.mockResolvedValue(failedCatalog(result));

      const {component, target} = await mountManager(client);

      await vi.waitFor(() => expect(client.refreshRepository.mock.calls.length).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(line(target)).toBeNull();

      void unmount(component);
    });

    it('stays away while a check runs, and goes away after a check that worked', async () => {
      const client = clientWith([plugin()]);
      const results: ReturnType<typeof failedCatalog>[] = [failedCatalog('unreachable')];

      client.getRepositoryCatalog.mockImplementation(() => Promise.resolve(results[0] ?? failedCatalog('ok')));

      const {component, target} = await mountManager(client);

      await vi.waitFor(() => expect(line(target)).not.toBeNull());

      const running = deferred<unknown>();

      client.refreshRepository.mockReturnValue(running.promise as never);

      results.length = 0;

      const dialog = await openAddDialog(target);

      dialog.querySelector<HTMLElement>('.mndw-add__check-now')?.click();
      await vi.waitFor(() => expect(line(target)).toBeNull());

      running.resolve({});
      await vi.waitFor(() => expect(line(target)).toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(line(target)).toBeNull();

      services.hostOverlay.closeAll();
      void unmount(component);
    });

    it('does not show, or speak, the old failure while the stored result of a check that worked is on its way', async () => {
      const client = clientWith([plugin()]);
      const arrival = deferred<ReturnType<typeof failedCatalog>>();
      let reads = 0;

      client.getRepositoryCatalog.mockImplementation(() => {
        reads += 1;

        return reads === 1 ? Promise.resolve(failedCatalog('unreachable')) : arrival.promise;
      });

      const {component, target} = await mountManager(client);

      await vi.waitFor(() => expect(reads).toBeGreaterThan(1));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(line(target)).toBeNull();
      expect(target.querySelector('.mndw-installed__announcer + [role="status"]')?.textContent?.trim()).toBe('');

      arrival.resolve(failedCatalog('ok'));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(line(target)).toBeNull();
      expect(target.querySelector('.mndw-installed__announcer + [role="status"]')?.textContent?.trim()).toBe('');

      void unmount(component);
    });

    it('stands under the strip of updates when updates are known from before', async () => {
      const offered = (name: string) =>
        plugin({
          name,
          label: name,
          source: 'registry',
          version: '1.0.0',
          repositoryUpdate: {version: '1.1.0', reviewRequired: false},
        });
      const client = clientWith([offered('alpha'), offered('bravo')]);

      client.getRepositoryCatalog.mockResolvedValue(failedCatalog('unreachable'));

      const {component, target} = await mountManager(client);

      await vi.waitFor(() => expect(line(target)).not.toBeNull());

      expect(target.querySelector('.mndw-installed__updates-bar')?.nextElementSibling).toBe(line(target));

      void unmount(component);
    });
  });

  describe('a file dropped on the page', () => {
    const fileDrop = (type: string, files: boolean): DragEvent => {
      const event = new DragEvent(type, {bubbles: true, cancelable: true});

      Object.defineProperty(event, 'dataTransfer', {value: {types: files ? ['Files'] : ['text/plain'], files: []}});

      return event;
    };

    it('does nothing and keeps the browser from opening the file', async () => {
      const client = clientWith([plugin()]);
      const {component, target} = await mountManager(client);
      const over = fileDrop('dragover', true);
      const drop = fileDrop('drop', true);

      target.querySelector('.mndw-installed')?.dispatchEvent(over);
      target.querySelector('.mndw-installed')?.dispatchEvent(drop);

      expect(over.defaultPrevented).toBe(true);
      expect(drop.defaultPrevented).toBe(true);
      expect((over.dataTransfer as unknown as {dropEffect?: string}).dropEffect).toBe('none');
      expect(client.uploadPlugin.mock.calls).toHaveLength(0);
      expect(uploadLine(target)).toBeNull();

      void unmount(component);
    });

    it('leaves a drag alone that something else already took, such as another drop zone', async () => {
      const {component, target} = await mountManager(clientWith([plugin()]));
      const zone = document.createElement('div');
      const over = fileDrop('dragover', true);

      target.appendChild(zone);

      zone.addEventListener(
        'dragover',
        (event) => {
          event.preventDefault();

          (event.dataTransfer as unknown as {dropEffect: string}).dropEffect = 'copy';
        },
      );
      zone.dispatchEvent(over);

      expect((over.dataTransfer as unknown as {dropEffect?: string}).dropEffect).toBe('copy');

      void unmount(component);
    });

    it('leaves a drag that carries no file alone', async () => {
      const {component, target} = await mountManager(clientWith([plugin()]));
      const drop = fileDrop('drop', false);

      target.querySelector('.mndw-installed')?.dispatchEvent(drop);

      expect(drop.defaultPrevented).toBe(false);

      void unmount(component);
    });

    it('stops guarding once the page is left', async () => {
      const {component, target} = await mountManager(clientWith([plugin()]));

      await unmount(component);
      target.remove();

      const drop = fileDrop('drop', true);

      document.body.dispatchEvent(drop);

      expect(drop.defaultPrevented).toBe(false);
    });
  });

  describe('compact list actions', () => {
    it('enables a disabled plugin from its switch at once, with no confirmation', async () => {
      const client = clientWith([plugin({enabled: false})]);
      const {component, target} = await mountManager(client);

      target.querySelector<HTMLElement>('.mndw-installed__toggle')?.click();

      await vi.waitFor(() => expect(client.enablePlugin.mock.calls).toContainEqual(['network-tools']));
      expect(target.querySelector('.mndw-installed__confirmation')).toBeNull();

      void unmount(component);
    });

    it('shows a loading line while checking package candidates', async () => {
      const client = clientWith([plugin()]);
      let resolvePackages: ((packages: string[]) => void) | undefined;

      client.getDeletePackages.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolvePackages = resolve;
          }),
      );

      const {component, target} = await mountManager(client);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();

      await vi.waitFor(() =>
        expect(target.querySelector<MndwSpinner>('.mndw-installed__delete-package-loading')?.label).toContain(
          hostT('app.loading'),
        )
      );

      if (resolvePackages === undefined) {
        throw new Error('package candidate request did not start');
      }

      resolvePackages(['curl']);
      await vi.waitFor(() => expect(target.querySelector('.mndw-installed__delete-package-loading')).toBeNull());
      expect(target.querySelector('.mndw-installed__delete-package-names')?.textContent).toContain('curl');

      void unmount(component);
    });

    it('shows a check-failed message when package candidates cannot load', async () => {
      const client = clientWith([plugin()]);

      client.getDeletePackages.mockRejectedValue(new Error('offline'));

      const {component, target} = await mountManager(client);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();

      await vi.waitFor(() =>
        expect(target.querySelector('.mndw-installed__delete-package-error')?.textContent).toContain(
          'The device could not check which packages this plugin can remove.',
        )
      );

      void unmount(component);
    });

    it('deletes through the button of the expanded row only after the confirmation, keeping focus on it', async () => {
      const client = clientWith([plugin()]);
      const {component, target} = await mountManager(client);
      const storagePrefix = `${PLUGIN_STORAGE_PREFIX}:network-tools:`;

      localStorage.setItem(`${storagePrefix}shared:settings`, 'remove');
      localStorage.setItem(`${storagePrefix}instance:network-tools:1:settings`, 'remove');

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();

      expect(client.deletePlugin.mock.calls).toHaveLength(0);
      await vi.waitFor(() => expect(client.getDeletePackages.mock.calls).toContainEqual(['network-tools']));
      expect(target.querySelector('.mndw-installed__delete-packages')).toBeNull();
      // Delete leaves the details while the confirmation is open: focus goes to Cancel and comes back.
      await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('.mndw-installed__cancel')));

      target.querySelector<HTMLElement>('.mndw-installed__cancel')?.click();
      flushSync();

      await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('.mndw-installed__delete')));

      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(client.deletePlugin.mock.calls).toContainEqual([
          'network-tools',
          {deleteData: true, deletePackages: false, packages: []},
        ])
      );
      await vi.waitFor(() => expect(localStorage.getItem(`${storagePrefix}shared:settings`)).toBeNull());
      expect(localStorage.getItem(`${storagePrefix}instance:network-tools:1:settings`)).toBeNull();

      void unmount(component);
    });

    it('waits for the move of the old plugin data before it deletes with the data', async () => {
      const client = clientWith([plugin()]);
      const fill = deferred<void>();

      const fillSpy = vi.spyOn(services.sharedStorage, 'fill').mockReturnValue(fill.promise);
      const {component, target} = await mountManager(client);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      await vi.waitFor(() => expect(client.getDeletePackages.mock.calls).toContainEqual(['network-tools']));
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();
      await vi.waitFor(() => expect(fillSpy).toHaveBeenCalled());

      expect(client.deletePlugin.mock.calls).toHaveLength(0);

      fill.resolve(undefined);

      await vi.waitFor(() => expect(client.deletePlugin.mock.calls).toHaveLength(1));

      void unmount(component);
    });

    it('keeps the plugin data only when the delete-data checkbox is unchecked', async () => {
      const client = clientWith([plugin()]);
      const {component, target} = await mountManager(client);
      const storagePrefix = `${PLUGIN_STORAGE_PREFIX}:network-tools:`;

      localStorage.setItem(`${storagePrefix}shared:settings`, 'keep');
      localStorage.setItem(`${storagePrefix}instance:network-tools:1:settings`, 'keep');
      client.listPlugins.mockResolvedValue([]);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();

      await vi.waitFor(() => expect(target.querySelector('.mndw-installed__confirmation')).not.toBeNull());
      await vi.waitFor(() => expect(client.getDeletePackages.mock.calls).toContainEqual(['network-tools']));

      const deleteData = target.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__delete-data');

      if (deleteData === null) {
        throw new Error('delete-data checkbox is missing');
      }

      expect(deleteData.checked).toBe(true);
      deleteData.click();
      flushSync();
      expect(deleteData.checked).toBe(false);

      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(client.deletePlugin.mock.calls).toContainEqual([
          'network-tools',
          {deleteData: false, deletePackages: false, packages: []},
        ])
      );
      await vi.waitFor(() => expect(target.querySelector('[data-plugin="network-tools"]')).toBeNull());
      expect(localStorage.getItem(`${storagePrefix}shared:settings`)).toBe('keep');
      expect(localStorage.getItem(`${storagePrefix}instance:network-tools:1:settings`)).toBe('keep');

      void unmount(component);
    });

    it('lists safe package names by default and reports removed, refused, and failed packages', async () => {
      const client = clientWith([plugin()]);

      client.getDeletePackages.mockResolvedValue(['ca-bundle', 'shared-lib', 'broken-lib']);
      client.deletePlugin.mockResolvedValue({
        cleanup: 'none',
        dataKept: false,
        historyKept: false,
        packages: [
          {name: 'ca-bundle', status: 'removed'},
          {name: 'shared-lib', status: 'refused'},
          {name: 'broken-lib', status: 'failed'},
        ],
      });

      const {component, target} = await mountManager(client);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();

      await vi.waitFor(() => expect(target.querySelector('.mndw-installed__confirmation')).not.toBeNull());
      await vi.waitFor(() => expect(client.getDeletePackages.mock.calls).toContainEqual(['network-tools']));
      await vi.waitFor(() => expect(target.querySelector('.mndw-installed__delete-packages')).not.toBeNull());

      const deleteData = target.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__delete-data');
      const deletePackages = target.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__delete-packages');

      expect(deleteData?.checked).toBe(true);
      expect(deletePackages?.checked).toBe(true);
      expect(target.querySelector('.mndw-installed__delete-package-names')?.textContent)
        .toContain('ca-bundle, shared-lib, broken-lib');

      client.listPlugins.mockResolvedValue([]);
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(client.deletePlugin.mock.calls).toContainEqual([
          'network-tools',
          {deleteData: true, deletePackages: true, packages: ['ca-bundle', 'shared-lib', 'broken-lib']},
        ])
      );
      await vi.waitFor(() => {
        const notice = target.querySelector('.mndw-plugin-manager__notice')?.textContent ?? '';

        expect(notice).toContain('Removed from the device: ca-bundle.');
        expect(notice).toContain('Kept on the device because something still needs them: shared-lib.');
        expect(notice).toContain('Could not remove from the device: broken-lib.');
      });
      expect(target.querySelector('.mndw-plugin-manager__notice')?.classList.contains('mndw-alert--warning')).toBe(
        true,
      );

      void unmount(component);
    });

    it('styles full package removal success as success', async () => {
      const client = clientWith([plugin()]);

      client.getDeletePackages.mockResolvedValue(['curl']);
      client.deletePlugin.mockResolvedValue({
        cleanup: 'none',
        dataKept: false,
        historyKept: false,
        packages: [{name: 'curl', status: 'removed'}],
      });

      const {component, target} = await mountManager(client);

      client.listPlugins.mockResolvedValue([]);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      await vi.waitFor(() => expect(target.querySelector('.mndw-installed__delete-packages')).not.toBeNull());

      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(target.querySelector('.mndw-plugin-manager__notice')?.classList.contains('mndw-alert--success')).toBe(
          true,
        )
      );

      void unmount(component);
    });

    it('keeps listed packages when the delete-packages checkbox is unchecked', async () => {
      const client = clientWith([plugin()]);

      client.getDeletePackages.mockResolvedValue(['curl', 'jq']);

      const {component, target} = await mountManager(client);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();

      await vi.waitFor(() => expect(client.getDeletePackages.mock.calls).toContainEqual(['network-tools']));
      await vi.waitFor(() => expect(target.querySelector('.mndw-installed__delete-packages')).not.toBeNull());

      const checkbox = target.querySelector<HTMLElement & {checked: boolean}>('.mndw-installed__delete-packages');

      if (checkbox === null) {
        throw new Error('delete-packages checkbox is missing');
      }

      checkbox.click();
      flushSync();
      client.listPlugins.mockResolvedValue([]);
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(client.deletePlugin.mock.calls).toContainEqual([
          'network-tools',
          {deleteData: true, deletePackages: false, packages: ['curl', 'jq']},
        ])
      );
      await vi.waitFor(() =>
        expect(target.querySelector('.mndw-plugin-manager__notice')?.textContent)
          .toContain('Kept on the device: curl, jq.')
      );
      expect(target.querySelector('.mndw-plugin-manager__notice')?.classList.contains('mndw-alert--warning')).toBe(
        true,
      );

      void unmount(component);
    });

    it('sends the history choice for a plugin that declares history', async () => {
      const client = clientWith([plugin({review: {kind: 'service', historySeries: 1}})]);
      const {component, target} = await mountManager(client);

      client.listPlugins.mockResolvedValue([]);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__delete-history')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(client.deletePlugin.mock.calls).toContainEqual([
          'network-tools',
          {deleteData: true, deletePackages: false, packages: [], deleteHistory: false},
        ])
      );

      void unmount(component);
    });

    it('checks the history box again at each confirmation', async () => {
      const client = clientWith([plugin({review: {kind: 'service', historySeries: 1}})]);
      const {component, target} = await mountManager(client);

      client.listPlugins.mockResolvedValue([]);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__delete-history')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__cancel')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(client.deletePlugin.mock.calls).toContainEqual([
          'network-tools',
          {deleteData: true, deletePackages: false, packages: [], deleteHistory: true},
        ])
      );

      void unmount(component);
    });

    it('says in one line that the history of a deleted plugin is still there and goes later', async () => {
      const client = clientWith([plugin({review: {kind: 'service', historySeries: 1}})]);

      client.deletePlugin.mockResolvedValue({cleanup: 'none', dataKept: false, packages: [], historyKept: true});

      const {component, target} = await mountManager(client);

      client.listPlugins.mockResolvedValue([]);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(target.querySelector('.mndw-plugin-manager__notice')?.textContent).toContain(
          'Its history is still on the device and will be deleted soon.',
        )
      );

      void unmount(component);
    });

    it('shows a warning when the daemon deletes the plugin but cannot remove its data', async () => {
      const client = clientWith([plugin()]);
      const storagePrefix = `${PLUGIN_STORAGE_PREFIX}:network-tools:`;

      client.deletePlugin.mockResolvedValue({cleanup: 'none', dataKept: true, packages: [], historyKept: false});

      const {component, target} = await mountManager(client);

      localStorage.setItem(`${storagePrefix}shared:settings`, 'remove');
      localStorage.setItem(`${storagePrefix}instance:network-tools:1:settings`, 'remove');
      client.listPlugins.mockResolvedValue([]);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(target.querySelector('.mndw-alert--warning:not(.mndw-plugin-risk-warning)')?.textContent).toContain(
          'not all of its saved data',
        )
      );
      await vi.waitFor(() => expect(target.querySelector('[data-plugin="network-tools"]')).toBeNull());
      expect(localStorage.getItem(`${storagePrefix}shared:settings`)).toBeNull();
      expect(localStorage.getItem(`${storagePrefix}instance:network-tools:1:settings`)).toBeNull();

      void unmount(component);
    });

    it.each(['failed', 'timeout'] as const)('shows a device-settings warning for cleanup %s', async (cleanup) => {
      const client = clientWith([plugin({review: {kind: 'exec', removeCommand: 'backend/remove.sh'}})]);

      client.deletePlugin.mockResolvedValue({cleanup, dataKept: false, packages: [], historyKept: false});

      const {component, target} = await mountManager(client);

      client.listPlugins.mockResolvedValue([]);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() => expect(target.textContent).toContain('may not have undone all its device settings'));

      void unmount(component);
    });

    it('clears browser storage when an ambiguous delete reconciles to gone', async () => {
      const client = clientWith([plugin()]);
      const storagePrefix = `${PLUGIN_STORAGE_PREFIX}:network-tools:`;
      const {component, target} = await mountManager(client);

      localStorage.setItem(`${storagePrefix}shared:settings`, 'remove');
      localStorage.setItem(`${storagePrefix}instance:network-tools:1:settings`, 'remove');
      client.deletePlugin.mockRejectedValue(new TypeError('fetch failed'));
      client.listPlugins.mockResolvedValue([]);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() => expect(target.querySelector('[data-plugin="network-tools"]')).toBeNull());
      expect(client.deletePlugin.mock.calls).toContainEqual([
        'network-tools',
        {deleteData: true, deletePackages: false, packages: []},
      ]);
      expect(localStorage.getItem(`${storagePrefix}shared:settings`)).toBeNull();
      expect(localStorage.getItem(`${storagePrefix}instance:network-tools:1:settings`)).toBeNull();

      void unmount(component);
    });

    it('returns focus to Delete when a confirmed delete fails and the row stays', async () => {
      const client = clientWith([plugin()]);

      client.deletePlugin.mockRejectedValue(new Error('Delete failed'));

      const {component, target} = await mountManager(client);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__delete')?.click();
      flushSync();
      target.querySelector<HTMLElement>('.mndw-installed__confirm')?.click();

      await vi.waitFor(() =>
        expect(target.querySelector('[data-plugin] [slot="status"] > .mndw-alert--danger')?.textContent)
          .toContain('Delete failed')
      );
      expect(target.querySelector('.mndw-installed__confirmation')).toBeNull();
      await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('.mndw-installed__delete')));

      void unmount(component);
    });

    it('restarts a running backend from the button of the expanded row', async () => {
      const client = clientWith([plugin({
        review: {kind: 'service'},
        runtime: {state: 'ready', restartCount: 0, consecutiveFailures: 0},
      })]);
      const {component, target} = await mountManager(client);

      await expandRows(target);
      target.querySelector<HTMLElement>('.mndw-installed__restart')?.click();

      await vi.waitFor(() => expect(client.restartPlugin.mock.calls).toContainEqual(['network-tools']));

      void unmount(component);
    });

    it('keeps the row in place after a failed action and shows its error without expanding', async () => {
      const client = clientWith([plugin({name: 'alpha', label: 'Alpha'}), plugin({name: 'zulu', label: 'Zulu'})]);

      client.disablePlugin.mockRejectedValue(new Error('Disable failed'));

      const {component, target} = await mountManager(client);

      target.querySelector<HTMLElement>('[data-plugin="zulu"] .mndw-installed__toggle')?.click();

      await vi.waitFor(() =>
        expect(target.querySelector('[data-plugin="zulu"] [slot="status"] > .mndw-alert--danger')?.textContent)
          .toContain(
            'Disable failed',
          )
      );
      expect(Array.from(target.querySelectorAll('.mndw-installed__identity')).map((node) => node.textContent?.trim()))
        .toEqual(['Alpha', 'Zulu']);
      expect(target.querySelector('.mndw-installed__details')).toBeNull();

      void unmount(component);
    });
  });
  describe('deciding an uploaded update in the dialog', () => {
    async function dialogButton(selector: '.mndw-approval__deny' | '.mndw-approval__approve'): Promise<HTMLElement> {
      await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
      // The focus trap takes the dialog a frame after it opens.
      await nextFrame();
      await nextFrame();

      return document.querySelector<HTMLElement>(selector) as HTMLElement;
    }

    async function focusRow(target: HTMLElement, name: string): Promise<MndwAccordionItem> {
      const row = target.querySelector<MndwAccordionItem>(`[data-plugin="${name}"]`) as MndwAccordionItem;

      await row.updateComplete;
      row.focus();
      await vi.waitFor(() => expect(document.activeElement).toBe(row));

      return row;
    }

    it('does not scroll to the plugin and leaves focus on its row when the update is rejected', async () => {
      const client = clientWith([plugin()]);

      client.uploadPlugin.mockResolvedValue({status: 'update', entry: withPendingUpdate(plugin())});

      const {component, target} = await mountManager(client);
      const row = await focusRow(target, 'network-tools');
      const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');
      const focused = vi.spyOn(HTMLElement.prototype, 'focus');

      try {
        chooseZip(target);

        const deny = await dialogButton('.mndw-approval__deny');

        // Opening the dialog moves focus into it; what matters is how focus comes back.
        focused.mockClear();
        deny.click();
        await vi.waitFor(() => expect(client.denyPlugin.mock.calls).toContainEqual(['network-tools', UPDATE_DIGEST]));
        await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).toBeNull());
        await vi.waitFor(() => expect(document.activeElement).toBe(row));

        expect(scrolled).not.toHaveBeenCalled();
        // The overlay's own restore calls focus() with no options, which scrolls to the row in a browser.
        expect(focused.mock.calls.filter(([options]) => options?.preventScroll !== true)).toEqual([]);
      } finally {
        scrolled.mockRestore();
        focused.mockRestore();
        void unmount(component);
      }
    });

    it('moves focus to the button "Add plugin", not the page body, when nothing held focus before a rejected update', async () => {
      const client = clientWith([plugin()]);

      client.uploadPlugin.mockResolvedValue({status: 'update', entry: withPendingUpdate(plugin())});

      const {component, target} = await mountManager(client);
      const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');

      try {
        (document.activeElement as HTMLElement | null)?.blur();
        chooseZip(target);
        (await dialogButton('.mndw-approval__deny')).click();
        await vi.waitFor(() => expect(client.denyPlugin.mock.calls).toHaveLength(1));
        await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).toBeNull());
        await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('.mndw-plugin-manager__add')));

        expect(scrolled).not.toHaveBeenCalled();
      } finally {
        scrolled.mockRestore();
        void unmount(component);
      }
    });

    it('scrolls to the updated row, rings it for a moment and takes the ring away', async () => {
      const client = clientWith([plugin()]);

      client.uploadPlugin.mockResolvedValue({status: 'update', entry: withPendingUpdate(plugin())});

      const {component, target} = await mountManager(client);
      const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');

      try {
        client.listPlugins.mockResolvedValue([plugin({version: '1.1.0'})]);
        chooseZip(target);
        (await dialogButton('.mndw-approval__approve')).click();

        const ringed = '[data-plugin="network-tools"].mndw-installed__item--updated';

        await vi.waitFor(() => expect(target.querySelector(ringed)).not.toBeNull());

        const row = target.querySelector<MndwAccordionItem>('[data-plugin="network-tools"]');

        expect(scrolled.mock.contexts).toContain(row);
        await vi.waitFor(() => expect(target.querySelector(ringed)).toBeNull(), {timeout: 3000});
      } finally {
        scrolled.mockRestore();
        void unmount(component);
      }
    });

    it('rings the row when the update is approved from the waiting list too', async () => {
      const client = clientWith([withPendingUpdate(plugin())]);
      const {component, target} = await mountManager(client);

      client.listPlugins.mockResolvedValue([plugin({version: '1.1.0'})]);
      await review(target);
      decideInDialog('approve');
      await vi.waitFor(() =>
        expect(target.querySelector('[data-plugin="network-tools"].mndw-installed__item--updated')).not.toBeNull()
      );

      void unmount(component);
    });

    it('does not ring or reveal the row of a first install that is approved', async () => {
      const client = clientWith([plugin({approval: 'pending', enabled: false})]);
      const {component, target} = await mountManager(client);
      const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');

      try {
        // The list changes with the approval: the read before the request still sees the plugin waiting.
        client.approvePlugin.mockImplementation(() => {
          client.listPlugins.mockResolvedValue([plugin()]);

          return Promise.resolve(plugin());
        });
        await review(target);
        decideInDialog('approve');
        await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toHaveLength(1));
        await vi.waitFor(() => expect(target.querySelector('[data-plugin="network-tools"]')).not.toBeNull());

        expect(target.querySelector('.mndw-installed__item--updated')).toBeNull();
        expect(scrolled).not.toHaveBeenCalled();
      } finally {
        scrolled.mockRestore();
        void unmount(component);
      }
    });

    it('draws the ring with palette tokens and holds it still under reduced motion', () => {
      const source = readFileSync(resolvePath(__dirname, 'PluginRow.svelte'), 'utf8');
      const ring = source.match(/\.mndw-installed__item--updated\s*\{([^}]*)\}/u)?.[1] ?? '';
      const reduced = source.match(
        /@media \(prefers-reduced-motion: reduce\) \{\s*\.mndw-installed__item--updated\s*\{([^}]*)\}/u,
      )?.[1] ?? '';

      expect(ring).toContain('outline: 2px solid var(--mndw-accent);');
      expect(ring).toContain('animation: mndw-installed-updated 1.6s ease-out;');
      expect(reduced).toContain('animation: none;');
      expect(source).not.toMatch(/mndw-installed-updated[\s\S]*#[0-9a-fA-F]{3,8}/u);
    });
  });

  describe('after an upload', () => {
    it('opens the new plugin row after an upload, scrolls to it and moves focus to its trigger', async () => {
      const client = clientWith([plugin()]);
      const fresh = plugin({name: 'fresh', label: 'Fresh Plugin'});

      client.uploadPlugin.mockResolvedValue({status: 'installed', entry: fresh});

      const {component, target} = await mountManager(client);
      const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView');

      try {
        client.listPlugins.mockResolvedValue([plugin(), fresh]);
        chooseZip(target);

        await vi.waitFor(() => expect(target.querySelector('[data-plugin="fresh"]')).not.toBeNull());

        const row = target.querySelector<MndwAccordionItem>('[data-plugin="fresh"]');

        expect(row?.open).toBe(true);
        expect(row?.querySelector('.mndw-installed__details')).not.toBeNull();
        expect(scrolled.mock.contexts).toContain(row);
        // Focus inside the item's shadow root shows on the document as the item itself.
        await vi.waitFor(() => {
          expect(document.activeElement).toBe(row);
          expect(row?.shadowRoot?.activeElement).toBe(row?.shadowRoot?.querySelector('[part="trigger"]'));
        });
      } finally {
        scrolled.mockRestore();
        void unmount(component);
      }
    });
  });

  describe('the full-access warning of a first install', () => {
    const fresh = (backend: boolean, digest?: string): PluginListEntry =>
      plugin({
        name: 'fresh',
        label: 'Fresh',
        approval: 'pending',
        enabled: false,
        ...(digest === undefined ? {} : {installDigest: digest}),
        ...(backend ? {backend: {routes: {status: {transport: 'http', method: 'GET', path: 'status'}}}} : {}),
      } as Partial<PluginListEntry>);

    it.each(
      [
        ['a file', true],
        ['a file', false],
        ['the catalog', true],
        ['the catalog', false],
      ] as const,
    )('stands in the approval dialog of a first install from %s, backend: %s', async (source, backend) => {
      const client = clientWith([plugin()]);

      client.uploadPlugin.mockResolvedValue({status: 'pending', entry: fresh(backend)});
      client.installFromRepository.mockResolvedValue({status: 'pending', entry: fresh(backend)});
      client.getRepositoryCatalog.mockResolvedValue({
        ...catalogFixture,
        plugins: catalogFixture.plugins.filter((row) => row.name === 'sample-widget'),
      });

      const {component, target} = await mountManager(client);

      if (source === 'a file') {
        chooseZip(target);
        flushSync();
      } else {
        const dialog = await openAddDialog(target);

        await vi.waitFor(() => expect(dialog.querySelector('.mndw-add__row')).not.toBeNull());
        dialog.querySelector<HTMLElement>('[data-name="sample-widget"] .mndw-add__install')?.click();
      }

      await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).not.toBeNull());

      expect(document.querySelector('.mndw-approval .mndw-plugin-risk-warning')?.textContent).toContain(
        'Plugins run with full access.',
      );
      // Nothing was approved by opening it.
      expect(client.approvePlugin.mock.calls).toHaveLength(0);

      void unmount(component);
    });

    it('stands in the dialog that Review opens for a first install that waits in the list', async () => {
      const client = clientWith([plugin(), fresh(false)]);
      const {component, target} = await mountManager(client);

      await review(target, 'fresh');

      expect(document.querySelector('.mndw-approval .mndw-plugin-risk-warning')).not.toBeNull();
      expect(target.querySelector('.mndw-plugin-risk-warning')).toBeNull();

      void unmount(component);
    });
  });

  describe('the approval dialog follows its plugin', () => {
    const fresh = (over: Partial<PluginListEntry> = {}): PluginListEntry =>
      plugin({name: 'fresh', label: 'Fresh', approval: 'pending', enabled: false, ...over});
    const toastTexts = (): string[] => toast.toasts.map((item) => item.message);
    const dialogOpen = (): boolean => document.querySelector('.mndw-approval') !== null;
    const swap = async (list: PluginListEntry[]): Promise<void> => {
      applyPluginListSnapshot(list);
      flushSync();
      await tick();
    };
    const activeIn = (target: HTMLElement): boolean => target.contains(document.activeElement);

    it('closes with a notice when another file was uploaded under the name, and approves nothing', async () => {
      const client = clientWith([fresh(), plugin()]);
      const {component, target} = await mountManager(client);

      await review(target, 'fresh');
      await swap([fresh({version: '6.6.6', installedAt: '2026-12-30T10:00:00Z'}), plugin()]);

      await vi.waitFor(() => expect(dialogOpen()).toBe(false));
      expect(toastTexts()).toContain('The plugin changed. Review it again.');
      expect(client.approvePlugin.mock.calls).toHaveLength(0);

      void unmount(component);
    });

    it('closes with a notice when the plugin is gone or decided elsewhere', async () => {
      const gone = clientWith([fresh(), plugin()]);
      const first = await mountManager(gone);

      await review(first.target, 'fresh');
      await swap([plugin()]);

      await vi.waitFor(() => expect(dialogOpen()).toBe(false));
      expect(toastTexts()).toContain('This plugin was already decided.');

      void unmount(first.component);
      toast.clear();

      const decided = clientWith([fresh(), plugin()]);
      const second = await mountManager(decided);

      await review(second.target, 'fresh');
      await swap([fresh({approval: 'approved', enabled: true}), plugin()]);

      await vi.waitFor(() => expect(dialogOpen()).toBe(false));
      expect(toastTexts()).toContain('This plugin was already decided.');
      expect(decided.approvePlugin.mock.calls).toHaveLength(0);

      void unmount(second.component);
    });

    it('closes with the update notices when the staged update is replaced or decided elsewhere', async () => {
      const client = clientWith([withPendingUpdate(plugin()), plugin({name: 'other', label: 'Other'})]);
      const {component, target} = await mountManager(client);

      await review(target, 'network-tools');
      await swap([withPendingUpdate(plugin(), {digest: 'b'.repeat(64)}), plugin({name: 'other', label: 'Other'})]);

      await vi.waitFor(() => expect(dialogOpen()).toBe(false));
      expect(toastTexts()).toContain('The update changed. Review it again.');

      toast.clear();
      await nextFrame();
      await review(target, 'network-tools');
      await swap([plugin(), plugin({name: 'other', label: 'Other'})]);

      await vi.waitFor(() => expect(dialogOpen()).toBe(false));
      expect(toastTexts()).toContain('This update was already decided.');
      expect(client.approvePlugin.mock.calls).toHaveLength(0);
      expect(client.denyPlugin.mock.calls).toHaveLength(0);

      void unmount(component);
    });

    it('sends the digest of the update the person saw, even when a newer one lands as they press Approve', async () => {
      const client = clientWith([withPendingUpdate(plugin())]);
      const {component, target} = await mountManager(client);

      await review(target, 'network-tools');
      // The press and the new list arrive in the same moment: the dialog has already answered.
      decideInDialog('approve');
      applyPluginListSnapshot([withPendingUpdate(plugin(), {digest: 'b'.repeat(64)})]);
      flushSync();

      await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toHaveLength(1));
      expect(client.approvePlugin.mock.calls).toContainEqual(['network-tools', UPDATE_DIGEST]);

      void unmount(component);
    });

    it('sends the first-install digest the person saw without another list read', async () => {
      const installDigest = 'a'.repeat(64);
      const client = clientWith([fresh({installDigest}), plugin()]);
      const {component, target} = await mountManager(client);

      client.listPlugins.mockClear();
      await review(target, 'fresh');
      decideInDialog('approve');
      applyPluginListSnapshot([fresh({installDigest: 'b'.repeat(64)}), plugin()]);
      flushSync();

      await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toHaveLength(1));
      expect(client.approvePlugin.mock.calls).toContainEqual(['fresh', undefined, installDigest]);
      expect(client.listPlugins.mock.calls).toHaveLength(1);

      void unmount(component);
    });

    it.each(['a file', 'the catalog'] as const)(
      'sends the upload answer digest for a first install from %s',
      async (source) => {
        const installDigest = 'a'.repeat(64);
        const client = clientWith([plugin()]);

        client.uploadPlugin.mockResolvedValue({status: 'pending', entry: fresh({installDigest})});
        client.installFromRepository.mockResolvedValue({status: 'pending', entry: fresh({installDigest})});
        client.getRepositoryCatalog.mockResolvedValue({
          ...catalogFixture,
          plugins: catalogFixture.plugins.filter((row) => row.name === 'sample-widget'),
        });

        const {component, target} = await mountManager(client);

        if (source === 'a file') {
          chooseZip(target);
          flushSync();
        } else {
          await installFromAddDialog(target, 'sample-widget');
        }

        await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).not.toBeNull());
        decideInDialog('approve');

        await vi.waitFor(() =>
          expect(client.approvePlugin.mock.calls).toContainEqual(['fresh', undefined, installDigest])
        );

        void unmount(component);
      },
    );

    it.each(
      [
        [
          'a file',
          409,
          'CONFLICT',
          [plugin(), fresh({installDigest: 'b'.repeat(64)})],
          'The plugin changed. Review it again.',
        ],
        ['the catalog', 404, 'NOT_FOUND', [plugin()], 'This plugin was already decided.'],
      ] as const,
    )(
      'shows a fresh list result after a refused upload decision from %s',
      async (source, status, code, latest, text) => {
        const installDigest = 'a'.repeat(64);
        const client = clientWith([plugin()]);

        client.uploadPlugin.mockResolvedValue({status: 'pending', entry: fresh({installDigest})});
        client.installFromRepository.mockResolvedValue({status: 'pending', entry: fresh({installDigest})});
        client.approvePlugin.mockRejectedValue(new MgmtError('daemon refused the decision', code, undefined, status));
        client.getRepositoryCatalog.mockResolvedValue({
          ...catalogFixture,
          plugins: catalogFixture.plugins.filter((row) => row.name === 'sample-widget'),
        });

        const {component, target} = await mountManager(client);

        if (source === 'a file') {
          chooseZip(target);
          flushSync();
        } else {
          await installFromAddDialog(target, 'sample-widget');
        }

        await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).not.toBeNull());
        client.listPlugins.mockClear();
        client.listPlugins.mockResolvedValue([...latest]);
        decideInDialog('approve');

        await vi.waitFor(() =>
          expect(client.approvePlugin.mock.calls).toContainEqual(['fresh', undefined, installDigest])
        );
        expect(client.listPlugins.mock.calls).toHaveLength(1);

        if (latest.some((item) => item.name === 'fresh')) {
          await vi.waitFor(() =>
            expect(target.querySelector('[data-plugin="fresh"] [role="alert"]')?.textContent).toContain(text)
          );
          expect(toast.toasts.map((item) => item.message)).not.toContain(text);
        } else {
          await vi.waitFor(() => expect(toast.toasts.map((item) => item.message)).toContain(text));
          expect(target.querySelector('[data-plugin="fresh"]')).toBeNull();

          applyPluginListSnapshot([fresh({installDigest: 'c'.repeat(64)}), plugin()]);
          flushSync();
          await vi.waitFor(() => expect(target.querySelector('[data-plugin="fresh"]')).not.toBeNull());
          expect(target.querySelector('[data-plugin="fresh"]')?.textContent).not.toContain(text);
        }

        void unmount(component);
      },
    );

    it.each(
      [
        [409, 'CONFLICT', [plugin(), fresh({installDigest: 'b'.repeat(64)})], 'The plugin changed. Review it again.'],
        [404, 'NOT_FOUND', [plugin()], 'This plugin was already decided.'],
      ] as const,
    )(
      'tells a refusal (%s) of the decision after an install from "Add plugin" once, not in the closed dialog',
      async (status, code, latest, text) => {
        const installDigest = 'a'.repeat(64);
        const client = clientWith([plugin()]);

        client.installFromRepository.mockResolvedValue({status: 'pending', entry: fresh({installDigest})});
        client.approvePlugin.mockRejectedValue(new MgmtError('daemon refused the decision', code, undefined, status));
        client.getRepositoryCatalog.mockResolvedValue({
          ...catalogFixture,
          plugins: catalogFixture.plugins.filter((row) => row.name === 'sample-widget'),
        });

        const {component, target} = await mountManager(client);

        await installFromAddDialog(target, 'sample-widget');
        await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).not.toBeNull());
        client.listPlugins.mockResolvedValue([...latest]);
        decideInDialog('approve');

        await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toHaveLength(1));
        await vi.waitFor(() =>
          expect(
            toast.toasts.filter((item) => item.message === text).length
              + target.querySelectorAll('[data-plugin="fresh"] [role="alert"]').length,
          ).toBe(1)
        );
        await new Promise((resolve) => setTimeout(resolve, 50));

        // The dialog went away with the download, so it holds no second telling.
        expect(addDialog()).toBeNull();
        expect(
          toast.toasts.filter((item) => item.message === text).length
            + target.querySelectorAll('[data-plugin="fresh"] [role="alert"]').length,
        ).toBe(1);

        await openAddDialog(target);

        expect(addDialog()?.textContent).not.toContain(text);
        expect(addDialog()?.querySelector('.mndw-add__row-error')).toBeNull();

        void unmount(component);
      },
    );

    it.each(
      [
        [
          'approvePlugin',
          409,
          'CONFLICT',
          [fresh({installDigest: 'b'.repeat(64)}), plugin()],
          'The plugin changed. Review it again.',
        ],
        ['denyPlugin', 404, 'NOT_FOUND', [plugin()], 'This plugin was already decided.'],
      ] as const,
    )(
      're-reads after %s refuses a first-install decision and says what changed',
      async (method, status, code, latest, text) => {
        const installDigest = 'a'.repeat(64);
        const client = clientWith([fresh({installDigest}), plugin()]);

        client[method].mockRejectedValue(new MgmtError('daemon refused the decision', code, undefined, status));

        const {component, target} = await mountManager(client);

        client.listPlugins.mockClear();
        client.listPlugins.mockResolvedValue([...latest]);
        await review(target, 'fresh');
        decideInDialog(method === 'approvePlugin' ? 'approve' : 'deny');

        await vi.waitFor(() => expect(client[method].mock.calls).toContainEqual(['fresh', undefined, installDigest]));
        expect(client.listPlugins.mock.calls).toHaveLength(1);

        if (latest.some((item) => item.name === 'fresh')) {
          await vi.waitFor(() =>
            expect(target.querySelector('[data-plugin="fresh"] [role="alert"]')?.textContent).toContain(text)
          );
          expect(toast.toasts.map((item) => item.message)).not.toContain(text);
        } else {
          await vi.waitFor(() => expect(toast.toasts.map((item) => item.message)).toContain(text));
          expect(target.querySelector('[data-plugin="fresh"]')).toBeNull();

          applyPluginListSnapshot([fresh({installDigest: 'c'.repeat(64)}), plugin()]);
          flushSync();
          await vi.waitFor(() => expect(target.querySelector('[data-plugin="fresh"]')).not.toBeNull());
          expect(target.querySelector('[data-plugin="fresh"]')?.textContent).not.toContain(text);
        }

        void unmount(component);
      },
    );

    it('does not approve a first install when the daemon now holds another file under the name', async () => {
      const client = clientWith([fresh(), plugin()]);
      const {component, target} = await mountManager(client);

      await review(target, 'fresh');
      // Nothing told the page: a deny and a new upload send no event. Only the next read shows it.
      client.listPlugins.mockResolvedValue([fresh({version: '6.6.6', installedAt: '2026-12-30T10:00:00Z'}), plugin()]);
      decideInDialog('approve');

      await vi.waitFor(() => expect(toastTexts()).toContain('The plugin changed. Review it again.'));
      expect(client.approvePlugin.mock.calls).toHaveLength(0);
      expect(target.querySelector('[data-plugin="fresh"]')).not.toBeNull();

      void unmount(component);
    });

    it('shows a failed read before the approval in the row and approves nothing', async () => {
      const client = clientWith([fresh(), plugin()]);
      const {component, target} = await mountManager(client);

      await review(target, 'fresh');
      client.listPlugins.mockRejectedValue(new Error('Device is not answering'));
      decideInDialog('approve');

      await vi.waitFor(() =>
        expect(target.querySelector('[data-plugin="fresh"] [role="alert"]')?.textContent).toContain(
          'Device is not answering',
        )
      );
      expect(client.approvePlugin.mock.calls).toHaveLength(0);

      void unmount(component);
    });

    it('closes the dialog when the page is left, and sends nothing', async () => {
      const client = clientWith([fresh(), plugin()]);
      const {component, target} = await mountManager(client);

      await review(target, 'fresh');
      await unmount(component);

      await vi.waitFor(() => expect(dialogOpen()).toBe(false));
      expect(client.approvePlugin.mock.calls).toHaveLength(0);
    });

    it('opens one dialog for two quick presses, and none for a row that is busy with its decision', async () => {
      const client = clientWith([fresh(), plugin()]);
      const approved = deferred<PluginListEntry>();

      client.approvePlugin.mockReturnValue(approved.promise);

      const {component, target} = await mountManager(client);
      const button = target.querySelector<HTMLElement>('.mndw-installed__review');

      button?.click();
      button?.click();
      await vi.waitFor(() => expect(dialogOpen()).toBe(true));
      await nextFrame();
      await nextFrame();

      expect(document.querySelectorAll('.mndw-approval')).toHaveLength(1);

      decideInDialog('approve');
      await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toHaveLength(1));

      // The row is working now: a press on Review must not open the dialog, nor drop a second decision.
      target.querySelector<HTMLElement>('.mndw-installed__review')?.click();
      await nextFrame();
      await nextFrame();

      expect(dialogOpen()).toBe(false);

      approved.resolve(plugin({name: 'fresh', label: 'Fresh'}));
      void unmount(component);
    });

    it('keeps focus in the list when the approved plugin is drawn again without its Review button', async () => {
      const client = clientWith([fresh(), plugin()]);
      const {component, target} = await mountManager(client);

      await review(target, 'fresh');
      client.approvePlugin.mockImplementation(() => {
        client.listPlugins.mockResolvedValue([plugin({name: 'fresh', label: 'Fresh'}), plugin()]);

        return Promise.resolve(plugin({name: 'fresh', label: 'Fresh'}));
      });
      decideInDialog('approve');

      await vi.waitFor(() => expect(target.querySelector('[data-plugin="fresh"] .mndw-installed__review')).toBeNull());
      await vi.waitFor(() => expect(activeIn(target)).toBe(true));

      void unmount(component);
    });

    it('puts focus back on Review of the row when the dialog is closed with Escape', async () => {
      const client = clientWith([fresh(), plugin()]);
      const {component, target} = await mountManager(client);

      await review(target, 'fresh');
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, composed: true}),
      );

      await vi.waitFor(() => expect(dialogOpen()).toBe(false));
      await vi.waitFor(() =>
        expect(document.activeElement).toBe(target.querySelector('[data-plugin="fresh"] .mndw-installed__review'))
      );

      void unmount(component);
    });

    it('keeps focus in the list while the decision runs', async () => {
      const client = clientWith([fresh(), plugin()]);
      const approved = deferred<PluginListEntry>();

      client.approvePlugin.mockReturnValue(approved.promise);

      const {component, target} = await mountManager(client);

      await review(target, 'fresh');
      decideInDialog('approve');
      await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toHaveLength(1));

      expect(activeIn(target)).toBe(true);

      approved.resolve(plugin({name: 'fresh', label: 'Fresh'}));
      void unmount(component);
    });
  });

  describe('focus in the row of a refused plugin', () => {
    const bad = (): RefusedPlugin => ({
      name: 'bad',
      label: 'Bad',
      approval: 'approved',
      reason: {code: 'invalid'},
    } as RefusedPlugin);
    const focusedIs = (selector: string): boolean => document.activeElement?.matches(selector) === true;

    it('moves to Cancel when the confirmation opens and back to Delete when it is cancelled', async () => {
      const {component, target} = await mountManager(clientWith([plugin()], [bad()]));

      await expandRow(target, 'bad');
      target.querySelector<HTMLElement>('[data-plugin="bad"] .mndw-installed__delete')?.click();
      await vi.waitFor(() => expect(focusedIs('.mndw-installed__cancel')).toBe(true));

      target.querySelector<HTMLElement>('[data-plugin="bad"] .mndw-installed__cancel')?.click();
      await vi.waitFor(() => expect(focusedIs('.mndw-installed__delete')).toBe(true));

      void unmount(component);
    });

    it('does not drop focus to the page when a delete fails', async () => {
      const client = clientWith([plugin()], [bad()]);

      client.deletePlugin.mockRejectedValue(new MgmtError('Could not delete', 'INTERNAL', undefined, 500));

      const {component, target} = await mountManager(client);

      await expandRow(target, 'bad');
      target.querySelector<HTMLElement>('[data-plugin="bad"] .mndw-installed__delete')?.click();
      await vi.waitFor(() => expect(focusedIs('.mndw-installed__cancel')).toBe(true));

      target.querySelector<HTMLElement>('[data-plugin="bad"] .mndw-installed__confirm')?.click();
      await vi.waitFor(() => expect(client.deletePlugin.mock.calls).toHaveLength(1));
      await vi.waitFor(() => expect(target.querySelector('[data-plugin="bad"] [role="alert"]')).not.toBeNull());

      expect(document.activeElement).not.toBe(document.body);
      expect(target.contains(document.activeElement)).toBe(true);

      void unmount(component);
    });
  });

  describe('plugin catalog', () => {
    function catalogOf(...names: string[]): typeof catalogFixture {
      return {...catalogFixture, plugins: catalogFixture.plugins.filter((row) => names.includes(row.name))};
    }

    function installButton(name: string): HTMLElement & {disabled: boolean} {
      const button = addDialog()?.querySelector<HTMLElement & {disabled: boolean}>(
        `[data-name="${name}"] .mndw-add__install`,
      );

      if (button === null || button === undefined) {
        throw new Error(`no install button for ${name}`);
      }

      return button;
    }

    /** The manager drawn and the dialog "Add plugin" open on a catalog with these plugins. */
    async function mountWithCatalog(
      client: Mocked<MgmtClient>,
      names: string[],
    ): Promise<{component: ReturnType<typeof mount>; target: HTMLElement; dialog: HTMLElement}> {
      client.getRepositoryCatalog.mockResolvedValue(catalogOf(...names));

      const mounted = await mountManager(client);
      const dialog = await openAddDialog(mounted.target);

      await vi.waitFor(() => expect(dialog.querySelector('.mndw-add__row')).not.toBeNull());

      return {...mounted, dialog};
    }

    /** The tab flag as a signal, so a test can turn the tab on after the manager is drawn. */
    function mountOnTab(client: Mocked<MgmtClient>, shown: boolean): {
      component: ReturnType<typeof mount>;
      target: HTMLElement;
      show: (value: boolean) => void;
    } {
      const flag = new SvelteMap<string, boolean>([['active', shown]]);
      const target = document.createElement('div');

      document.body.appendChild(target);

      const component = mount(
        PluginManager,
        {
          target,
          context,
          props: {
            client,
            get active() {
              return flag.get('active') === true;
            },
          },
        },
      );

      return {component, target, show: (value) => flag.set('active', value)};
    }

    it('leaves the catalog off the page: the first thing is "Add plugin", and it opens a dialog of that name', async () => {
      const client = clientWith([plugin()]);

      client.getRepositoryCatalog.mockResolvedValue(catalogOf('sample-widget'));

      const {component, target} = await mountManager(client);
      const add = target.querySelector<HTMLElement>('.mndw-plugin-manager__add');

      expect(add?.textContent?.trim()).toBe('Add plugin');
      expect(target.querySelector('.mndw-plugin-manager')?.firstElementChild?.firstElementChild?.tagName).toBe('H2');
      expect(target.querySelector('.mndw-plugin-manager__heading + *')?.firstElementChild).toBe(add);
      expect(target.querySelector('.mndw-catalog, .mndw-add, .mndw-add__row')).toBeNull();
      expect(target.textContent).not.toContain('Plugin catalog');

      await openAddDialog(target);

      expect(
        document.querySelector('[role="dialog"]')?.getAttribute('aria-label')
          ?? document.querySelector('[role="dialog"] h2')?.textContent,
      ).toContain('Add plugin');
      expect(addDialog()?.querySelector('.mndw-add__row')).not.toBeNull();
      expect(target.querySelector('.mndw-add__row')).toBeNull();

      void unmount(component);
    });

    it('checks the repository once when the manager opens and again on "Check now" in the dialog', async () => {
      const client = clientWith([plugin()]);
      const {component, dialog} = await mountWithCatalog(client, ['sample-widget']);

      await vi.waitFor(() => expect(client.refreshRepository.mock.calls).toHaveLength(1));

      client.getRepositoryCatalog.mockClear();
      dialog.querySelector<HTMLElement>('.mndw-add__check-now')?.click();
      await vi.waitFor(() => expect(client.refreshRepository.mock.calls).toHaveLength(2));
      await vi.waitFor(() => expect(client.getRepositoryCatalog.mock.calls).toHaveLength(1));

      void unmount(component);
    });

    it('reads the installed list once after each finished check, and the read starts no new check', async () => {
      const client = clientWith([plugin()]);
      const {component, dialog} = await mountWithCatalog(client, ['sample-widget']);

      await vi.waitFor(() => expect(client.refreshRepository.mock.calls).toHaveLength(1));
      // The first check ends with one list read of its own, after the read the manager made on opening.
      await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(2));

      dialog.querySelector<HTMLElement>('.mndw-add__check-now')?.click();
      await vi.waitFor(() => expect(client.refreshRepository.mock.calls).toHaveLength(2));
      await vi.waitFor(() => expect(client.listPlugins.mock.calls).toHaveLength(3));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(client.listPlugins.mock.calls).toHaveLength(3);
      expect(client.refreshRepository.mock.calls).toHaveLength(2);

      void unmount(component);
    });

    it('checks the catalog when its tab is opened, not while another tab of the settings is shown', async () => {
      const client = clientWith([plugin()]);
      const {component, show} = mountOnTab(client, false);

      await vi.waitFor(() => expect(client.listPlugins.mock.calls.length).toBeGreaterThan(0));
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(client.refreshRepository.mock.calls).toHaveLength(0);
      expect(client.getRepositoryCatalog.mock.calls).toHaveLength(0);

      show(true);
      await vi.waitFor(() => expect(client.refreshRepository.mock.calls).toHaveLength(1));
      await vi.waitFor(() => expect(client.getRepositoryCatalog.mock.calls.length).toBeGreaterThan(0));

      // Leaving the tab and coming back is the same visit: nothing is asked again.
      show(false);
      show(true);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(client.refreshRepository.mock.calls).toHaveLength(1);

      void unmount(component);
    });

    it('closes the dialog when the tab is left', async () => {
      const client = clientWith([plugin()]);
      const {component, target, show} = mountOnTab(client, true);

      await openAddDialog(target);
      show(false);

      await vi.waitFor(() => expect(addDialog()).toBeNull());

      void unmount(component);
    });

    describe('the repository window', () => {
      const repositoryWindow = (): HTMLElement | null => document.querySelector<HTMLElement>('.mndw-repository-dialog');
      const headingButton = (target: HTMLElement): HTMLElement => {
        return target.querySelector<HTMLElement>('.mndw-plugin-manager__heading mndw-button') as HTMLElement;
      };

      async function openRepositoryWindow(target: HTMLElement): Promise<HTMLElement> {
        headingButton(target).click();

        await vi.waitFor(() => expect(repositoryWindow()).not.toBeNull());
        // The focus trap takes the window a frame after it opens.
        await nextFrame();
        await nextFrame();

        return repositoryWindow() as HTMLElement;
      }

      it('opens from the button on the heading line, titled "Plugin repository", and gives focus back to it', async () => {
        const {component, target} = await mountManager(clientWith([plugin()]));

        expect(headingButton(target).textContent?.trim()).toBe('Repository');

        await openRepositoryWindow(target);

        expect(
          document.querySelector('[role="dialog"]')?.getAttribute('aria-label')
            ?? document.querySelector('[role="dialog"] h2')?.textContent,
        ).toContain('Plugin repository');
        await vi.waitFor(() =>
          expect(repositoryWindow()?.querySelector('.mndw-repository-setting__form')).not.toBeNull()
        );

        services.hostOverlay.closeAll();

        await vi.waitFor(() => expect(repositoryWindow()).toBeNull());
        expect(document.activeElement).toBe(headingButton(target));

        void unmount(component);
      });

      it('replaces "Add plugin" when its notice button is pressed: one window, and focus ends on the heading button', async () => {
        const client = clientWith([plugin()]);

        client.getRepositoryCatalog.mockResolvedValue({...emptyCatalog, result: 'unreachable'});

        const {component, target} = await mountManager(client);
        const dialog = await openAddDialog(target);

        await vi.waitFor(() => expect(dialog.querySelector('[data-state="unreachable"] mndw-button')).not.toBeNull());
        dialog.querySelector<HTMLElement>('[data-state="unreachable"] mndw-button')?.click();

        await vi.waitFor(() => expect(repositoryWindow()).not.toBeNull());

        expect(addDialog()).toBeNull();
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);

        // The form takes focus when it has loaded: focus did not stay on the page or on the closed dialog.
        await vi.waitFor(() => expect(repositoryWindow()?.contains(document.activeElement)).toBe(true));

        services.hostOverlay.closeAll();

        await vi.waitFor(() => expect(repositoryWindow()).toBeNull());
        expect(document.activeElement).toBe(headingButton(target));

        void unmount(component);
      });

      it('opens one window when the notice button is pressed twice before "Add plugin" is gone', async () => {
        const client = clientWith([plugin()]);

        client.getRepositoryCatalog.mockResolvedValue({...emptyCatalog, result: 'unreachable'});

        const {component, target} = await mountManager(client);
        const dialog = await openAddDialog(target);

        await vi.waitFor(() => expect(dialog.querySelector('[data-state="unreachable"] mndw-button')).not.toBeNull());

        const offer = dialog.querySelector<HTMLElement>('[data-state="unreachable"] mndw-button');

        offer?.click();
        offer?.click();

        await vi.waitFor(() => expect(repositoryWindow()).not.toBeNull());
        await nextFrame();

        expect(document.querySelectorAll('.mndw-repository-dialog')).toHaveLength(1);
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);

        services.hostOverlay.closeAll();
        void unmount(component);
      });

      it('closes when the tab is left', async () => {
        const {component, target, show} = mountOnTab(clientWith([plugin()]), true);

        await openRepositoryWindow(target);
        show(false);

        await vi.waitFor(() => expect(repositoryWindow()).toBeNull());

        void unmount(component);
      });

      it('gives way to the approval of an install that was started before it opened', async () => {
        const row = plugin({
          name: 'sample-page',
          label: 'Sample page',
          source: 'registry',
          repositoryUpdate: {version: '1.1.0', reviewRequired: false},
        });
        const client = clientWith([row]);
        const staged = deferred<UploadResult>();

        client.installFromRepository.mockReturnValue(staged.promise);

        const {component, target} = await mountManager(client);

        await vi.waitFor(() => expect(target.querySelector('.mndw-installed__update')).not.toBeNull());
        target.querySelector<HTMLElement>('.mndw-installed__update')?.click();
        await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));
        await openRepositoryWindow(target);

        staged.resolve({status: 'update', entry: withPendingUpdate(row)});

        await vi.waitFor(() => expect(document.querySelector('.mndw-approval__deny')).not.toBeNull());

        expect(repositoryWindow()).toBeNull();
        expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);

        await nextFrame();
        await nextFrame();
        document.querySelector<HTMLElement>('.mndw-approval__deny')?.click();
        await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).toBeNull());

        void unmount(component);
      });
    });

    it('stages a row\'s repository update through the install path and opens the update dialog', async () => {
      const row = plugin({
        name: 'sample-page',
        label: 'Sample page',
        source: 'registry',
        repositoryUpdate: {version: '1.1.0', reviewRequired: false},
      });
      const client = clientWith([row]);

      client.installFromRepository.mockResolvedValue({status: 'update', entry: withPendingUpdate(row)});

      const {component, target} = await mountManager(client);

      await vi.waitFor(() => expect(target.querySelector('.mndw-installed__update')).not.toBeNull());
      expect(client.installFromRepository.mock.calls).toHaveLength(0);

      target.querySelector<HTMLElement>('.mndw-installed__update')?.click();

      await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toEqual([['sample-page', '1.1.0']]));
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval__deny')).not.toBeNull());
      // The focus trap takes the dialog a frame after it opens.
      await nextFrame();
      await nextFrame();
      document.querySelector<HTMLElement>('.mndw-approval__deny')?.click();

      await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).toBeNull());

      void unmount(component);
    });

    it('installs the offered version, closes the dialog and reveals the new row after a 201', async () => {
      const client = clientWith([plugin()]);
      const fresh = plugin({name: 'sample-widget', label: 'Sample widget'});

      client.installFromRepository.mockResolvedValue({status: 'installed', entry: fresh});

      const {component, target} = await mountWithCatalog(client, ['sample-widget']);

      client.listPlugins.mockResolvedValue([plugin(), fresh]);
      client.getRepositoryCatalog.mockClear();
      installButton('sample-widget').click();

      await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toEqual([['sample-widget', '1.2.3']]));
      await vi.waitFor(() => expect(addDialog()).toBeNull());
      await vi.waitFor(() => expect(toast.toasts[0]?.message).toContain('Installed'));
      await vi.waitFor(() => expect(target.querySelector('[data-plugin="sample-widget"]')).not.toBeNull());
      expect(target.querySelector<MndwAccordionItem>('[data-plugin="sample-widget"]')?.open).toBe(true);
      // The row's state changed, so the stored catalog is read again; reading it asks the repository nothing.
      await vi.waitFor(() => expect(client.getRepositoryCatalog.mock.calls.length).toBeGreaterThan(0));

      expect(client.refreshRepository.mock.calls).toHaveLength(1);

      void unmount(component);
    });

    it('closes the dialog for the approval of a plugin without a backend, and says nothing of it running before', async () => {
      const client = clientWith([plugin()]);
      const fresh = plugin({name: 'sample-widget', label: 'Sample widget', approval: 'pending', enabled: false});
      const approved = {...fresh, approval: 'approved', enabled: true} as PluginListEntry;

      client.installFromRepository.mockResolvedValue({status: 'pending', entry: fresh});
      client.approvePlugin.mockImplementation(() => {
        client.listPlugins.mockResolvedValue([plugin(), approved]);

        return Promise.resolve(approved);
      });

      const {component, target} = await mountWithCatalog(client, ['sample-widget']);

      client.listPlugins.mockResolvedValue([plugin(), fresh]);
      installButton('sample-widget').click();
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval__approve')).not.toBeNull());

      // The approval dialog is the only thing on the screen.
      expect(addDialog()).toBeNull();
      expect(client.approvePlugin.mock.calls).toHaveLength(0);
      expect(toast.toasts.map((item) => item.message).join(' ')).not.toContain('Installed');
      expect(target.querySelector('.mndw-installed')?.textContent).not.toContain('Sample widget');

      // The focus trap takes the dialog a frame after it opens.
      await nextFrame();
      await nextFrame();
      document.querySelector<HTMLElement>('.mndw-approval__approve')?.click();

      await vi.waitFor(() => expect(client.approvePlugin.mock.calls).toContainEqual(['sample-widget']));
      await vi.waitFor(() => expect(target.querySelector('.mndw-installed')?.textContent).toContain('Sample widget'));

      expect(target.querySelector('.mndw-reload')).toBeNull();

      void unmount(component);
    });

    it('shows a plugin that was installed and not yet approved as waiting, with no install button', async () => {
      const client = clientWith([
        plugin(),
        plugin({name: 'sample-widget', label: 'Sample widget', approval: 'pending', enabled: false}),
      ]);
      const {component, dialog} = await mountWithCatalog(client, ['sample-widget']);
      const row = dialog.querySelector('[data-name="sample-widget"]');

      expect(row?.textContent).toContain('Awaiting approval');
      expect(row?.querySelector('.mndw-add__install')).toBeNull();
      expect(row?.textContent).not.toContain('Installed');

      void unmount(component);
    });

    it('opens the approval dialog for a 202 exactly as an upload does', async () => {
      const client = clientWith([plugin()]);
      const staged = withPendingUpdate(plugin({name: 'sample-page', label: 'Sample page'}));

      client.installFromRepository.mockResolvedValue({status: 'update', entry: staged});

      const {component} = await mountWithCatalog(client, ['sample-page']);

      installButton('sample-page').click();
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval__deny')).not.toBeNull());
      // The focus trap takes the dialog a frame after it opens.
      await nextFrame();
      await nextFrame();
      document.querySelector<HTMLElement>('.mndw-approval__deny')?.click();

      await vi.waitFor(() => expect(client.denyPlugin.mock.calls).toContainEqual(['sample-page', UPDATE_DIGEST]));
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).toBeNull());

      void unmount(component);
    });

    it('offers to replace a plugin from another repository and opens the same review dialog as an update', async () => {
      const client = clientWith([plugin()]);
      const staged = withPendingUpdate(plugin({name: 'sample-other', label: 'Sample other'}));

      client.installFromRepository.mockResolvedValue({status: 'update', entry: staged});

      const {component, dialog} = await mountWithCatalog(client, ['sample-other']);
      const button = installButton('sample-other');
      const row = dialog.querySelector('[data-name="sample-other"]');

      expect(button.disabled).toBe(false);
      expect(button.textContent).toContain('Replace with this repository\'s version');
      expect(row?.textContent).toContain(
        'Installed from another repository. This version replaces it after you review the changes.',
      );

      button.click();

      await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toEqual([['sample-other', '1.1.0']]));
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval__deny')).not.toBeNull());
      // The focus trap takes the dialog a frame after it opens.
      await nextFrame();
      await nextFrame();
      document.querySelector<HTMLElement>('.mndw-approval__deny')?.click();

      await vi.waitFor(() => expect(client.denyPlugin.mock.calls).toContainEqual(['sample-other', UPDATE_DIGEST]));
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).toBeNull());

      void unmount(component);
    });

    it('words the button "Update to" for a plugin installed from this repository', async () => {
      const client = clientWith([plugin()]);
      const {component, dialog} = await mountWithCatalog(client, ['sample-page']);

      expect(installButton('sample-page').textContent).toContain('Update to 0.2.0');
      expect(dialog.querySelector('[data-name="sample-page"]')?.textContent).not.toContain('another repository');

      void unmount(component);
    });

    it('shows what the catalog knows of a plugin in its approval dialog, and nothing of it for a file', async () => {
      const client = clientWith([plugin()]);
      const fresh = plugin({name: 'sample-backend', label: 'Sample backend', approval: 'pending', enabled: false});

      client.installFromRepository.mockResolvedValue({status: 'pending', entry: fresh});
      client.uploadPlugin.mockResolvedValue({status: 'pending', entry: fresh});

      const {component, target} = await mountWithCatalog(client, ['sample-backend']);

      installButton('sample-backend').click();
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval__details')).not.toBeNull());

      expect(document.querySelector('.mndw-approval__details')?.textContent).toContain('Version 2.0.0');

      // The facts are the catalog's: the same plugin from a file has none.
      await nextFrame();
      await nextFrame();
      document.querySelector<HTMLElement>('.mndw-approval__deny')?.click();
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).toBeNull());

      chooseZip(target);
      flushSync();
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).not.toBeNull());

      expect(document.querySelector('.mndw-approval__details')).toBeNull();

      void unmount(component);
    });

    /** An installed catalog plugin with an update to `version` in its row; the catalog page holds 2.0.0 of it. */
    async function updateFromList(version: string): Promise<{component: ReturnType<typeof mount>}> {
      const row = plugin({
        name: 'sample-backend',
        label: 'Sample backend',
        source: 'registry',
        version: '1.0.0',
        repositoryUpdate: {version, reviewRequired: false},
      });
      const client = clientWith([row]);

      client.getRepositoryCatalog.mockResolvedValue(catalogOf('sample-backend'));
      client.installFromRepository.mockResolvedValue({status: 'update', entry: withPendingUpdate(row, {version})});

      const {component, target} = await mountManager(client);

      await vi.waitFor(() => expect(client.getRepositoryCatalog.mock.calls.length).toBeGreaterThan(0));
      await vi.waitFor(() => expect(target.querySelector('.mndw-installed__update')).not.toBeNull());
      await new Promise((resolve) => setTimeout(resolve, 20));
      target.querySelector<HTMLElement>('.mndw-installed__update')?.click();
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).not.toBeNull());

      return {component};
    }

    it('shows the catalog facts in the dialog of an update from the list when it is the catalog\'s version', async () => {
      const {component} = await updateFromList('2.0.0');

      expect(document.querySelector('.mndw-approval__details')?.textContent).toContain('Version 2.0.0');

      void unmount(component);
    });

    it('shows no facts when the list offers another version than the catalog page holds', async () => {
      const {component} = await updateFromList('2.5.0');

      expect(document.querySelector('.mndw-approval__details')).toBeNull();

      void unmount(component);
    });

    it('opens one dialog for a second press on "Add plugin"', async () => {
      const client = clientWith([plugin()]);
      const {component, target} = await mountWithCatalog(client, ['sample-widget']);

      target.querySelector<HTMLElement>('.mndw-plugin-manager__add')?.click();
      flushSync();

      expect(document.querySelectorAll('.mndw-add')).toHaveLength(1);

      void unmount(component);
    });

    it('keeps the dialog while the file is sent and closes it when the device has the file, so only its approval is on the screen', async () => {
      const client = clientWith([plugin()]);
      const fresh = plugin({name: 'sample-backend', label: 'Sample backend', approval: 'pending', enabled: false});
      const uploading = deferred<UploadResult>();

      client.uploadPlugin.mockReturnValue(uploading.promise);

      const {component, target} = await mountWithCatalog(client, ['sample-widget']);

      expect(addDialog()).not.toBeNull();

      chooseZip(target);
      flushSync();
      await vi.waitFor(() => expect(client.uploadPlugin.mock.calls).toHaveLength(1));

      expect(addDialog()).not.toBeNull();

      uploading.resolve({status: 'pending', entry: fresh});
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).not.toBeNull());

      expect(addDialog()).toBeNull();

      void unmount(component);
    });

    it('keeps the dialog open and shows why an install failed under the clicked row', async () => {
      const client = clientWith([plugin()]);

      client.installFromRepository.mockRejectedValueOnce(
        new MgmtError('daemon wording', 'REPOSITORY_ARCHIVE_MISMATCH'),
      );

      const {component, target, dialog} = await mountWithCatalog(client, ['sample-widget', 'sample-backend']);

      installButton('sample-widget').click();
      await vi.waitFor(() =>
        expect(dialog.querySelector('[data-name="sample-widget"] [role="alert"]')?.textContent).toContain(
          'does not match the signed catalog',
        )
      );

      expect(addDialog()).not.toBeNull();
      expect(target.querySelector('.mndw-upload .mndw-alert:not(.mndw-plugin-risk-warning)')).toBeNull();
      expect(dialog.querySelector('[data-name="sample-backend"] [role="alert"]')).toBeNull();
      expect(installButton('sample-widget').disabled).toBe(false);
      expect(toast.toasts).toHaveLength(0);

      client.installFromRepository.mockReturnValue(new Promise(() => undefined));
      installButton('sample-widget').click();
      await vi.waitFor(() => expect(dialog.querySelector('[data-name="sample-widget"] [role="alert"]')).toBeNull());

      void unmount(component);
    });

    it('says by a notice why an install failed when the dialog was closed meanwhile', async () => {
      const client = clientWith([plugin()]);
      const running = deferred<UploadResult>();

      client.installFromRepository.mockReturnValue(running.promise);

      const {component} = await mountWithCatalog(client, ['sample-widget']);

      installButton('sample-widget').click();
      await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));

      services.hostOverlay.closeAll();
      await vi.waitFor(() => expect(addDialog()).toBeNull());

      void running.promise.catch(() => undefined);
      running.resolve(Promise.reject(new MgmtError('daemon wording', 'REPOSITORY_ARCHIVE_MISMATCH')) as never);

      await vi.waitFor(() => expect(toast.toasts[0]?.message).toContain('Sample widget: '));

      expect(toast.toasts[0]?.message).toContain('does not match the signed catalog');
      expect(toast.toasts[0]?.variant).toBe('error');

      void unmount(component);
    });

    it('goes on with an install when the dialog is closed, and shows it running when the dialog is opened again', async () => {
      const client = clientWith([plugin()]);
      const running = deferred<UploadResult>();

      client.installFromRepository.mockReturnValue(running.promise);

      const {component, target} = await mountWithCatalog(client, ['sample-widget', 'sample-backend']);

      installButton('sample-widget').click();
      await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));

      services.hostOverlay.closeAll();
      await vi.waitFor(() => expect(addDialog()).toBeNull());

      const dialog = await openAddDialog(target);

      await vi.waitFor(() => expect(dialog.querySelector('[data-name="sample-widget"] mndw-spinner')).not.toBeNull());

      expect(installButton('sample-backend').disabled).toBe(true);

      running.resolve({status: 'installed', entry: plugin({name: 'sample-widget'})});
      await vi.waitFor(() => expect(addDialog()).toBeNull());

      void unmount(component);
    });

    it('shows progress at the clicked row, and gives focus back to "Add plugin" after the approval dialog', async () => {
      const client = clientWith([plugin()]);
      const staging = deferred<UploadResult>();

      client.installFromRepository.mockReturnValue(staging.promise);

      const {component, target, dialog} = await mountWithCatalog(client, ['sample-page', 'sample-backend']);
      const add = target.querySelector<HTMLElement>('.mndw-plugin-manager__add');
      const button = installButton('sample-page');

      button.focus();
      button.click();

      await vi.waitFor(() => expect(button.getAttribute('aria-disabled')).toBe('true'));

      expect(button.disabled).toBe(false);
      expect(installButton('sample-backend').disabled).toBe(true);
      expect(dialog.querySelector('[data-name="sample-page"] mndw-spinner')).not.toBeNull();
      expect(dialog.querySelector('[data-name="sample-backend"] mndw-spinner')).toBeNull();

      staging.resolve({status: 'update',
        entry: withPendingUpdate(plugin({name: 'sample-page', label: 'Sample page'}))});
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval__deny')).not.toBeNull());
      // The focus trap takes the dialog a frame after it opens.
      await nextFrame();
      await nextFrame();
      document.querySelector<HTMLElement>('.mndw-approval__deny')?.click();
      await vi.waitFor(() => expect(document.querySelector('.mndw-approval')).toBeNull());
      await vi.waitFor(() => expect(document.activeElement).toBe(add));

      void unmount(component);
    });

    it('lets one install run at a time', async () => {
      const client = clientWith([plugin()]);
      const running = deferred<UploadResult>();

      client.installFromRepository.mockReturnValue(running.promise);

      const {component} = await mountWithCatalog(client, ['sample-widget', 'sample-backend']);

      installButton('sample-widget').click();
      await vi.waitFor(() => expect(installButton('sample-backend').disabled).toBe(true));

      installButton('sample-backend').click();
      expect(client.installFromRepository.mock.calls).toHaveLength(1);

      running.resolve({status: 'installed', entry: plugin({name: 'sample-widget'})});
      await vi.waitFor(() => expect(addDialog()).toBeNull());

      void unmount(component);
    });

    it('keeps the saved catalog and says so when the check did not finish', async () => {
      const client = clientWith([plugin()]);

      client.getRepositoryCatalog.mockResolvedValue({...catalogOf('sample-widget'), result: 'unreachable'});

      const {component, target} = await mountManager(client);
      const dialog = await openAddDialog(target);

      await vi.waitFor(() => expect(dialog.querySelector('.mndw-add__row')).not.toBeNull());

      expect(dialog.querySelector('.mndw-alert--warning')?.textContent).toContain('cannot reach the repository');

      void unmount(component);
    });

    describe('"Update all"', () => {
      // A dialog left open by one test would be mounted again by the next test's overlay host.
      afterEach(async () => {
        for (const layer of [...services.overlayRuntime.store.layers]) {
          layer.close();
        }

        await vi.waitFor(() => expect(services.overlayRuntime.store.layers).toHaveLength(0));
      });

      const offered = (name: string): PluginListEntry =>
        plugin({
          name,
          label: name,
          source: 'registry',
          repositoryUpdate: {version: '1.1.0', reviewRequired: false},
        });
      const stagedFor = (name: string, needsApproval = false): UploadResult => ({
        status: 'update',
        entry: withPendingUpdate(offered(name), {needsApproval, digest: `digest-of-${name}`}),
      });

      /** A device where each name has an update; approving one installs it, so the list shows it updated. */
      function deviceWith(names: string[]): {client: Mocked<MgmtClient>; calls: string[]} {
        const installed = new Map(names.map((name) => [name, offered(name)]));
        const client = clientWith([...installed.values()]);
        const calls: string[] = [];

        client.listPlugins.mockImplementation(() => Promise.resolve([...installed.values()]));
        client.installFromRepository.mockImplementation((name) => {
          calls.push(`install ${name}`);

          return Promise.resolve(stagedFor(name));
        });
        client.approvePlugin.mockImplementation((name, digest) => {
          calls.push(`approve ${name} ${digest}`);
          installed.set(name, plugin({name, label: name, source: 'registry', version: '1.1.0'}));

          return Promise.resolve(installed.get(name) as PluginListEntry);
        });

        return {client, calls};
      }

      async function openDialog(target: HTMLElement): Promise<void> {
        await vi.waitFor(() => expect(target.querySelector('.mndw-installed__update-all')).not.toBeNull());
        target.querySelector<HTMLElement>('.mndw-installed__update-all')?.click();
        await vi.waitFor(() => expect(document.querySelector('.mndw-update-all__confirm')).not.toBeNull());
        // The focus trap takes the dialog a frame after it opens.
        await nextFrame();
        await nextFrame();
      }

      /** The dialog's sentences in the order a person reads them. */
      const summaryLines = (): string[] =>
        Array.from(document.querySelectorAll('.mndw-update-all p, .mndw-update-all li, .mndw-update-all mndw-button'))
          .map((node) => (node.textContent ?? '').replace(/\s+/g, ' ').trim());
      const finish = async (): Promise<void> => {
        await vi.waitFor(() => expect(document.querySelector('.mndw-update-all__close')).not.toBeNull());
      };

      it('sends nothing before the confirm, then installs and approves one plugin after the other', async () => {
        const {client, calls} = deviceWith(['alpha', 'bravo', 'charlie']);
        const {component, target} = await mountManager(client);

        await openDialog(target);

        expect(calls).toEqual([]);

        const reads = client.listPlugins.mock.calls.length;
        const syncs = vi.mocked(syncPlugins).mock.calls.length;

        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await finish();

        expect(calls).toEqual([
          'install alpha',
          'approve alpha digest-of-alpha',
          'install bravo',
          'approve bravo digest-of-bravo',
          'install charlie',
          'approve charlie digest-of-charlie',
        ]);
        expect(client.installFromRepository.mock.calls).toEqual([
          ['alpha', '1.1.0'],
          ['bravo', '1.1.0'],
          ['charlie', '1.1.0'],
        ]);
        // As after a single update: the list is read and the running plugins are synced once per plugin.
        expect(client.listPlugins.mock.calls.length - reads).toBe(3);
        expect(vi.mocked(syncPlugins).mock.calls.length - syncs).toBe(3);
        expect(summaryLines()).toEqual(['Updated 3 plugins.', 'Close']);
        // The dialog showed the summary, so no notice repeats it.
        expect(toast.toasts).toEqual([]);
        // The list shows the new versions and no count.
        await vi.waitFor(() => expect(target.querySelector('.mndw-installed__updates')).toBeNull());

        void unmount(component);
      });

      it('collects failures with the single update\'s texts and goes on with the next plugin', async () => {
        const {client} = deviceWith(['alpha', 'bravo', 'charlie']);
        const staging = client.installFromRepository.getMockImplementation();

        client.installFromRepository.mockImplementation((name, version) =>
          name === 'alpha'
            ? Promise.reject(new MgmtError('daemon wording', 'REPOSITORY_VERSION_NOT_FOUND', undefined, 404))
            : (staging as NonNullable<typeof staging>)(name, version)
        );
        client.approvePlugin.mockRejectedValueOnce(
          new MgmtError('daemon wording', 'BACKEND_UNAVAILABLE', undefined, 502),
        );

        const {component, target} = await mountManager(client);

        await openDialog(target);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await finish();

        expect(summaryLines()).toEqual([
          'Updated 1 plugin.',
          'Could not update “alpha”: This plugin version is no longer offered. Check the catalog again.',
          'Could not update “bravo”: The update could not be applied and was dropped. The previous version is back. '
          + 'Upload the update again to retry.',
          'Close',
        ]);
        expect(client.approvePlugin.mock.calls.map(([name]) => name)).toEqual(['bravo', 'charlie']);

        void unmount(component);
      });

      it('declines its own stage with the single update\'s call when another browser was faster', async () => {
        const {client} = deviceWith(['alpha', 'bravo']);
        const staging = client.installFromRepository.getMockImplementation() as NonNullable<
          ReturnType<typeof client.installFromRepository.getMockImplementation>
        >;

        client.installFromRepository.mockImplementation((name, version) =>
          name === 'alpha'
            ? Promise.resolve(
              {
                status: 'update',
                entry: withPendingUpdate(
                  plugin({name, label: name, source: 'registry', version: '1.1.0'}),
                  {needsApproval: false, digest: 'digest-of-alpha'},
                ),
              } satisfies UploadResult,
            )
            : staging(name, version)
        );

        const {component, target} = await mountManager(client);

        await openDialog(target);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await finish();

        expect(client.denyPlugin.mock.calls).toEqual([['alpha', 'digest-of-alpha']]);
        expect(client.approvePlugin.mock.calls.map(([name]) => name)).toEqual(['bravo']);
        expect(summaryLines()).toEqual(['Updated 2 plugins.', 'Close']);

        void unmount(component);
      });

      it('finishes the plugin it is on when the dialog is closed, stops, and tells by a notice', async () => {
        const {client, calls} = deviceWith(['alpha', 'bravo', 'charlie']);
        const staging = client.installFromRepository.getMockImplementation() as NonNullable<
          ReturnType<typeof client.installFromRepository.getMockImplementation>
        >;
        const alpha = deferred<UploadResult>();

        client.installFromRepository.mockImplementation((name, version) =>
          name === 'alpha' ? alpha.promise : staging(name, version)
        );

        const {component, target} = await mountManager(client);

        await openDialog(target);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));

        document.querySelector<HTMLElement>('.mndw-overlay-dialog__close')?.click();
        await vi.waitFor(() => expect(document.querySelector('.mndw-update-all')).toBeNull());

        alpha.resolve(stagedFor('alpha'));
        await vi.waitFor(() => expect(toast.toasts[0]?.message).toBe('Updated 1 plugin.'));

        expect(calls).toEqual(['approve alpha digest-of-alpha']);
        expect(client.installFromRepository.mock.calls).toHaveLength(1);
        expect(toast.toasts[0]?.variant).toBe('success');

        void unmount(component);
      });

      it('names what was left for review in the notice when the dialog was closed mid-run', async () => {
        const {client} = deviceWith(['alpha', 'bravo']);
        const alpha = deferred<UploadResult>();

        client.installFromRepository.mockReturnValueOnce(alpha.promise);

        const {component, target} = await mountManager(client);

        await openDialog(target);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));
        document.querySelector<HTMLElement>('.mndw-overlay-dialog__close')?.click();
        await vi.waitFor(() => expect(document.querySelector('.mndw-update-all')).toBeNull());

        alpha.resolve(stagedFor('alpha', true));
        await vi.waitFor(() => expect(toast.toasts).toHaveLength(1));

        expect(toast.toasts[0]?.message).toBe(
          'Updated 0 plugins. “alpha” needs a review after all. Open it in the list.',
        );
        expect(toast.toasts[0]?.variant).toBe('warning');

        void unmount(component);
      });

      it('tells what was not started in the notice when an error ends a run whose dialog was closed', async () => {
        const {client} = deviceWith(['alpha', 'bravo', 'charlie']);
        let fail: (error: Error) => void = () => undefined;

        client.installFromRepository.mockReturnValueOnce(
          new Promise<UploadResult>((_resolve, reject) => {
            fail = reject;
          }),
        );

        const {component, target} = await mountManager(client);

        await openDialog(target);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));
        document.querySelector<HTMLElement>('.mndw-overlay-dialog__close')?.click();
        await vi.waitFor(() => expect(document.querySelector('.mndw-update-all')).toBeNull());

        fail(new MgmtError('daemon wording', 'STORAGE_FULL', undefined, 507));
        await vi.waitFor(() => expect(toast.toasts).toHaveLength(1));

        expect(toast.toasts[0]?.message).toMatch(
          /^Updated 0 plugins\. Could not update “alpha”: .* 2 plugins were not started\.$/,
        );
        expect(toast.toasts[0]?.variant).toBe('warning');

        void unmount(component);
      });

      it('lets nothing else install while it runs, and opens one dialog for a second click', async () => {
        const {client} = deviceWith(['alpha', 'bravo']);
        const alpha = deferred<UploadResult>();

        client.installFromRepository.mockReturnValueOnce(alpha.promise);

        const {component, target} = await mountManager(client);

        await openDialog(target);
        target.querySelector<HTMLElement>('.mndw-installed__update-all')?.click();

        expect(document.querySelectorAll('.mndw-update-all')).toHaveLength(1);

        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));

        const rowButtons = Array.from(
          target.querySelectorAll<HTMLElement & {disabled: boolean}>('.mndw-installed__update'),
        );

        expect(rowButtons).toHaveLength(2);
        expect(rowButtons.every((button) => button.disabled)).toBe(true);

        alpha.resolve(stagedFor('alpha'));
        await finish();

        void unmount(component);
      });

      it('turns the install buttons of the catalog dialog off while it runs', async () => {
        const {client} = deviceWith(['alpha', 'bravo']);
        const alpha = deferred<UploadResult>();

        client.getRepositoryCatalog.mockResolvedValue(catalogFixture);
        client.installFromRepository.mockReturnValueOnce(alpha.promise);

        const {component, target} = await mountManager(client);

        await openDialog(target);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));

        await openAddDialog(target);
        await vi.waitFor(() => expect(addDialog()?.querySelector('.mndw-add__install')).not.toBeNull());

        const buttons = Array.from(
          addDialog()?.querySelectorAll<HTMLElement & {disabled: boolean}>('.mndw-add__install') ?? [],
        );

        expect(buttons.every((button) => button.disabled)).toBe(true);

        alpha.resolve(stagedFor('alpha'));
        await finish();

        void unmount(component);
      });

      it('raises the reload notice for an updated running plugin once, as a single update does', async () => {
        const {client} = deviceWith(['alpha', 'bravo']);
        const markReloadPrompted = vi.spyOn(services.runtimeEvents, 'markReloadPrompted');

        // The check that runs when the manager opens would use up the one reload answer queued below.
        client.refreshRepository.mockReturnValue(new Promise(() => undefined));

        const {component, target} = await mountManager(client);

        await openDialog(target);
        vi.mocked(syncPlugins).mockResolvedValueOnce(true);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await finish();

        expect(markReloadPrompted).toHaveBeenCalledOnce();
        expect(target.querySelectorAll('.mndw-reload')).toHaveLength(1);

        void unmount(component);
      });

      it('runs again after a run was ended by closing the dialog, and the install buttons come back', async () => {
        const {client, calls} = deviceWith(['alpha', 'bravo', 'charlie']);
        const alpha = deferred<UploadResult>();

        client.installFromRepository.mockReturnValueOnce(alpha.promise);

        const {component, target} = await mountManager(client);

        await openDialog(target);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));
        document.querySelector<HTMLElement>('.mndw-overlay-dialog__close')?.click();
        await vi.waitFor(() => expect(document.querySelector('.mndw-update-all')).toBeNull());
        alpha.resolve(stagedFor('alpha'));
        await vi.waitFor(() => expect(toast.toasts[0]?.message).toBe('Updated 1 plugin.'));

        // The stop of the first run and its open flag must not outlive it.
        await vi.waitFor(() => {
          const buttons = Array.from(
            target.querySelectorAll<HTMLElement & {disabled: boolean}>('.mndw-installed__update'),
          );

          expect(buttons).toHaveLength(2);
          expect(buttons.some((button) => button.disabled)).toBe(false);
        });

        await openDialog(target);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await finish();

        expect(calls).toEqual([
          'approve alpha digest-of-alpha',
          'install bravo',
          'approve bravo digest-of-bravo',
          'install charlie',
          'approve charlie digest-of-charlie',
        ]);
        expect(summaryLines()).toEqual(['Updated 2 plugins.', 'Close']);

        void unmount(component);
      });

      it('stops the run when an approve has an unknown result, and counts the plugins it did not start', async () => {
        const {client, calls} = deviceWith(['alpha', 'bravo', 'charlie']);

        client.approvePlugin.mockImplementation((name) => {
          calls.push(`approve ${name}`);

          return Promise.reject(new TypeError('Failed to fetch'));
        });

        const {component, target} = await mountManager(client);

        await openDialog(target);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await vi.waitFor(
          () => expect(document.querySelector('.mndw-update-all__close')).not.toBeNull(),
          {
            timeout: 8000,
          },
        );

        // The device may still be applying alpha: bravo waits until the state is known.
        expect(calls).toEqual(['install alpha', 'approve alpha']);
        expect(summaryLines().slice(-2)).toEqual(['2 plugins were not started.', 'Close']);

        void unmount(component);
      }, 12000);

      it('closes a dialog that only waits for the confirm when the page is left', async () => {
        const {client, calls} = deviceWith(['alpha', 'bravo']);
        const {component, target} = await mountManager(client);

        await openDialog(target);

        void unmount(component);

        await vi.waitFor(() => expect(document.querySelector('.mndw-update-all')).toBeNull());
        expect(calls).toEqual([]);
      });

      it('stops after the plugin it is on when the page is left', async () => {
        const {client, calls} = deviceWith(['alpha', 'bravo']);
        const alpha = deferred<UploadResult>();

        client.installFromRepository.mockReturnValueOnce(alpha.promise);

        const {component, target} = await mountManager(client);

        await openDialog(target);
        document.querySelector<HTMLElement>('.mndw-update-all__confirm')?.click();
        await vi.waitFor(() => expect(client.installFromRepository.mock.calls).toHaveLength(1));

        void unmount(component);
        alpha.resolve(stagedFor('alpha'));

        await vi.waitFor(() => expect(calls).toEqual(['approve alpha digest-of-alpha']));
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(client.installFromRepository.mock.calls).toHaveLength(1);
      });
    });
  });

  describe('order and focus of the installed list', () => {
    const registry = (name: string, over: Partial<PluginListEntry> = {}): PluginListEntry =>
      plugin({name, label: name, source: 'registry', ...over});
    const offered = {repositoryUpdate: {version: '1.1.0', reviewRequired: false}};
    const order = (target: HTMLElement): string[] =>
      Array.from(target.querySelectorAll<HTMLElement>('[data-plugin]')).map((row) => row.dataset.plugin ?? '');

    /** The manager drawn with three plain plugins while its opening check still runs. */
    async function openWhileChecking(): Promise<{
      client: Mocked<MgmtClient>;
      component: ReturnType<typeof mount>;
      target: HTMLElement;
      check: ReturnType<typeof deferred<typeof repositoryStatus>>;
      endCheck: () => Promise<void>;
    }> {
      const client = clientWith([registry('alpha'), registry('bravo'), registry('zulu')]);
      const check = deferred<typeof repositoryStatus>();

      client.refreshRepository.mockReturnValueOnce(check.promise);

      const {component, target} = await mountManager(client);

      await vi.waitFor(() => expect(order(target)).toEqual(['alpha', 'bravo', 'zulu']));

      return {
        client,
        component,
        target,
        check,
        // The check finds a release for `zulu` that the first drawing did not know.
        endCheck: async () => {
          client.listPlugins.mockResolvedValue([registry('alpha'), registry('bravo'), registry('zulu', offered)]);
          check.resolve(repositoryStatus);
          await vi.waitFor(() => expect(target.querySelector('.mndw-installed__update')).not.toBeNull());
        },
      };
    }

    it('puts an update that the opening check finds first, while nothing in the list was touched', async () => {
      const {component, target, endCheck} = await openWhileChecking();

      await endCheck();

      expect(order(target)).toEqual(['zulu', 'alpha', 'bravo']);

      void unmount(component);
    });

    it('leaves the order alone when the list was touched before the opening check ended', async () => {
      const {component, target, endCheck} = await openWhileChecking();

      target.querySelector('[data-plugin="alpha"]')?.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
      await endCheck();

      expect(order(target)).toEqual(['alpha', 'bravo', 'zulu']);

      void unmount(component);
    });

    it('does not take the order again for a later "Check now"', async () => {
      const {client, component, target, check} = await openWhileChecking();

      // The opening check finds nothing; the second check, asked for by the person, finds the release.
      check.resolve(repositoryStatus);
      await vi.waitFor(() => expect(client.listPlugins.mock.calls.length).toBeGreaterThan(1));
      await new Promise((resolve) => setTimeout(resolve, 50));
      client.listPlugins.mockResolvedValue([registry('alpha'), registry('bravo'), registry('zulu', offered)]);
      (await openAddDialog(target)).querySelector<HTMLElement>('.mndw-add__check-now')?.click();
      await vi.waitFor(() => expect(target.querySelector('.mndw-installed__update')).not.toBeNull());

      expect(order(target)).toEqual(['alpha', 'bravo', 'zulu']);

      void unmount(component);
    });

    it('gives focus to the list heading when the row that held it is deleted', async () => {
      const client = clientWith([registry('alpha'), registry('bravo')]);
      const {component, target} = await mountManager(client);

      await vi.waitFor(() => expect(order(target)).toHaveLength(2));
      await expandRows(target);

      const row = (): Element | null => target.querySelector('[data-plugin="alpha"]');

      row()?.querySelector<HTMLElement>('.mndw-installed__delete')
        ?.click();
      await vi.waitFor(() => expect(row()?.querySelector('.mndw-installed__confirm')).not.toBeNull());
      client.listPlugins.mockResolvedValue([registry('bravo')]);

      const confirm = row()?.querySelector<HTMLElement>('.mndw-installed__confirm');

      confirm?.focus();
      confirm?.click();
      await vi.waitFor(() => expect(row()).toBeNull());
      await vi.waitFor(() => expect(document.activeElement).toBe(target.querySelector('#mndw-installed-title')));

      void unmount(component);
    });
  });
});
