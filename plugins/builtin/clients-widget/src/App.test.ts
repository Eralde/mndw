// @vitest-environment happy-dom
import {
  type Client,
  ClientActionError,
  type ClientSettings,
  ClientsReadError,
  type ClientsSnapshot,
  type ClientsState,
  type MwsSnapshot,
  type PluginClients,
  type PluginContext,
  type PluginI18n,
  type PluginStorage,
} from '@mndw/sdk';
import type {MndwTable} from '@mndw/ui';
import {
  type TestClients,
  type TestClientsOptions,
  type TestMwsOptions,
  type TestPluginContext,
  createTestI18n,
  createTestPluginContext,
} from '@mndw/sdk/testing';
import {Observable} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {type App as VueApp, createApp, nextTick} from 'vue';
import App from './App.vue';
import type {ClientRecord} from './services/clients.js';
import {openSettingsDialog} from './services/open-settings-dialog.js';
import enCatalog from '../i18n/en.json';
import ruCatalog from '../i18n/ru.json';

vi.mock('./services/open-settings-dialog.js', () => ({
  openSettingsDialog: vi.fn(),
}));

const ACTIVE_MAC = '02:7d:4a:91:c3:43';
const OFFLINE_MAC = '02:7d:4a:91:c3:54';

let host: HTMLElement;
let app: VueApp | null = null;
let currentClients: TestClients | undefined;
let watchIntervals: (number | undefined)[] = [];
let activeWatchers = 0;
let storageGet: ReturnType<typeof vi.fn>;
let storageSet: ReturnType<typeof vi.fn>;
let store: Map<string, string>;
let warn: ReturnType<typeof vi.spyOn>;
const pluginContextFixtures: TestPluginContext[] = [];

function makeClient(overrides: Partial<Client> = {}): Client {
  return {
    mac: ACTIVE_MAC,
    macKind: 'random',
    name: 'Client A',
    hostname: 'client-a',
    displayName: 'Client A',
    registered: true,
    ipv4: '192.168.1.46',
    ipv6: [],
    segment: null,
    online: true,
    link: {kind: 'wired', node: {kind: 'controller'}, port: '2', speed: 1000},
    uptime: 1483,
    firstSeen: null,
    lastSeen: 12,
    traffic: {rx: 1000, tx: 500},
    lastLink: null,
    ...overrides,
  };
}

function offlineClient(overrides: Partial<Client> = {}): Client {
  return makeClient({
    mac: OFFLINE_MAC,
    name: 'Former Client A',
    hostname: null,
    displayName: 'Former Client A',
    ipv4: null,
    online: false,
    link: {kind: 'unknown', node: null},
    uptime: 0,
    lastSeen: null,
    traffic: null,
    ...overrides,
  });
}

function fixtureClients(): Client[] {
  return [
    makeClient(),
    offlineClient(),
    offlineClient({mac: '02:7d:4a:91:c3:65', name: 'Former Mesh Extender B', displayName: 'Former Mesh Extender B'}),
  ];
}

function fixtureExtenders(): Client[] {
  return [
    makeClient({mac: '02:7d:4a:91:c3:21', name: 'Mesh Extender A', displayName: 'Mesh Extender A'}),
    makeClient({mac: '02:7d:4a:91:c3:76', name: 'Backhaul Link', displayName: 'Backhaul Link'}),
  ];
}

function makeSnapshot(
  clients: readonly Client[] = fixtureClients(),
  overrides: Partial<ClientsSnapshot> = {},
): ClientsSnapshot {
  return {
    clients,
    extenders: fixtureExtenders(),
    source: 'device-list',
    issues: [],
    memory: 'unavailable',
    readAt: 0,
    ...overrides,
  };
}

function wrapClients(fake: TestClients, withoutSettings = false): PluginClients {
  const source = fake.source;
  const wrapped: PluginClients = {
    ...source,
    watch: (options) => {
      watchIntervals.push(options?.intervalMs);

      return new Observable<ClientsState>((subscriber) => {
        activeWatchers += 1;

        const subscription = source.watch(options).subscribe(subscriber);

        return () => {
          activeWatchers -= 1;

          subscription.unsubscribe();
        };
      });
    },
  };

  if (!withoutSettings) {
    return wrapped;
  }

  const without: Partial<PluginClients> = {...wrapped};

  delete without.settings;

  return without as PluginClients;
}

function clientSettings(overrides: Partial<ClientSettings> = {}): ClientSettings {
  return {
    mac: ACTIVE_MAC,
    name: 'Client A',
    fixedIp: null,
    lanNetworks: [
      {segment: 'Bridge0', description: 'Home', network: '192.168.1.0/24', address: '192.168.1.1'},
    ],
    wifi: null,
    access: {kind: 'permit'},
    storedSchedule: null,
    priority: 6,
    speedLimit: {kind: 'none'},
    schedules: [],
    policyIds: [],
    readAt: 1,
    ...overrides,
  } as ClientSettings;
}

function storageInstance(): PluginStorage {
  return {
    get: (key) => storageGet(key),
    set: (key, value) => storageSet(key, value),
    delete: () => Promise.resolve(),
    keys: () => Promise.resolve([]),
  };
}

interface MountOptions {
  mws?: TestMwsOptions;
  clients?: TestClientsOptions | false;
  withoutSettings?: boolean;
}

function mountWidget(i18n: PluginI18n = createTestI18n(enCatalog), options: MountOptions = {}): void {
  host = document.createElement('div');

  document.body.append(host);

  const clientsOption = options.clients === undefined ? {snapshot: makeSnapshot()} : options.clients;
  const fixtureContext = createTestPluginContext({
    i18n,
    storage: {instance: storageInstance()},
    device: clientsOption === false
      ? {domain: false}
      : {domain: {clients: clientsOption, ...(options.mws === undefined ? {} : {mws: options.mws})}},
  });

  pluginContextFixtures.push(fixtureContext);

  currentClients = fixtureContext.clients;
  watchIntervals = [];
  activeWatchers = 0;

  let device = fixtureContext.context.device;

  if (currentClients !== undefined) {
    device = {
      ...device,
      domain: {...device.domain, clients: wrapClients(currentClients, options.withoutSettings)},
    };
  }

  const ctx = {...fixtureContext.context, device} as PluginContext;

  app = createApp(App, {ctx});

  app.mount(host);
}

function unmountPluginContextFixtures(): void {
  for (const pluginContextFixture of pluginContextFixtures) {
    pluginContextFixture.unmount();
  }
}

function currentTileTitle(): string | undefined {
  return pluginContextFixtures.at(-1)?.tileTitles.at(-1);
}

function clickSettings(): void {
  pluginContextFixtures.at(-1)?.tile.click('settings');
}

function text(): string {
  return host.textContent ?? '';
}

function tableEl(): MndwTable<ClientRecord> | null {
  return host.querySelector<MndwTable<ClientRecord>>('mndw-table');
}

async function flush(): Promise<void> {
  for (let index = 0; index < 12; index += 1) {
    await Promise.resolve();
  }

  await tableEl()?.updateComplete;
}

function tableShadow(): ShadowRoot {
  const shadow = tableEl()?.shadowRoot;

  if (shadow === null || shadow === undefined) {
    throw new Error('mndw-table has no shadow root');
  }

  return shadow;
}

function rowNames(): string[] {
  return (tableEl()?.rows ?? []).map((row) => row.displayName);
}

function openClientDialog() {
  return pluginContextFixtures.at(-1)?.overlay.layers.at(-1);
}

function nameButton(mac: string): HTMLButtonElement | null {
  return host.querySelector<HTMLButtonElement>(`button.client-name--button[data-client-settings="${mac}"]`);
}

function clickRow(mac: string): void {
  const cell = tableShadow().querySelector<HTMLElement>(
    `[part~="row"][data-row-key="${mac}"] [part~="cell"]`,
  );

  if (cell === null) {
    throw new Error(`no row for ${mac}`);
  }

  cell.dispatchEvent(new MouseEvent('click', {bubbles: true, composed: true, button: 0}));
}

function clickSlotted(target: HTMLElement): void {
  const table = tableEl();

  if (table === null) {
    throw new Error('no table');
  }

  const path: EventTarget[] = [];
  let node: Node | null = target;

  while (node !== null && node !== table) {
    path.push(node);

    node = node.parentNode;
  }

  const slotted = [...path].reverse().find((candidate): candidate is HTMLElement =>
    candidate instanceof HTMLElement && candidate.hasAttribute('slot')
  );
  let shadowNode: Node | null = slotted === undefined
    ? null
    : table.shadowRoot?.querySelector(`slot[name="${slotted.getAttribute('slot') ?? ''}"]`) ?? null;

  while (shadowNode !== null) {
    path.push(shadowNode);

    shadowNode = shadowNode.parentNode;
  }

  path.push(table);

  const event = new MouseEvent('click', {bubbles: true, composed: true, button: 0});

  Object.defineProperty(event, 'composedPath', {value: () => path});
  target.dispatchEvent(event);
}

function focusDialog(): void {
  const layer = openClientDialog();
  const target = layer?.contentElement.querySelector<HTMLElement>('[data-overlay-initial-focus]')
    ?? layer?.contentElement;

  target?.focus();
}

type MndwInputHost = HTMLElement & {value: string};

function dialogInput(index: number): MndwInputHost {
  const layer = openClientDialog();
  const input = layer?.contentElement.querySelectorAll<MndwInputHost>('mndw-input')[index];

  if (input === undefined) {
    throw new Error('no dialog input');
  }

  return input;
}

function headers(): string[] {
  return [...tableShadow().querySelectorAll('[part~="header-cell"]')]
    .map((cell) => cell.textContent?.trim() ?? '')
    .filter((label) => label !== '');
}

type MndwSwitchHost = HTMLElement & {checked: boolean};

function offlineToggle(): MndwSwitchHost {
  const input = host.querySelector<MndwSwitchHost>('header mndw-switch');

  if (input === null) {
    throw new Error('no Show offline toggle');
  }

  return input;
}

function setOffline(value: boolean): void {
  const toggle = offlineToggle();

  toggle.checked = value;

  toggle.dispatchEvent(new Event('change', {bubbles: true}));
}

beforeEach(() => {
  vi.useFakeTimers();

  store = new Map();
  storageGet = vi.fn((key: string) => Promise.resolve(store.get(key) ?? null));
  storageSet = vi.fn((key: string, value: string) => {
    store.set(key, value);

    return Promise.resolve();
  });
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  watchIntervals = [];
  activeWatchers = 0;
  currentClients = undefined;

  vi.mocked(openSettingsDialog).mockClear();
});

afterEach(() => {
  app?.unmount();

  app = null;

  unmountPluginContextFixtures();

  pluginContextFixtures.length = 0;

  host?.remove();
  warn.mockRestore();
  vi.useRealTimers();
});

describe('initial render', () => {
  it('shows the loading copy and a bare header before the first response', () => {
    mountWidget(undefined, {clients: {}});

    expect(text()).toContain('Loading clients…');
    expect(host.querySelector('.clients-widget__header > span')).toBeNull();
    expect(currentTileTitle()).toBe('Clients');
  });

  it('keeps header visible while widget content scrolls', () => {
    mountWidget();

    const widget = host.querySelector<HTMLElement>('.clients-widget');
    const header = host.querySelector<HTMLElement>('.clients-widget__header');

    if (widget === null || header === null) {
      throw new Error('widget header was not rendered');
    }

    expect(getComputedStyle(widget).overflow).toBe('hidden');
    expect(getComputedStyle(header).position).toBe('sticky');
    expect(getComputedStyle(header).top).toBe('0px');
    expect(header.classList.contains('mndw-table-controls')).toBe(true);
  });

  it('makes the table header sticky via the built-in attribute', async () => {
    mountWidget();
    await flush();

    expect(tableEl()?.hasAttribute('sticky-header')).toBe(true);
  });
});

describe('missing clients service', () => {
  it('shows the English update mndw text without watching', async () => {
    mountWidget(undefined, {clients: false});
    await flush();

    expect(text()).toContain(`Failed to show device list: ${enCatalog['update-required']}`);
    expect(watchIntervals).toEqual([]);
  });

  it('shows the Russian update mndw text', async () => {
    mountWidget(createTestI18n(ruCatalog), {clients: false});
    await flush();

    expect(text()).toContain(`Ошибка списка устройств: ${ruCatalog['update-required']}`);
  });

  it('translates the update mndw text after a locale change', async () => {
    const i18n = createTestI18n(enCatalog);

    mountWidget(i18n, {clients: false});
    await flush();
    expect(text()).toContain(enCatalog['update-required']);

    i18n.setLocale('ru', ruCatalog);
    await nextTick();
    await flush();

    expect(text()).toContain(ruCatalog['update-required']);
    expect(text()).not.toContain(enCatalog['update-required']);
  });
});

describe('locale reactivity', () => {
  it('updates the host tile title and offline label without remounting', async () => {
    const i18n = createTestI18n({
      'title': 'Clients EN',
      'show-offline': 'Offline EN',
    });

    mountWidget(i18n);

    expect(currentTileTitle()).toBe('Clients EN');
    expect(host.querySelector('.clients-widget__header > span')).toBeNull();
    i18n.setLocale(
      'ru',
      {
        'title': 'Клиенты RU',
        'show-offline': 'Не в сети RU',
      },
    );
    await nextTick();

    expect(currentTileTitle()).toBe('Клиенты RU');
    expect(text()).toContain('Не в сети RU');
  });
});

describe('successful load', () => {
  it('renders active clients only, keeping inactive ones cached', async () => {
    mountWidget();
    await flush();

    expect(rowNames()).toEqual(['Client A']);
    expect(text()).toContain('Client A');
  });

  it('sorts clients by display name', async () => {
    mountWidget(
      undefined,
      {
        clients: {
          snapshot: makeSnapshot(
            [
              makeClient({mac: '02:00:00:00:00:01', name: 'zeta', displayName: 'zeta'}),
              makeClient({mac: '02:00:00:00:00:02', name: 'Alpha', displayName: 'Alpha'}),
            ],
            {extenders: []},
          ),
        },
      },
    );
    await flush();

    expect(rowNames()).toEqual(['Alpha', 'zeta']);
  });

  it('excludes mesh extenders', async () => {
    mountWidget();
    await flush();

    setOffline(true);
    await flush();

    expect(rowNames()).not.toContain('Mesh Extender A');
    expect(rowNames()).not.toContain('Backhaul Link');
  });

  it('renders the activity indicator before each client name', async () => {
    mountWidget();
    await flush();

    expect(headers()[0]).toBe('Name');
    expect(headers()).not.toContain('Online');

    const nameCell = host.querySelector('.client-name-cell');

    expect(nameCell?.firstElementChild?.classList.contains('clients-table__status-indicator')).toBe(true);
    expect(nameCell?.querySelector('.client-name')?.textContent).toBe('Client A');
  });
});

describe('show offline', () => {
  it('reveals cached inactive clients without another read', async () => {
    mountWidget();
    await flush();
    expect(currentClients?.refreshCalls).toEqual([]);

    setOffline(true);
    await flush();

    expect(rowNames()).toEqual(['Client A', 'Former Client A', 'Former Mesh Extender B']);
    expect(host.querySelector('.clients-widget__header > span')).toBeNull();
    expect(currentClients?.refreshCalls).toEqual([]);
    expect(watchIntervals).toEqual([3000]);
  });

  it('persists the choice', async () => {
    mountWidget();
    await flush();

    setOffline(true);
    await flush();

    expect(storageSet).toHaveBeenCalledWith('show-offline', 'true');
  });
});

describe('watching', () => {
  it('watches with the default 3s interval and stops on unmount', async () => {
    mountWidget();
    await flush();

    expect(watchIntervals).toEqual([3000]);
    expect(activeWatchers).toBe(1);

    app?.unmount();

    app = null;

    expect(activeWatchers).toBe(0);
  });

  it('updates rows from a new snapshot', async () => {
    mountWidget();
    await flush();
    expect(rowNames()).toEqual(['Client A']);

    currentClients?.setSnapshot(makeSnapshot([
      makeClient({mac: '02:00:00:00:00:09', name: 'New Client', displayName: 'New Client'}),
    ]));
    await flush();

    expect(rowNames()).toEqual(['New Client']);
  });

  it('keeps rows while ClientsState reports refreshing', async () => {
    mountWidget();
    await flush();

    currentClients?.setState({refreshing: true});
    await flush();

    expect(rowNames()).toEqual(['Client A']);
    expect(host.querySelector('.clients-widget__stale--sr-only')).not.toBeNull();
  });

  it('does not start a watch when the stored interval arrives after unmount', async () => {
    let releaseInterval: (value: string | null) => void = () => {};

    storageGet = vi.fn((key: string) => {
      if (key === 'refresh-interval') {
        return new Promise<string | null>((resolve) => {
          releaseInterval = resolve;
        });
      }

      return Promise.resolve(null);
    });

    mountWidget();
    await flush();
    expect(watchIntervals).toEqual([3000]);

    app?.unmount();

    app = null;

    expect(activeWatchers).toBe(0);

    releaseInterval('5');
    await flush();

    expect(watchIntervals).toEqual([3000]);
    expect(activeWatchers).toBe(0);
  });
});

describe('errors', () => {
  it('shows the table error when the first read fails', async () => {
    mountWidget(undefined, {clients: {}});
    await flush();

    currentClients?.setState({error: new ClientsReadError('NO_ANSWER', 'offline')});
    await flush();

    expect(text()).toContain('Failed to show device list');
    expect(text()).toContain('offline');
    expect(text()).not.toMatch(/Clients \(/);
    expect(host.querySelector('.clients-widget__stale--sr-only')).not.toBeNull();
    expect(host.querySelector('.clients-widget__stale')?.textContent).not.toContain('Data may be out of date');
    expect(host.querySelector('.clients-widget__stale mndw-button')).toBeNull();
  });

  it('retains stale rows and shows a stale indicator with the last read time', async () => {
    vi.setSystemTime(new Date(2026, 0, 2, 10, 20, 30));
    mountWidget(
      undefined,
      {
        clients: {
          snapshot: makeSnapshot(
            fixtureClients(),
            {
              readAt: new Date(2026, 0, 2, 10, 5, 0).getTime(),
            },
          ),
        },
      },
    );
    await flush();

    const liveRegion = host.querySelector<HTMLElement>('.clients-widget__stale [role="status"]');

    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent?.trim()).toBe('');
    expect(rowNames()).toEqual(['Client A']);

    currentClients?.setState({error: new ClientsReadError('NO_ANSWER', 'flaky')});
    await flush();

    expect(rowNames()).toEqual(['Client A']);
    expect(text()).toContain('Client A');
    expect(text()).not.toContain('Failed to show device list');

    const indicator = host.querySelector<HTMLElement>('.clients-widget__stale');
    const status = indicator?.querySelector<HTMLElement>('[role="status"]');
    const retryButton = indicator?.querySelector<HTMLElement>('mndw-button');

    expect(status).toBe(liveRegion);
    expect(indicator?.classList.contains('clients-widget__stale--sr-only')).toBe(false);
    expect(indicator?.classList.contains('mndw-alert--warning')).toBe(true);
    expect(status?.textContent).toContain('Data may be out of date — last updated at 10:05:00.');
    expect(status?.textContent).not.toContain('10:20:30');
    expect(retryButton?.textContent?.trim()).toBe('Retry');
    expect(status?.contains(retryButton ?? null)).toBe(false);
    expect(warn).toHaveBeenCalled();
  });

  it('refetches immediately on Retry and clears the indicator on the next success', async () => {
    mountWidget(
      undefined,
      {
        clients: {
          snapshot: makeSnapshot(),
          refresh: () => {
            const next = makeSnapshot();

            currentClients?.setSnapshot(next);

            return next;
          },
        },
      },
    );
    await flush();

    const liveRegion = host.querySelector<HTMLElement>('.clients-widget__stale [role="status"]');

    currentClients?.setState({error: new ClientsReadError('NO_ANSWER', 'flaky')});
    await flush();
    expect(host.querySelector('.clients-widget__stale--sr-only')).toBeNull();

    host.querySelector<HTMLElement>('.clients-widget__stale mndw-button')?.click();
    await flush();

    expect(currentClients?.refreshCalls).toHaveLength(1);
    expect(host.querySelector('.clients-widget__stale--sr-only')).not.toBeNull();
    expect(text()).not.toContain('Data may be out of date');
    expect(rowNames()).toEqual(['Client A']);
    expect(host.querySelector('.clients-widget__stale [role="status"]')).toBe(liveRegion);
    expect(liveRegion?.textContent?.trim()).toBe('');
  });

  it('recovers on a later success after an initial failure', async () => {
    mountWidget(undefined, {clients: {}});
    await flush();

    currentClients?.setState({error: new ClientsReadError('NO_ANSWER', 'offline')});
    await flush();
    expect(text()).toContain('Failed to show device list');

    currentClients?.setSnapshot(makeSnapshot());
    await flush();

    expect(text()).not.toContain('Failed to show device list');
    expect(rowNames()).toEqual(['Client A']);
  });

  it('logs a failed Retry once', async () => {
    const retryError = new ClientsReadError('NO_ANSWER', 'retry failed');

    mountWidget(
      undefined,
      {
        clients: {
          snapshot: makeSnapshot(),
          refresh: () => {
            currentClients?.setState({error: retryError});

            throw retryError;
          },
        },
      },
    );
    await flush();
    currentClients?.setState({error: new ClientsReadError('NO_ANSWER', 'flaky')});
    await flush();
    warn.mockClear();

    host.querySelector<HTMLElement>('.clients-widget__stale mndw-button')?.click();
    await flush();

    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('empty states', () => {
  it('distinguishes active-only from show-offline', async () => {
    mountWidget(undefined, {clients: {snapshot: makeSnapshot([], {extenders: []})}});
    await flush();

    expect(text()).toContain('No clients connected');

    setOffline(true);
    await flush();

    expect(text()).toContain('No clients found');
  });
});

describe('cell formatting', () => {
  it('renders uptime as a duration and last-seen as elapsed time', async () => {
    store.set('column-visibility', JSON.stringify({lastSeen: true}));
    mountWidget();
    await flush();

    expect(text()).toContain('24m 43s');
    expect(text()).toContain('12s ago');
  });

  it('renders a dash for null values', async () => {
    mountWidget(
      undefined,
      {
        clients: {
          snapshot: makeSnapshot(
            [
              makeClient({
                mac: '02:00:00:00:00:01',
                name: null,
                hostname: null,
                displayName: '02:00:00:00:00:01',
                ipv4: null,
                link: {kind: 'unknown', node: {kind: 'controller'}},
                uptime: null,
                lastSeen: null,
                traffic: null,
              }),
            ],
            {extenders: []},
          ),
        },
      },
    );
    await flush();

    const shadowText = tableShadow().textContent ?? '';
    const rendered = text();

    expect(`${shadowText} ${rendered}`).toContain('—');
  });

  it('renders speed and port in one Connection cell', async () => {
    mountWidget();
    await flush();

    expect(text()).toContain('1,000 Mb/s');
    expect(text().replace(/\s+/g, ' ')).toContain('1,000 Mb/s Port 2');
  });
});

describe('storage', () => {
  it('hides Last seen by default, with offline off and 3s refresh', async () => {
    mountWidget();
    await flush();

    expect(headers()).toEqual(['Name', 'Address', 'Connection', 'Uptime']);
    expect(offlineToggle().checked).toBe(false);
    expect(watchIntervals).toEqual([3000]);
  });

  it('restores the stored column, offline, and interval keys', async () => {
    store.set(
      'column-visibility',
      JSON.stringify({address: false, connection: true, uptime: true, lastSeen: true}),
    );
    store.set('show-offline', 'true');
    store.set('refresh-interval', '5');

    mountWidget();
    await flush();

    expect(headers()).not.toContain('Address');
    expect(headers()).toContain('Last seen');
    expect(offlineToggle().checked).toBe(true);
    expect(watchIntervals.at(-1)).toBe(5000);
    expect(activeWatchers).toBe(1);
    expect(currentClients?.refreshCalls).toEqual([]);
  });

  it.each(['1', '2'])('reads a stored %s second interval as 3 seconds without warning', async (raw) => {
    store.set('refresh-interval', raw);

    mountWidget();
    await flush();

    expect(warn).not.toHaveBeenCalled();
    expect(watchIntervals.at(-1)).toBe(3000);
    expect(activeWatchers).toBe(1);
  });

  it('does not clobber a user action that landed before the read resolved', async () => {
    let releaseOffline: (value: string | null) => void = () => {};

    storageGet = vi.fn((key: string) => {
      if (key === 'show-offline') {
        return new Promise<string | null>((resolve) => {
          releaseOffline = resolve;
        });
      }

      return Promise.resolve(null);
    });

    mountWidget();
    await flush();

    setOffline(true);
    await flush();
    expect(offlineToggle().checked).toBe(true);

    releaseOffline('false');
    await flush();
    expect(offlineToggle().checked).toBe(true);
  });

  it.each([
    ['column-visibility', 'not json'],
    ['column-visibility', '"a string"'],
    ['show-offline', 'maybe'],
    ['refresh-interval', '0'],
    ['refresh-interval', '11'],
    ['refresh-interval', 'fast'],
  ])('falls back to the default for a malformed %s and warns', async (key, value) => {
    store.set(key, value);
    mountWidget();
    await flush();

    expect(warn).toHaveBeenCalled();
    expect(headers()).toContain('Address');
    expect(offlineToggle().checked).toBe(false);
    expect(watchIntervals.at(-1)).toBe(3000);
  });

  it('restores the stored RSSI thresholds', async () => {
    store.set('rssi-thresholds', JSON.stringify({good: -60, fair: -70}));

    mountWidget();
    await flush();

    clickSettings();
    await flush();

    expect(vi.mocked(openSettingsDialog).mock.calls[0][1].rssiThresholds).toEqual({good: -60, fair: -70});
  });

  it.each([
    ['malformed json', 'not json'],
    ['an out-of-range value', JSON.stringify({good: -10, fair: -75})],
    ['a good threshold below the fair one', JSON.stringify({good: -80, fair: -70})],
    ['a non-integer', JSON.stringify({good: -65.5, fair: -75})],
  ])('falls back to the default RSSI thresholds for %s and warns', async (_label, value) => {
    store.set('rssi-thresholds', value);

    mountWidget();
    await flush();

    clickSettings();
    await flush();

    expect(vi.mocked(openSettingsDialog).mock.calls[0][1].rssiThresholds).toEqual({good: -65, fair: -75});
    expect(warn).toHaveBeenCalled();
  });

  it('merges a partial column config onto defaults with Last seen hidden', async () => {
    store.set('column-visibility', JSON.stringify({connection: false, unknownColumn: true}));
    mountWidget();
    await flush();

    expect(headers()).not.toContain('Connection');
    expect(headers()).toContain('Address');
    expect(headers()).not.toContain('Last seen');
  });

  it('reads the Address visibility stored under its old id `ip`', async () => {
    store.set('column-visibility', JSON.stringify({ip: false, connection: false, uptime: true, lastSeen: true}));
    mountWidget();
    await flush();

    expect(headers()).toEqual(['Name', 'Uptime', 'Last seen']);
  });

  it('keeps Address visible when the old `ip` entry says so', async () => {
    store.set('column-visibility', JSON.stringify({ip: true, connection: false}));
    mountWidget();
    await flush();

    expect(headers()).toEqual(['Name', 'Address', 'Uptime']);
  });

  it('prefers a stored `address` over a leftover `ip`', async () => {
    store.set('column-visibility', JSON.stringify({ip: false, address: true}));
    mountWidget();
    await flush();

    expect(headers()).toContain('Address');
  });

  it('writes the new id, and no `ip`, on the next save of a migrated tile', async () => {
    store.set('column-visibility', JSON.stringify({ip: false, connection: true, uptime: true, lastSeen: true}));
    mountWidget();
    await flush();
    clickSettings();
    await flush();
    vi.mocked(openSettingsDialog).mock.calls.at(-1)?.[1].onColumnChange('uptime', false);
    await flush();

    expect(JSON.parse(store.get('column-visibility') ?? '{}')).toEqual({
      address: false,
      connection: true,
      uptime: false,
      lastSeen: true,
    });
  });

  it('stays usable when a write rejects, without showing a table error', async () => {
    storageSet = vi.fn().mockRejectedValue(new Error('quota'));

    mountWidget();
    await flush();

    setOffline(true);
    await flush();

    expect(offlineToggle().checked).toBe(true);
    expect(text()).not.toContain('Failed to show device list');
  });
});

describe('settings', () => {
  it('opens the dialog with current state and wires the callbacks', async () => {
    const i18n = createTestI18n(enCatalog);

    mountWidget(i18n);
    await flush();

    expect(pluginContextFixtures.at(-1)?.tile.actions).toMatchObject([
      {id: 'settings', icon: 'settings', label: 'Client settings'},
    ]);
    expect(host.querySelector('header mndw-button')).toBeNull();
    expect(host.querySelector('header mndw-switch')).not.toBeNull();

    i18n.setLocale('ru', ruCatalog);
    await nextTick();

    expect(pluginContextFixtures.at(-1)?.tile.actions).toMatchObject([
      {id: 'settings', label: ruCatalog.settings},
    ]);
    expect(headers()).toContain('Адрес');

    clickSettings();
    await flush();

    expect(openSettingsDialog).toHaveBeenCalledTimes(1);

    const options = vi.mocked(openSettingsDialog).mock.calls[0][1];

    expect(options.visibility).toMatchObject({address: true, connection: true});
    expect(options.visibility.lastSeen).toBe(false);
    expect(options.refreshIntervalSeconds).toBe(3);
    expect(options.rssiThresholds).toEqual({good: -65, fair: -75});

    options.onColumnChange('connection', false);
    await flush();
    expect(headers()).not.toContain('Connection');
    expect(storageSet).toHaveBeenCalledWith('column-visibility', expect.stringContaining('"connection":false'));
  });

  it('shows Last seen and persists it when enabled in settings', async () => {
    mountWidget();
    await flush();

    clickSettings();
    await flush();

    const options = vi.mocked(openSettingsDialog).mock.calls[0][1];

    options.onColumnChange('lastSeen', true);
    await flush();

    expect(headers()).toContain('Last seen');
    expect(storageSet).toHaveBeenCalledWith('column-visibility', expect.stringContaining('"lastSeen":true'));
  });

  it('applies an interval change without an extra read', async () => {
    mountWidget();
    await flush();

    clickSettings();
    await flush();

    const options = vi.mocked(openSettingsDialog).mock.calls[0][1];

    options.onRefreshIntervalChange(4);
    await flush();

    expect(currentClients?.refreshCalls).toEqual([]);
    expect(storageSet).toHaveBeenCalledWith('refresh-interval', '4');
    expect(watchIntervals.at(-1)).toBe(4000);
    expect(activeWatchers).toBe(1);
  });

  it('keeps exactly one watch active after an interval change', async () => {
    mountWidget();
    await flush();
    expect(activeWatchers).toBe(1);

    clickSettings();
    await flush();

    vi.mocked(openSettingsDialog).mock.calls[0][1].onRefreshIntervalChange(5);
    await flush();

    expect(watchIntervals).toEqual([3000, 5000]);
    expect(activeWatchers).toBe(1);
  });

  it('applies a threshold change to wireless cells at once and persists it', async () => {
    mountWidget(
      undefined,
      {
        clients: {
          snapshot: makeSnapshot(
            [
              makeClient({
                mac: '02:00:00:00:00:01',
                name: 'Wi-Fi',
                hostname: null,
                displayName: 'Wi-Fi',
                link: {
                  kind: 'wifi',
                  node: {kind: 'controller'},
                  accessPoint: 'ap-1',
                  band: '2.4',
                  mlo: false,
                  rssi: -50,
                  txRate: 300,
                  spatialStreams: 2,
                },
                traffic: null,
              }),
            ],
            {extenders: []},
          ),
        },
      },
    );
    await flush();

    expect(host.querySelector('.connection-cell__rssi--good')).not.toBeNull();

    clickSettings();
    await flush();

    vi.mocked(openSettingsDialog).mock.calls[0][1].onRssiThresholdsChange({good: -40, fair: -45});
    await flush();

    expect(host.querySelector('.connection-cell__rssi--weak')).not.toBeNull();
    expect(host.querySelector('.connection-cell__rssi--good')).toBeNull();
    expect(currentClients?.refreshCalls).toEqual([]);
    expect(storageSet).toHaveBeenCalledWith('rssi-thresholds', '{"good":-40,"fair":-45}');
  });
});

describe('client settings dialog', () => {
  function settingsOptions(overrides: Partial<TestClientsOptions> = {}): TestClientsOptions {
    return {
      snapshot: makeSnapshot(),
      settings: () => clientSettings(),
      ...overrides,
    };
  }

  it('opens the dialog for a click on an online client row', async () => {
    mountWidget(undefined, {clients: settingsOptions()});
    await flush();

    clickRow(ACTIVE_MAC);
    await flush();

    const layer = openClientDialog();

    expect(layer?.options.kind).toBe('modal');
    expect(layer?.options.title).toBe('Client settings');
    expect(layer?.contentElement.querySelector('.client-settings__name')?.textContent).toBe('Client A');
    expect(layer?.contentElement.querySelector('.client-settings__identity')?.textContent).toContain(ACTIVE_MAC);
  });

  it('opens the dialog for a click on an offline client row', async () => {
    mountWidget(undefined, {clients: settingsOptions()});
    await flush();
    setOffline(true);
    await flush();

    clickRow(OFFLINE_MAC);
    await flush();

    const layer = openClientDialog();

    expect(layer?.contentElement.querySelector('.client-settings__name')?.textContent).toBe('Former Client A');
  });

  it('opens from the name button and returns focus to it on closing', async () => {
    mountWidget(undefined, {clients: settingsOptions()});
    await flush();

    const button = nameButton(ACTIVE_MAC);

    if (button === null) {
      throw new Error('no name button');
    }

    button.focus();
    button.click();
    await flush();
    focusDialog();

    const layer = openClientDialog();

    expect(layer).toBeDefined();

    layer?.cancel();

    await layer?.closed;
    await flush();

    expect(document.activeElement).toBe(button);
  });

  it('returns focus to the name button after the table re-sorts while open', async () => {
    mountWidget(
      undefined,
      {
        clients: settingsOptions({
          snapshot: makeSnapshot(
            [
              makeClient({mac: '02:00:00:00:00:01', name: 'Zulu', displayName: 'Zulu'}),
              makeClient({mac: '02:00:00:00:00:02', name: 'Alpha', displayName: 'Alpha'}),
            ],
            {extenders: []},
          ),
        }),
      },
    );
    await flush();

    const zulu = nameButton('02:00:00:00:00:01');

    zulu?.focus();
    zulu?.click();
    await flush();
    focusDialog();

    currentClients?.setSnapshot(makeSnapshot(
      [
        makeClient({mac: '02:00:00:00:00:01', name: 'Aardvark', displayName: 'Aardvark'}),
        makeClient({mac: '02:00:00:00:00:02', name: 'Alpha', displayName: 'Alpha'}),
      ],
      {extenders: []},
    ));
    await flush();

    const layer = openClientDialog();

    layer?.cancel();

    await layer?.closed;
    await flush();

    expect((document.activeElement as HTMLElement | null)?.getAttribute('data-client-settings'))
      .toBe('02:00:00:00:00:01');
  });

  it('returns focus to the table when the row is gone on closing', async () => {
    mountWidget(undefined, {clients: settingsOptions()});
    await flush();

    const button = nameButton(ACTIVE_MAC);

    button?.focus();
    button?.click();
    await flush();
    focusDialog();

    currentClients?.setSnapshot(makeSnapshot(
      [
        makeClient({mac: '02:00:00:00:00:09', name: 'Other client', displayName: 'Other client'}),
      ],
      {extenders: []},
    ));
    await flush();
    expect(nameButton(ACTIVE_MAC)).toBeNull();

    const layer = openClientDialog();

    layer?.cancel();

    await layer?.closed;
    await flush();

    expect(document.activeElement).toBe(tableEl());
  });

  it('returns focus to the card when the row and the table are gone on closing', async () => {
    mountWidget(undefined, {clients: settingsOptions()});
    await flush();

    const button = nameButton(ACTIVE_MAC);

    if (button === null) {
      throw new Error('no name button');
    }

    button.focus();
    button.click();
    await flush();
    focusDialog();
    currentClients?.setSnapshot(makeSnapshot([], {extenders: []}));
    await flush();
    expect(tableEl()).toBeNull();

    const layer = openClientDialog();

    layer?.cancel();

    await layer?.closed;
    await flush();

    expect(document.activeElement).toBe(host.querySelector('.clients-widget'));
  });

  it('does not open from the Wake on LAN button', async () => {
    mountWidget(undefined, {clients: settingsOptions()});
    await flush();
    setOffline(true);
    await flush();

    const wake = host.querySelector<HTMLElement>('.client-name-cell__wake');

    if (wake === null) {
      throw new Error('no wake button');
    }

    clickSlotted(wake);
    await flush();

    expect(pluginContextFixtures.at(-1)?.overlay.layers).toEqual([]);
  });

  it('does not open without settings() on the host', async () => {
    mountWidget(undefined, {clients: {snapshot: makeSnapshot()}, withoutSettings: true});
    await flush();

    expect(nameButton(ACTIVE_MAC)).toBeNull();
    expect(tableEl()?.activateOn).toBe('none');

    clickRow(ACTIVE_MAC);
    await flush();

    expect(pluginContextFixtures.at(-1)?.overlay.layers).toEqual([]);
  });

  it('does not open without the clients service', async () => {
    mountWidget(undefined, {clients: false});
    await flush();

    expect(host.querySelector('button.client-name--button')).toBeNull();
    expect(pluginContextFixtures.at(-1)?.overlay.layers).toEqual([]);
  });

  it('keeps the typed value while the table refreshes behind the dialog', async () => {
    mountWidget(undefined, {clients: settingsOptions()});
    await flush();

    nameButton(ACTIVE_MAC)?.click();
    await flush();

    const input = dialogInput(0);

    input.value = 'Draft name';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    await flush();

    currentClients?.setSnapshot(makeSnapshot(
      [makeClient({name: 'Renamed elsewhere', displayName: 'Renamed elsewhere'})],
      {extenders: []},
    ));
    await flush();

    expect(dialogInput(0).value).toBe('Draft name');
    expect(rowNames()).toEqual(['Renamed elsewhere']);
  });
});

describe('wake on LAN', () => {
  function wakeCalls(): TestClients['wakeCalls'] {
    return currentClients?.wakeCalls ?? [];
  }

  function wakeButtons(): HTMLElement[] {
    return [...host.querySelectorAll<HTMLElement>('.client-name-cell mndw-button')];
  }

  function toasts(): unknown[] {
    return pluginContextFixtures.at(-1)?.toastCalls ?? [];
  }

  async function showOfflineClients(wake?: TestClientsOptions['wake']): Promise<void> {
    mountWidget(
      undefined,
      {
        clients: {
          snapshot: makeSnapshot(),
          ...(wake === undefined ? {} : {wake}),
        },
      },
    );
    await flush();
    setOffline(true);
    await flush();
  }

  it('offers the action on offline rows only', async () => {
    await showOfflineClients();

    expect(rowNames()).toEqual(['Client A', 'Former Client A', 'Former Mesh Extender B']);
    expect(wakeButtons().map((button) => button.getAttribute('aria-label')))
      .toEqual(['Wake Former Client A', 'Wake Former Mesh Extender B']);
  });

  it('sends the wake command for the row alone and reports it as sent', async () => {
    await showOfflineClients();

    wakeButtons()[0].click();
    await flush();

    expect(wakeCalls()).toEqual([{mac: OFFLINE_MAC, options: {signal: expect.any(AbortSignal)}}]);
    expect(toasts()).toEqual([
      expect.objectContaining({
        type: 'success',
        message: 'Wake-up packet sent to Former Client A',
        options: {key: `wake-${OFFLINE_MAC}`, duration: 4000},
      }),
    ]);
    expect(wakeButtons()[0].textContent?.trim()).toBe('WoL');
  });

  it('shows the sending state and sends once while the request is pending', async () => {
    let resolveWake: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      resolveWake = resolve;
    });

    await showOfflineClients(() => pending);

    // A new columns array makes the table rebuild every row, which the owner saw as a jerk.
    const columns = (host.querySelector('mndw-table') as unknown as {columns: unknown}).columns;

    wakeButtons()[0].click();
    await flush();
    wakeButtons()[0].click();
    await flush();

    expect((host.querySelector('mndw-table') as unknown as {columns: unknown}).columns).toBe(columns);
    expect(wakeButtons()[0].textContent?.trim()).toBe('WoL');
    expect(wakeButtons()[0].getAttribute('aria-busy')).toBe('true');
    expect(wakeButtons()[1].textContent?.trim()).toBe('WoL');
    expect(wakeCalls()).toHaveLength(1);
    expect(toasts()).toEqual([]);

    resolveWake();
    await flush();

    expect(wakeButtons()[0].textContent?.trim()).toBe('WoL');
    expect((host.querySelector('mndw-table') as unknown as {columns: unknown}).columns).toBe(columns);
  });

  it('reports the device\'s error text and lets the user try again', async () => {
    await showOfflineClients(() => {
      throw new ClientActionError('REFUSED', 'refused', 'host not found');
    });

    wakeButtons()[0].click();
    await flush();

    expect(toasts()).toEqual([
      expect.objectContaining({
        type: 'error',
        message: 'Could not send the wake-up packet to Former Client A: host not found',
      }),
    ]);
    expect(wakeButtons()[0].textContent?.trim()).toBe('WoL');
  });

  it('uses a generic error text when the failure carries none', async () => {
    await showOfflineClients(() => {
      throw new Error('');
    });

    wakeButtons()[0].click();
    await flush();

    expect(toasts()).toEqual([
      expect.objectContaining({type: 'error', message: 'Could not send the wake-up packet to Former Client A'}),
    ]);
  });
});

describe('remembered connections of offline clients', () => {
  const SEEN_AT = Date.UTC(2026, 11, 20, 12);
  const THREE_DAYS_LATER = SEEN_AT + 3 * 86_400_000;
  const KITCHEN = 'cid-kitchen';
  const kitchenMesh: MwsSnapshot = {
    controller: null,
    extenders: [{cid: KITCHEN, name: 'Kitchen', model: 'Mesh node'} as MwsSnapshot['extenders'][number]],
    issues: [],
    readAt: THREE_DAYS_LATER,
  };

  function remembered(overrides: Partial<Client> = {}): Client {
    return offlineClient({
      lastLink: {kind: 'wifi', node: {kind: 'extender', cid: KITCHEN}, port: null, band: '5', seenAt: SEEN_AT},
      ...overrides,
    });
  }

  async function showOffline(client: Client, mws: TestMwsOptions | null = {snapshot: kitchenMesh}): Promise<void> {
    mountWidget(
      undefined,
      {
        clients: {snapshot: makeSnapshot([makeClient(), client], {memory: 'on', readAt: THREE_DAYS_LATER})},
        ...(mws === null ? {} : {mws}),
      },
    );
    await flush();
    setOffline(true);
    await flush();
  }

  function rememberedIcons(): HTMLElement[] {
    return [...host.querySelectorAll<HTMLElement>('.connection-cell__remembered')];
  }

  it('shows the icon of the link with the sentence as its name, for the client that is offline', async () => {
    await showOffline(remembered());

    const [icon, ...others] = rememberedIcons();

    expect(others).toEqual([]);
    expect(icon?.getAttribute('aria-label')).toBe('Last time: Wi-Fi, node "Kitchen", 3 days ago');
    expect(icon?.getAttribute('role')).toBe('img');
    expect(icon?.querySelector('mndw-icon')?.getAttribute('name')).toBe('wifi');
    expect(host.querySelector<HTMLElement & {text: string}>('mndw-tooltip')?.text).toBe(
      icon?.getAttribute('aria-label'),
    );
  });

  it('shows the cable icon and leaves the node out when the node has no name', async () => {
    await showOffline(
      remembered({
        lastLink: {kind: 'wired', node: {kind: 'extender', cid: 'cid-unknown'}, port: '1', band: null, seenAt: SEEN_AT},
      }),
    );

    const icon = rememberedIcons()[0];

    expect(icon?.getAttribute('aria-label')).toBe('Last time: cable, 3 days ago');
    expect(icon?.querySelector('mndw-icon')?.getAttribute('name')).toBe('ethernet-port');
  });

  it('keeps the online row as it is, with its speed and port', async () => {
    await showOffline(remembered());

    expect(text().replace(/\s+/g, ' ')).toContain('1,000 Mb/s Port 2');
  });

  it('shows no remembered icon for an offline client the memory has no entry for', async () => {
    await showOffline(offlineClient());

    expect(rememberedIcons()).toEqual([]);
  });

  it('takes the node name from the MWS service when it is there, and works without that service', async () => {
    await showOffline(remembered(), null);

    expect(rememberedIcons()[0]?.getAttribute('aria-label')).toBe('Last time: Wi-Fi, 3 days ago');
  });

  it('names the node with a later name of it, without reading the client list again', async () => {
    await showOffline(remembered(), {snapshot: {...kitchenMesh, extenders: []}});

    expect(rememberedIcons()[0]?.getAttribute('aria-label')).toBe('Last time: Wi-Fi, 3 days ago');

    pluginContextFixtures.at(-1)?.mws?.setSnapshot(kitchenMesh);
    await flush();

    expect(rememberedIcons()[0]?.getAttribute('aria-label')).toBe('Last time: Wi-Fi, node "Kitchen", 3 days ago');
    expect(currentClients?.refreshCalls).toEqual([]);
  });

  it('shows the same sentence in the dialog of the offline client', async () => {
    mountWidget(
      undefined,
      {
        clients: {
          snapshot: makeSnapshot([makeClient(), remembered()], {memory: 'on', readAt: THREE_DAYS_LATER}),
          settings: () => clientSettings(),
        },
        mws: {snapshot: kitchenMesh},
      },
    );
    await flush();
    setOffline(true);
    await flush();

    clickRow(OFFLINE_MAC);
    await flush();

    expect(openClientDialog()?.contentElement.querySelector('.client-settings__last-link')?.textContent)
      .toBe('Last time: Wi-Fi, node "Kitchen", 3 days ago');
  });

  it('is in Russian with the accepted sentence', async () => {
    mountWidget(
      createTestI18n(ruCatalog, 'ru'),
      {
        clients: {snapshot: makeSnapshot([makeClient(), remembered()], {memory: 'on', readAt: THREE_DAYS_LATER})},
        mws: {
          snapshot: {...kitchenMesh,
            extenders: [{...kitchenMesh.extenders[0], name: 'Кухня'} as MwsSnapshot['extenders'][number]]},
        },
      },
    );
    await flush();
    setOffline(true);
    await flush();

    expect(rememberedIcons()[0]?.getAttribute('aria-label')).toBe('Последний раз: по Wi-Fi, узел «Кухня», 3 дня назад');
  });
});
