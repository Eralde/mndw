import {flushSync, mount, unmount} from 'svelte';
import {afterEach, expect, it, vi} from 'vitest';
import {computeTooltipCoords} from '@mndw/ui';
import {
  type Client,
  ClientsReadError,
  type ClientsSnapshot,
  type ClientsState,
  type DeviceInfo,
  type InterfaceApplyResult,
  type InterfaceReplies,
  InterfaceWriteError,
  type PluginClients,
  type PluginInstance,
  type RciQuery,
  type Switchports,
} from '@mndw/sdk';
import {
  type TestClients,
  type TestClientsOptions,
  createTestI18n,
  createTestInterfaceReplies,
  createTestPluginContext,
} from '@mndw/sdk/testing';
import messages from '../i18n/en.json';
import ruMessages from '../i18n/ru.json';
import manifest from '../manifest.json';
import countersReply from './fixtures/counters.json';
import extenderFixture from './fixtures/interfaces.extender.json';
import interfacesFixture from './fixtures/interfaces.KN-4310.json';
import switchportsFixture from './fixtures/switchports.json';
import portColumnSource from './components/PortColumn.svelte?raw';
import portsWidgetSource from './PortsWidget.svelte?raw';
import PortsWidget from './PortsWidget.svelte';
import {createInstance} from './index.js';

type RciReply = Record<string, unknown>;

interface RciState {
  /** `show interface`, keyed the way the device keys it. */
  show: Record<string, RciReply>;
  /** `show sc interface`, keyed by interface id. */
  sc: Record<string, RciReply>;
  /** `show sc interface ipoe`; the device has none outside router mode. */
  ipoe: Record<string, RciReply>;
  mode: string;
  counters: Record<string, RciReply>;
  capabilities: Record<string, RciReply>;
  fail: boolean;
}

const capabilities = (speed: number): RciReply => ({mdi: {phy: [{speed, duplex: 'full'}]}});

function inventory(overrides: Partial<Switchports> = {}): Switchports {
  return {...(switchportsFixture as unknown as Switchports), ...overrides};
}

function kn2410DslInventory(): Switchports {
  return {
    list: [{
      id: 'DSL',
      label: 'DSL',
      index: 5,
      type: 'dsl',
      group: 'WAN',
      color: 'gray',
      interfaceId: 'Dsl0',
      isReversed: false,
      isCombo: false,
      isComboInverted: false,
    }],
    layout: [],
    hasPortStats: true,
  };
}

function deviceInfo(switchports: Switchports, components: readonly string[] = []): DeviceInfo {
  return {
    deviceName: '',
    vendor: '',
    manufacturer: '',
    model: '',
    series: '',
    region: '',
    hwId: '',
    hwVersion: '',
    firmwareVersion: '',
    firmwareRelease: '',
    features: [],
    components,
    switchports,
    usb: {ports: []},
    hasFeature: () => false,
    hasComponent: (name) => components.includes(name),
  };
}

function counterSnapshot(timestamp: number, rxBytes: number, txBytes: number): RciReply {
  return {
    timestamp: String(timestamp),
    rxbytes: String(rxBytes),
    txbytes: String(txBytes),
    rxpackets: '1000',
    txpackets: '1000',
    rxerrors: '0',
    txerrors: '0',
    rxdropped: '0',
    txdropped: '0',
  };
}

function defaultState(switchports: Switchports): RciState {
  const counterMap: Record<string, RciReply> = {};
  const capabilityMap: Record<string, RciReply> = {};

  for (const port of switchports.list) {
    counterMap[port.interfaceId] = counterSnapshot(8380, 1_000_000, 500_000);
    capabilityMap[port.interfaceId] = capabilities(port.id === 'LAN5' ? 10000 : 1000);
  }

  counterMap['GigabitEthernet0/3'] = countersReply;

  return {
    show: structuredClone(interfacesFixture.show) as Record<string, RciReply>,
    sc: structuredClone(interfacesFixture.sc) as Record<string, RciReply>,
    ipoe: {},
    mode: 'router',
    counters: counterMap,
    capabilities: capabilityMap,
    fail: false,
  };
}

/** The `show interface` entry of one interface; the fixture keys them by label, so it is found by `id`. */
function showEntry(state: RciState, interfaceId: string): RciReply {
  const entry = Object.values(state.show).find((candidate) => candidate.id === interfaceId);

  if (entry === undefined) {
    throw new Error(`no show entry for ${interfaceId}`);
  }

  return entry;
}

/** Changes live fields of one interface; a `undefined` value removes the field. */
function patchShow(state: RciState, interfaceId: string, patch: RciReply): void {
  const entry = showEntry(state, interfaceId);

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete entry[key];
    } else {
      entry[key] = value;
    }
  }
}

function setDescription(state: RciState, interfaceId: string, description: string | null): void {
  const entry = state.sc[interfaceId] ?? (state.sc[interfaceId] = {});

  if (description === null) {
    delete entry.description;
  } else {
    entry.description = description;
  }
}

/** The replies the host would hold for this state. Copies, because the helper freezes what it is given. */
function interfaceReplies(state: RciState): InterfaceReplies {
  return createTestInterfaceReplies({
    show: structuredClone(state.show),
    sc: structuredClone(state.sc),
    ipoe: structuredClone(state.ipoe),
    mode: state.mode,
  });
}

function queryData(query: RciQuery): Record<string, unknown> {
  return (query.data ?? {}) as Record<string, unknown>;
}

function replyFor(query: RciQuery, state: RciState): unknown {
  const name = typeof queryData(query).name === 'string' ? queryData(query).name as string : '';

  switch (query.path) {
    case 'show.interface.stat':
      return state.counters[name] ?? {};
    case 'show.interface.ethernet.capabilities':
      return state.capabilities[name] ?? {};
    default:
      return {};
  }
}

function makeClient(overrides: Partial<Client> = {}): Client {
  return {
    mac: '02:00:00:00:00:01',
    macKind: 'random',
    name: 'Device',
    hostname: null,
    displayName: 'Device',
    registered: true,
    ipv4: null,
    ipv6: [],
    segment: null,
    online: true,
    link: {kind: 'wired', node: {kind: 'controller'}, port: '4', speed: 1000},
    uptime: null,
    firstSeen: null,
    lastSeen: null,
    traffic: null,
    lastLink: null,
    ...overrides,
  };
}

function clientsSnapshot(
  clients: readonly Client[] = [],
  extenders: readonly Client[] = [],
): ClientsSnapshot {
  return {clients, extenders, source: 'device-list', issues: [], memory: 'unavailable', readAt: 0};
}

function wrapClients(
  fake: TestClients,
  watchIntervals: (number | undefined)[],
  watchers: {count: number},
): PluginClients {
  const source = fake.source;

  return {
    ...source,
    watch: (options) => {
      watchIntervals.push(options?.intervalMs);

      const inner = source.watch(options);

      return {
        subscribe: (next: (state: ClientsState) => void) => {
          watchers.count += 1;

          let active = true;
          const subscription = inner.subscribe(next);

          return {
            unsubscribe: () => {
              if (!active) {
                return;
              }

              active = false;
              watchers.count -= 1;

              subscription.unsubscribe();
            },
          };
        },
      } as unknown as ReturnType<PluginClients['watch']>;
    },
  };
}

interface SubscriberLike<T> {
  next(value: T): void;
  error(error: unknown): void;
  complete(): void;
}

/** A one-shot source with the `subscribe` surface `firstValueFrom` needs, without a direct rxjs dependency. */
function observableOf<T>(value: T): never {
  return {
    subscribe(subscriber: SubscriberLike<T>) {
      subscriber.next(value);
      subscriber.complete();

      return {unsubscribe: (): void => undefined};
    },
  } as never;
}

function failingObservable(): never {
  return {
    subscribe(subscriber: SubscriberLike<never>) {
      subscriber.error(new Error('rci unavailable'));

      return {unsubscribe: (): void => undefined};
    },
  } as never;
}

async function flush(): Promise<void> {
  for (let index = 0; index < 10; index++) {
    await Promise.resolve();
  }

  flushSync();
  await Promise.resolve();
  flushSync();
}

interface HarnessOptions {
  readonly switchports?: Switchports;
  readonly components?: readonly string[];
  readonly state?: RciState;
  /** Answers `device.interfaces.apply()`. Default: saves the description into `state.sc`, like the host. */
  readonly apply?: (queries: readonly RciQuery[], publish: () => InterfaceReplies) => Promise<InterfaceApplyResult>;
  readonly storedSettings?: unknown;
  readonly useInstance?: boolean;
  readonly clients?: TestClientsOptions | false;
}

async function createHarness(options: HarnessOptions = {}) {
  const switchports = options.switchports ?? inventory();
  const state = options.state ?? defaultState(switchports);
  const batches: RciQuery[][] = [];
  const watchIntervals: (number | undefined)[] = [];
  const watchers = {count: 0};
  const queue = vi.fn((request: RciQuery | RciQuery[]) => {
    const list = Array.isArray(request) ? request : [request];

    batches.push(list);

    if (state.fail) {
      return failingObservable();
    }

    const replies = list.map((query) => replyFor(query, state));

    // Like the real queue: one query answers with its reply, a batch with the list of replies.
    return observableOf(Array.isArray(request) ? replies : replies[0]);
  });
  const i18n = createTestI18n(messages);
  let setReplies: (replies: InterfaceReplies) => void = () => undefined;
  // The host re-reads after a write and publishes the result; the fake plays that through this.
  const publish = (): InterfaceReplies => {
    const replies = interfaceReplies(state);

    setReplies(replies);

    return replies;
  };
  const apply = async (queries: readonly RciQuery[]): Promise<InterfaceApplyResult> => {
    if (options.apply !== undefined) {
      return options.apply(queries, publish);
    }

    for (const query of queries) {
      const {description, name} = queryData(query);

      if (query.path === 'interface' && typeof name === 'string') {
        setDescription(state, name, typeof description === 'string' ? description : null);
      }
    }

    return {kind: 'written', replies: publish()};
  };
  const clientsOption = options.clients === undefined
    ? {snapshot: clientsSnapshot()}
    : options.clients;
  const fixture = createTestPluginContext({
    i18n,
    device: {
      info: deviceInfo(switchports, options.components),
      rci: {queue: queue as never},
      interfaces: {replies: interfaceReplies(state), apply},
      ...(clientsOption === false ? {domain: false} : {domain: {clients: clientsOption}}),
    },
  });
  const currentClients = fixture.clients;
  const context = currentClients === undefined ? fixture.context : {
    ...fixture.context,
    device: {
      ...fixture.context.device,
      domain: {
        ...fixture.context.device.domain,
        clients: wrapClients(currentClients, watchIntervals, watchers),
      },
    },
  };

  setReplies = (replies) => fixture.interfaces.setReplies(replies);

  const target = document.createElement('div');

  document.body.append(target);

  if (options.storedSettings !== undefined) {
    await fixture.context.storage.instance.set('line-settings', JSON.stringify(options.storedSettings));
  }

  const app: ReturnType<typeof mount> | undefined = options.useInstance === true
    ? undefined
    : mount(PortsWidget, {target, props: {context}});
  const instance: PluginInstance | undefined = options.useInstance === true
    ? createInstance(target, context)
    : undefined;

  await flush();

  return {
    app,
    batches,
    clients: currentClients,
    close: async (): Promise<void> => {
      if (instance !== undefined) {
        await instance.unmount();
      } else if (app !== undefined) {
        await unmount(app);
      }

      fixture.unmount();
      target.remove();
    },
    fixture,
    i18n,
    /** Makes the changes made to `state.show` and `state.sc` the device's current replies. */
    publish,
    state,
    target,
    get activeWatchers(): number {
      return watchers.count;
    },
    watchIntervals,
  };
}

it('defaults to four grid rows', () => {
  expect(manifest.size).toEqual({w: 4, h: 4, minW: 3, minH: 2});
});

afterEach(() => {
  document.body.innerHTML = '';
});

it('draws the ports in their physical rows and order', async () => {
  const switchports = inventory({
    layout: [['0'], ['1', '2', '3', '4']],
    list: (switchportsFixture as unknown as Switchports).list.slice(0, 5),
  });
  const harness = await createHarness({switchports});

  try {
    expect(
      [...harness.target.querySelectorAll<HTMLElement>('[data-row]')].map((row) =>
        [...row.querySelectorAll<HTMLElement>('[data-port-id]')].map((item) => item.dataset.portId)
      ),
    )
      .toEqual([
        ['WAN'],
        ['LAN1', 'LAN2', 'LAN3', 'LAN4'],
      ]);
    expect(harness.target.querySelector('.label')).toBeNull();
  } finally {
    await harness.close();
  }
});

it('keeps a DSL port visible and idle when firmware has no DSL component', async () => {
  const harness = await createHarness({
    switchports: kn2410DslInventory(),
    components: [],
  });

  try {
    harness.fixture.tick();
    harness.target.querySelector('[data-port-id="DSL"] .port-trigger')?.focus();
    await flush();

    const dslQueries = harness.batches.flat().filter((query) => query.data?.name === 'Dsl0');

    expect(dslQueries).toEqual([]);

    const trigger = harness.target.querySelector<HTMLElement>('[data-port-id="DSL"] .port-trigger');
    const icon = harness.target.querySelector<HTMLElement>('[data-port-id="DSL"] mndw-switchport');
    const rename = harness.target.querySelector<HTMLButtonElement>('[data-port-id="DSL"] .description');

    expect(trigger?.getAttribute('title')).toBe('Firmware has no DSL component');
    expect(trigger?.getAttribute('aria-label')).toContain('Firmware has no DSL component');
    expect(harness.target.querySelector('[data-port-id="DSL"]')?.classList.contains('unavailable')).toBe(true);
    expect(icon?.hasAttribute('disabled')).toBe(true);
    expect(rename?.disabled).toBe(true);
    expect(harness.target.querySelector('[role="status"].stale')).toBeNull();
    expect(harness.watchIntervals).toEqual([]);

    harness.i18n.setLocale('ru', ruMessages);
    await flush();

    expect(trigger?.getAttribute('title')).toBe('В прошивке нет компонента DSL');
    expect(trigger?.getAttribute('aria-label')).toContain('В прошивке нет компонента DSL');
  } finally {
    await harness.close();
  }
});

it('reads only counters for the DSL port when firmware has the DSL component', async () => {
  const switchports = kn2410DslInventory();
  const state = defaultState(switchports);

  // No DSL device sample exists; the entry holds the fields the entity reads.
  state.show.Dsl0 = {id: 'Dsl0', type: 'Dsl', link: 'up', opmode: 'VDSL2'};

  const harness = await createHarness({
    switchports,
    components: ['dsl'],
    state,
  });

  try {
    const dslQueries = harness.batches.flat().filter((query) => query.data?.name === 'Dsl0');
    const trigger = harness.target.querySelector<HTMLElement>('[data-port-id="DSL"] .port-trigger');
    const icon = harness.target.querySelector<HTMLElement>('[data-port-id="DSL"] mndw-switchport');

    expect(dslQueries.map((query) => query.path)).toEqual(['show.interface.stat']);
    expect(trigger?.classList.contains('up')).toBe(true);
    expect(trigger?.hasAttribute('title')).toBe(false);
    expect(icon?.hasAttribute('disabled')).toBe(false);
  } finally {
    await harness.close();
  }
});

it.each([
  ['ADSL', {link: 'up', opmode: 'ADSL2+'}, ['', 'ADSL']],
  ['VDSL', {link: 'up', opmode: 'VDSL2'}, ['', 'VDSL']],
  ['no technology without a link', {link: 'down', opmode: 'VDSL2'}, ['—', '—']],
])('shows %s in place of the DSL speed and duplex', async (_name, show, [speed, duplex]) => {
  const switchports = kn2410DslInventory();
  const state = defaultState(switchports);

  state.show.Dsl0 = {id: 'Dsl0', type: 'Dsl', ...show};

  const harness = await createHarness({
    switchports,
    components: ['dsl'],
    state,
    storedSettings: {rows: ['speed', 'duplex']},
  });

  try {
    expect(harness.target.querySelector('[data-port-id="DSL"] .speed')?.textContent?.trim()).toBe(speed);
    expect(harness.target.querySelector('[data-port-id="DSL"] .duplex')?.textContent?.trim()).toBe(duplex);
  } finally {
    await harness.close();
  }
});

it('shows down, slow and full-speed links in the view and the accessible name', async () => {
  const harness = await createHarness();
  const trigger = (id: string): HTMLElement => {
    const element = harness.target.querySelector<HTMLElement>(`[data-port-id="${id}"]`);

    if (element === null) {
      throw new Error(`port ${id} not rendered`);
    }

    return element;
  };

  try {
    const down = trigger('LAN1').querySelector<HTMLElement>('.port-trigger');

    expect(down?.getAttribute('aria-label')).toBe('Port 1, LAN: link down');
    expect(down?.classList.contains('down')).toBe(true);

    const downSpeed = harness.target.querySelector<HTMLElement>('[data-port-id="LAN1"] .speed');
    const downDuplex = harness.target.querySelector<HTMLElement>('[data-port-id="LAN1"] .duplex');

    expect(downSpeed?.textContent?.trim()).toBe('—');
    expect(downDuplex?.textContent?.trim()).toBe('—');
    expect(downSpeed?.querySelector('[aria-hidden="true"]')?.textContent).toBe('—');
    expect(portColumnSource).toMatch(/\.missing-value\s*\{[^}]*color:\s*var\(--mndw-text-muted\)/su);

    const slow = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] .port-trigger');

    expect(slow?.getAttribute('aria-label')).toBe(
      'Port 4, LAN: link up, 100 Mb/s full duplex, slower than the 1 Gb/s maximum',
    );
    expect(harness.target.querySelector('[data-port-id="LAN4"] .speed')?.textContent).toContain('100 M');
    expect(harness.target.querySelector('[data-port-id="LAN4"] .speed')?.classList.contains('warning')).toBe(true);
    expect(harness.target.querySelector('[data-port-id="LAN4"] .speed mndw-icon')).not.toBeNull();

    const full = harness.target.querySelector<HTMLElement>('[data-port-id="WAN"] .port-trigger');

    expect(full?.getAttribute('aria-label')).toBe('Port 0, WAN: link up, 1 Gb/s full duplex');
    expect(harness.target.querySelector('[data-port-id="WAN"] .speed')?.textContent).toContain('1.0 G');
    expect(harness.target.querySelector('[data-port-id="WAN"] .speed mndw-icon')).toBeNull();
  } finally {
    await harness.close();
  }
});

it('shows a dash when an up link has unknown speed or duplex', async () => {
  const state = defaultState(inventory());

  patchShow(state, 'GigabitEthernet0/1', {link: 'up', duplex: 'full'});
  patchShow(state, 'GigabitEthernet0/2', {link: 'up', speed: '1000'});

  const harness = await createHarness({
    state,
    storedSettings: {rows: ['speed', 'duplex']},
  });

  try {
    const missingSpeed = harness.target.querySelector<HTMLElement>('[data-port-id="LAN2"]');
    const missingDuplex = harness.target.querySelector<HTMLElement>('[data-port-id="LAN3"]');

    expect(missingSpeed?.querySelector('.speed')?.textContent?.trim()).toBe('—');
    expect(missingSpeed?.querySelector('.duplex')?.textContent?.trim()).toBe('FDX');
    expect(missingDuplex?.querySelector('.speed')?.textContent).toContain('1.0 G');
    expect(missingDuplex?.querySelector('.duplex')?.textContent?.trim()).toBe('—');
    expect(missingSpeed?.querySelector('.speed [aria-hidden="true"]')?.textContent).toBe('—');
    expect(missingDuplex?.querySelector('.duplex [aria-hidden="true"]')?.textContent).toBe('—');
  } finally {
    await harness.close();
  }
});

it('maps the router link and switchport metadata onto mndw-switchport', async () => {
  const harness = await createHarness();

  patchShow(harness.state, 'GigabitEthernet0/3', {sfp: {transceiver: 'external', combo: true}});
  harness.publish();
  await flush();

  try {
    const switchport = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] mndw-switchport');

    expect(switchport?.getAttribute('type')).toBe('ethernet');
    expect(switchport?.getAttribute('color')).toBe('gray');
    expect(switchport?.getAttribute('label')).toBe('4');
    expect(switchport?.hasAttribute('reversed')).toBe(true);
    expect(switchport?.getAttribute('active')).toBe('sfp');
    expect(switchport?.hasAttribute('link')).toBe(true);
    expect(harness.target.querySelector('[data-port-id="WAN"] mndw-switchport')?.getAttribute('port-role')).toBe(
      'inet',
    );
    expect(switchport?.getAttribute('port-role')).toBe('');
  } finally {
    await harness.close();
  }
});

it('opens the linked port tooltip with statistics, description, and active devices', async () => {
  const state = defaultState(inventory());

  setDescription(state, 'GigabitEthernet0/3', 'Office uplink');

  const clients = [
    makeClient({name: 'Work laptop', displayName: 'Work laptop'}),
    makeClient({
      mac: '02:00:00:00:00:02',
      name: null,
      hostname: 'Mesh client',
      displayName: 'Mesh client',
      link: {kind: 'wired', node: {kind: 'controller'}, port: '4', speed: 1000},
    }),
    makeClient({
      mac: '02:00:00:00:00:03',
      name: 'Offline client',
      displayName: 'Offline client',
      online: false,
      link: {kind: 'unknown', node: null},
    }),
  ];
  const harness = await createHarness({state, clients: {snapshot: clientsSnapshot(clients)}});

  try {
    const port = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"]');
    const trigger = port?.querySelector<HTMLElement>('.port-trigger');

    trigger?.focus();
    await flush();

    const tooltip = port?.querySelector<HTMLElement>('.tooltip');

    expect(port?.querySelector('.description-text')?.textContent).toBe('Office uplink');
    expect(tooltip?.textContent).toContain('RX 1.8 GB');
    expect(tooltip?.textContent).toContain('TX 988 MB');
    expect(tooltip?.textContent).toContain('Office uplink');
    expect(tooltip?.textContent).toContain('Work laptop');
    expect(tooltip?.textContent).toContain('Mesh client');
    expect(tooltip?.textContent).not.toContain('Offline client');
    expect(tooltip?.textContent).toContain('Link changed 29 minutes ago');
    expect(tooltip?.textContent).toContain('Maximum 1 Gb/s');
    expect(portColumnSource).toMatch(
      /\.tooltip\s*\{[^}]*padding:\s*var\(--mndw-space-1\)\s+var\(--mndw-space-2\)[^}]*font:\s*var\(--mndw-type-caption\)/su,
    );
    expect(portColumnSource).toMatch(/\.tooltip\s*\{[^}]*max-width:\s*min\(18rem,/su);
    expect(portColumnSource).toMatch(/\.tooltip\s*\{[^}]*overflow-wrap:\s*anywhere/su);
    expect(portColumnSource).toMatch(
      /\.tooltip-name,\s*\.tooltip-heading\s*\{[^}]*font-weight:\s*var\(--mndw-weight-semibold\)/su,
    );
    expect(portColumnSource).toMatch(/\.tooltip-heading\s*\{[^}]*margin-top:\s*var\(--mndw-space-2\)/su);

    const descriptionRow = port?.querySelector('.description');

    expect(descriptionRow).not.toBeNull();

    if (tooltip !== null && tooltip !== undefined && descriptionRow !== null) {
      expect(tooltip.compareDocumentPosition(descriptionRow)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    }
  } finally {
    await harness.close();
  }
});

it('shows editable descriptions with intrinsic default columns', async () => {
  const harness = await createHarness();

  try {
    const description = harness.target.querySelector<HTMLButtonElement>(
      '[data-port-id="LAN4"] .description',
    );

    expect(description).not.toBeNull();

    if (description === null) {
      return;
    }

    expect(description.title).toBe('Rename port 4');
    expect(description.getAttribute('aria-label')).toBe('Rename port 4: unnamed');
    expect(description.hasAttribute('aria-describedby')).toBe(false);
    expect(description.querySelector('.description-placeholder')?.textContent).toBe('Name');
    expect(portColumnSource).toMatch(
      /:global\(:where\(\.rows-scroll:hover \.description, \.rows-scroll:has\(\.description:focus\) \.description\)\)/u,
    );
    expect(portColumnSource).toMatch(
      /outline:\s*1px dashed var\(--mndw-border\)[^}]*border-radius:\s*var\(--mndw-radius-sm\)/su,
    );
    expect(portColumnSource).toMatch(
      /\.description:hover\s*,\s*\.description:focus\s*\{[^}]*background:\s*var\(--mndw-control-hover\)[^}]*outline:\s*1px solid var\(--mndw-accent\)/su,
    );
    expect(portColumnSource).toMatch(
      /\.description:focus-visible\s*\{[^}]*outline:\s*var\(--mndw-focus-w\) solid var\(--mndw-focus-ring\)/su,
    );
    expect(portColumnSource).toMatch(
      /\.description-placeholder\s*\{[^}]*position:\s*absolute[^}]*top:\s*50%[^}]*left:\s*50%[^}]*right:\s*auto[^}]*color:\s*var\(--mndw-text-muted\)[^}]*visibility:\s*hidden[^}]*transform:\s*translate\(-50%,\s*-50%\)/su,
    );
    expect(harness.target.querySelector('.port-grid')?.getAttribute('style')).not.toMatch(/width/u);
    expect(portsWidgetSource).toMatch(
      /\.port-grid\s*\{[^}]*grid-template-columns:\s*repeat\(var\(--columns\),\s*1fr\)[^}]*gap:\s*var\(--mndw-space-3\)[^}]*width:\s*max-content/su,
    );
    expect(portsWidgetSource).not.toMatch(/\.port-grid\s*\{[^}]*min-width:\s*100%/su);
    expect(portColumnSource).toMatch(/\.port-column\s*\{[^}]*padding:\s*2px/su);
    expect(portColumnSource).not.toMatch(/\.port-column\s*\{[^}]*min-width:/su);
    expect(portColumnSource).toMatch(
      /\.description:hover \.description-placeholder,\s*\.description:focus \.description-placeholder\s*\{[^}]*visibility:\s*visible/su,
    );
    expect(portColumnSource).toMatch(
      /@media\s*\(hover:\s*none\)[^{]*\{[\s\S]*?\.description\s*\{[^}]*outline:[^}]*dashed/su,
    );
    expect(portColumnSource).toMatch(
      /@media\s*\(hover:\s*none\)[^{]*\{[\s\S]*?\.description mndw-icon\s*\{[^}]*opacity:\s*1/su,
    );

    harness.i18n.setLocale('ru', ruMessages);
    await flush();

    expect(description.title).toBe('Переименовать порт 4');
    expect(description.querySelector('.description-placeholder')?.textContent).toBe('Имя');
  } finally {
    await harness.close();
  }
});

it('wraps and clamps long descriptions without changing equal column sizing', async () => {
  const state = defaultState(inventory());
  const longName = '11111231312 Living room media server';

  setDescription(state, 'GigabitEthernet0/3', longName);

  const harness = await createHarness({state, storedSettings: {rows: ['description']}});

  try {
    const port = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"]');
    const description = port?.querySelector<HTMLButtonElement>('.description');

    expect(description?.querySelector('.description-text')?.textContent).toBe(longName);
    expect(description?.title).toBe(`${longName} — Rename port 4`);
    expect(portColumnSource).toMatch(
      /\.description\s*\{[^}]*contain:\s*inline-size/su,
    );
    expect(portColumnSource).toMatch(
      /\.description-text\s*\{[^}]*width:\s*100%[^}]*overflow:\s*hidden[^}]*overflow-wrap:\s*anywhere[^}]*display:\s*-webkit-box[^}]*-webkit-line-clamp:\s*2[^}]*-webkit-box-orient:\s*vertical/su,
    );
    expect(portsWidgetSource).toMatch(
      /\.port-grid\s*\{[^}]*grid-template-columns:\s*repeat\(var\(--columns\),\s*1fr\)[^}]*gap:\s*var\(--mndw-space-3\)[^}]*width:\s*max-content/su,
    );
    expect(portsWidgetSource).not.toMatch(/\.port-grid\s*\{[^}]*min-width:\s*100%/su);
    expect(portColumnSource).toMatch(/\.port-column\s*\{[^}]*padding:\s*2px/su);
    expect(portColumnSource).not.toMatch(/\.port-column\s*\{[^}]*min-width:/su);
    expect(portsWidgetSource).toMatch(
      /\.physical-row\s*\{[^}]*display:\s*grid[^}]*grid-template-columns:\s*subgrid[^}]*grid-template-rows:\s*repeat\(var\(--cell-rows\),\s*auto\)/su,
    );
    expect(portColumnSource).toMatch(
      /\.port-column\s*\{[^}]*display:\s*grid[^}]*grid-template-rows:\s*subgrid/su,
    );

    port?.querySelector<HTMLElement>('.port-trigger')?.focus();
    await flush();

    expect(port?.querySelector('.tooltip')?.textContent).toContain(longName);
  } finally {
    await harness.close();
  }
});

it('reserves two description lines for empty, short, and long names', async () => {
  const state = defaultState(inventory());
  const longName = 'Living room media server';

  setDescription(state, 'GigabitEthernet0/3', 'Office');
  setDescription(state, 'GigabitEthernet0/2', longName);

  const harness = await createHarness({state, storedSettings: {rows: ['description']}});

  try {
    const empty = harness.target.querySelector<HTMLElement>('[data-port-id="LAN1"] .description');
    const short = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] .description');
    const long = harness.target.querySelector<HTMLElement>('[data-port-id="LAN3"] .description');

    expect(empty?.querySelector('.description-placeholder')?.textContent).toBe('Name');
    expect(short?.querySelector('.description-text')?.textContent).toBe('Office');
    expect(long?.querySelector('.description-text')?.textContent).toBe(longName);
    expect(portColumnSource).toMatch(
      /\.cell\s*\{[^}]*align-items:\s*center[^}]*font:\s*var\(--mndw-type-caption\)/su,
    );
    expect(portColumnSource).toMatch(
      /\.description\s*\{[^}]*height:\s*calc\(2 \* var\(--mndw-type-caption-line-height\) \+ 4px\)/su,
    );
    expect(portColumnSource).toMatch(
      /\.description-text\s*\{[^}]*-webkit-line-clamp:\s*2/su,
    );
  } finally {
    await harness.close();
  }
});

it('puts the settings button in the tile header and none in the body', async () => {
  const harness = await createHarness();

  try {
    expect(harness.fixture.tile.actions).toMatchObject([
      {id: 'settings', icon: 'settings', label: 'Port display settings'},
    ]);
    expect(harness.target.querySelector('[aria-label="Port display settings"], .widget-header, .settings-button'))
      .toBeNull();
  } finally {
    await harness.close();
  }
});

it('draws the shared bar on the rows, stretched to the tile edge, and on the tooltip', async () => {
  const harness = await createHarness();
  const stretch = String.raw`var\(--mndw-tile-inset, 0px\)`;
  const layer = (element: Element | null | undefined): HTMLElement | null | undefined =>
    element?.shadowRoot?.querySelector<HTMLElement>('.layer');

  try {
    const port = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"]');

    port?.querySelector<HTMLElement>('.port-trigger')?.focus();
    await flush();

    expect(layer(harness.target.querySelector('.rows-scroll'))?.hidden).toBe(false);
    expect(layer(port?.querySelector('.tooltip'))?.hidden).toBe(false);
    expect(port?.querySelector('.tooltip > .tooltip-content')?.textContent).toContain('RX 1.8 GB');
    expect(portsWidgetSource).toMatch(
      new RegExp(String.raw`\.rows-scroll\s*\{[^}]*margin-inline-end: calc\(-1 \* ${stretch}\);`, 'u'),
    );
    expect(portsWidgetSource).toMatch(
      new RegExp(String.raw`\.port-grid\s*\{[^}]*padding-inline-end: ${stretch};`, 'u'),
    );
    expect(portsWidgetSource).not.toMatch(/\.ports\s*\{[^}]*overflow/su);
    expect(portsWidgetSource).not.toMatch(/\.rows-scroll\s*\{[^}]*[^-]width:\s*100%/su);
    expect(portColumnSource).not.toMatch(/\.tooltip\s*\{[^}]*display:\s*flex/su);
  } finally {
    await harness.close();
  }
});

it('keeps shared row gaps and insets the pencil inside the description slot', async () => {
  const harness = await createHarness();

  try {
    const description = harness.target.querySelector<HTMLButtonElement>(
      '[data-port-id="LAN4"] .description',
    );
    const speed = harness.target.querySelector<HTMLElement>(
      '[data-port-id="LAN4"] .cell.speed',
    );

    expect(description).not.toBeNull();
    expect(speed).not.toBeNull();

    if (description === null || speed === null) {
      return;
    }

    expect(portColumnSource).toMatch(/\.cell\s*\{[^}]*width:\s*100%[^}]*justify-content:\s*center/su);
    expect(portColumnSource).toMatch(/\.description\s*\{[^}]*contain:\s*inline-size[^}]*text-align:\s*center/su);
    expect(portColumnSource).toMatch(
      /\.port-column\s*\{[^}]*grid-template-rows:\s*subgrid[^}]*row-gap:\s*var\(--mndw-space-1\)/su,
    );
    expect(portColumnSource).toMatch(
      /\.port-anchor\s*\{[^}]*margin-bottom:\s*var\(--mndw-space-1\)/su,
    );
    expect(portColumnSource).toMatch(/\.description\s*\{[^}]*box-sizing:\s*border-box[^}]*padding:\s*2px/su);
    expect(portColumnSource).not.toMatch(/\.description\s*\{[^}]*padding-inline/su);
    expect(portColumnSource).toMatch(
      /\.description mndw-icon\s*\{[^}]*position:\s*absolute[^}]*top:\s*3px[^}]*right:\s*3px[^}]*background:\s*var\(--mndw-control-hover\)/su,
    );
    expect(portColumnSource).toMatch(/\.value\s*\{[^}]*width:\s*100%/su);
    expect(description.querySelector('mndw-icon')).not.toBeNull();
    expect(speed.classList.contains('cell')).toBe(true);
  } finally {
    await harness.close();
  }
});

it('keeps equal column tracks when wide value rows are enabled', async () => {
  const state = defaultState(inventory());

  state.counters['GigabitEthernet0/3'] = {
    ...counterSnapshot(8380, 1_234_567_890_123, 987_654_321_098),
    rxerrors: '123456789',
    rxdropped: '987654321',
  };

  const harness = await createHarness({
    state,
    storedSettings: {
      rows: ['description', 'rx-total', 'tx-total', 'rx-errors', 'rx-dropped'],
    },
  });

  try {
    const grid = harness.target.querySelector<HTMLElement>('.port-grid');
    const port = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"]');

    expect(grid?.getAttribute('style')).toContain('--columns:');
    expect(grid?.getAttribute('style')).not.toMatch(/width|column-width/u);
    expect(port?.querySelector('.rx-total')?.textContent?.trim()).toContain('RX');
    expect(port?.querySelector('.rx-errors')?.textContent).toContain('123456789');
    expect(port?.querySelector('.rx-dropped')?.textContent).toContain('987654321');
    expect(portsWidgetSource).toMatch(
      /\.port-grid\s*\{[^}]*grid-template-columns:\s*repeat\(var\(--columns\),\s*1fr\)[^}]*gap:\s*var\(--mndw-space-3\)[^}]*width:\s*max-content/su,
    );
    expect(portsWidgetSource).not.toMatch(/\.port-grid\s*\{[^}]*min-width:\s*100%/su);
    expect(portsWidgetSource).not.toMatch(/grid-template-columns:\s*repeat\(var\(--columns\),\s*max-content\)/u);
  } finally {
    await harness.close();
  }
});

it('positions port tooltips below, flips above, and clamps horizontally', () => {
  const anchor = {top: 100, right: 150, bottom: 130, left: 100, width: 50, height: 30};
  const tooltip = {width: 80, height: 40};

  expect(computeTooltipCoords(anchor, tooltip, 'bottom', {width: 400, height: 300})).toEqual({
    top: 138,
    left: 85,
    placement: 'bottom',
  });
  expect(computeTooltipCoords(
    {top: 340, right: 150, bottom: 370, left: 100, width: 50, height: 30},
    tooltip,
    'bottom',
    {width: 400, height: 400},
  )).toEqual({top: 292, left: 85, placement: 'top'});
  expect(computeTooltipCoords(
    {top: 100, right: 30, bottom: 130, left: 0, width: 30, height: 30},
    tooltip,
    'bottom',
    {width: 120, height: 300},
  )).toEqual({top: 138, left: 8, placement: 'bottom'});
});

it('positions the fixed port tooltip on row scroll and window resize', async () => {
  const harness = await createHarness();

  try {
    const trigger = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] .port-trigger');

    if (trigger === null) {
      throw new Error('LAN4 port trigger not rendered');
    }

    const icon = trigger.querySelector<HTMLElement>('mndw-switchport');

    if (icon === null) {
      throw new Error('LAN4 switchport icon not rendered');
    }

    let anchor = {top: 100, right: 74, bottom: 154, left: 20, width: 54, height: 54};

    Object.defineProperty(
      icon,
      'getBoundingClientRect',
      {
        value: () => anchor as DOMRect,
      },
    );

    trigger?.focus();
    await flush();

    const tooltip = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] .tooltip');

    expect(tooltip).not.toBeNull();

    if (tooltip === null) {
      return;
    }

    Object.defineProperty(
      tooltip,
      'getBoundingClientRect',
      {
        value: () => ({width: 100, height: 40}) as DOMRect,
      },
    );
    harness.target.querySelector('.rows-scroll')?.dispatchEvent(new Event('scroll'));
    expect(tooltip.style.left).toBe('8px');
    expect(tooltip.style.top).toBe('162px');

    anchor = {top: 200, right: 254, bottom: 254, left: 200, width: 54, height: 54};

    window.dispatchEvent(new Event('resize'));
    expect(tooltip.style.left).toBe('177px');
    expect(tooltip.style.top).toBe('262px');
    expect(portColumnSource).toMatch(/\.tooltip\s*\{[^}]*position:\s*fixed/su);
  } finally {
    await harness.close();
  }
});

it('does not list a client cabled to an extender under the controller port', async () => {
  const clients = [
    makeClient({
      mac: '02:00:00:00:00:11',
      name: 'Extender laptop',
      displayName: 'Extender laptop',
      link: {kind: 'wired', node: {kind: 'extender', cid: 'extender-1'}, port: '0', speed: 100},
    }),
    makeClient({
      mac: '02:00:00:00:00:12',
      name: 'Controller desktop',
      displayName: 'Controller desktop',
      link: {kind: 'wired', node: {kind: 'controller'}, port: '0', speed: 1000},
    }),
  ];
  const harness = await createHarness({clients: {snapshot: clientsSnapshot(clients)}});

  try {
    const wan = harness.target.querySelector<HTMLElement>('[data-port-id="WAN"]');

    wan?.querySelector<HTMLElement>('.port-trigger')?.focus();
    await flush();

    const tooltip = wan?.querySelector('.tooltip')?.textContent ?? '';

    expect(tooltip).toContain('Controller desktop');
    expect(tooltip).not.toContain('Extender laptop');
  } finally {
    await harness.close();
  }
});

it('lists an extender cabled to a controller port', async () => {
  const extenders = [
    makeClient({
      mac: '02:00:00:00:00:21',
      name: 'Hall',
      displayName: 'Hall',
      link: {kind: 'wired', node: {kind: 'controller'}, port: '4', speed: 1000},
    }),
  ];
  const harness = await createHarness({clients: {snapshot: clientsSnapshot([], extenders)}});

  try {
    const lan4 = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"]');

    lan4?.querySelector<HTMLElement>('.port-trigger')?.focus();
    await flush();

    expect(lan4?.querySelector('.tooltip')?.textContent).toContain('Hall');
  } finally {
    await harness.close();
  }
});

it('shows wired device display names in snapshot order', async () => {
  const clients = [
    makeClient({displayName: 'Work laptop', name: 'Work laptop'}),
    makeClient({
      mac: '02:00:00:00:00:02',
      name: 'Phone',
      displayName: 'Phone',
      link: {kind: 'wifi', node: {kind: 'controller'}, accessPoint: 'WifiMaster0/AccessPoint0', band: '2.4', mlo: false,
        rssi: -50, txRate: 100, spatialStreams: 2},
    }),
    makeClient({mac: '02:00:00:00:00:03', displayName: 'work-laptop', name: null, hostname: 'work-laptop'}),
    makeClient({mac: '02:00:00:00:00:04', displayName: 'aa:bb:cc:dd:ee:ff', name: null, hostname: null}),
  ];
  const harness = await createHarness({clients: {snapshot: clientsSnapshot(clients)}});

  try {
    const lan4 = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"]');

    lan4?.querySelector<HTMLElement>('.port-trigger')?.focus();
    await flush();

    const text = lan4?.querySelector('.tooltip')?.textContent ?? '';

    expect(text.match(/Work laptop|work-laptop|aa:bb:cc:dd:ee:ff/g)).toEqual([
      'Work laptop',
      'work-laptop',
      'aa:bb:cc:dd:ee:ff',
    ]);
    expect(text).not.toContain('Phone');
  } finally {
    await harness.close();
  }
});

it('watches clients at 5 s only while a tooltip is open and closes the watch on a port change', async () => {
  const harness = await createHarness();

  try {
    expect(harness.watchIntervals).toEqual([]);
    expect(harness.activeWatchers).toBe(0);

    const wanTrigger = harness.target.querySelector<HTMLElement>('[data-port-id="WAN"] .port-trigger');
    const lan4Trigger = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] .port-trigger');

    wanTrigger?.focus();
    await flush();

    expect(harness.watchIntervals).toEqual([5000]);
    expect(harness.activeWatchers).toBe(1);

    lan4Trigger?.dispatchEvent(new Event('pointerenter', {bubbles: true}));
    await flush();

    expect(harness.watchIntervals).toEqual([5000, 5000]);
    expect(harness.activeWatchers).toBe(1);
    expect(harness.target.querySelector('[data-port-id="WAN"] .tooltip')).toBeNull();
    expect(harness.target.querySelector('[data-port-id="LAN4"] .tooltip')).not.toBeNull();

    wanTrigger?.blur();
    await flush();

    expect(harness.activeWatchers).toBe(1);

    lan4Trigger?.dispatchEvent(new Event('pointerleave', {bubbles: true}));
    await flush();

    expect(harness.activeWatchers).toBe(0);
    expect(harness.target.querySelector('.tooltip')).toBeNull();
  } finally {
    await harness.close();
  }
});

it('closes the tooltip and the watch when the link goes down', async () => {
  const state = defaultState(inventory());
  const harness = await createHarness({state});

  try {
    const lan4 = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"]');

    lan4?.querySelector<HTMLElement>('.port-trigger')?.focus();
    await flush();

    expect(harness.activeWatchers).toBe(1);
    expect(lan4?.querySelector('.tooltip')).not.toBeNull();

    patchShow(state, 'GigabitEthernet0/3', {link: 'down'});
    harness.publish();
    await flush();

    expect(harness.target.querySelector('[data-port-id="LAN4"] .tooltip')).toBeNull();
    expect(harness.activeWatchers).toBe(0);
  } finally {
    await harness.close();
  }
});

it('lists two devices with the same name on one port', async () => {
  const clients = [
    makeClient({mac: '02:00:00:00:00:31', displayName: 'ESP', name: 'ESP'}),
    makeClient({mac: '02:00:00:00:00:32', displayName: 'ESP', name: 'ESP'}),
  ];
  const harness = await createHarness({clients: {snapshot: clientsSnapshot(clients)}});

  try {
    const lan4 = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"]');

    lan4?.querySelector<HTMLElement>('.port-trigger')?.focus();
    await flush();

    const text = lan4?.querySelector('.tooltip')?.textContent ?? '';

    expect(text.match(/ESP/g)).toHaveLength(2);
  } finally {
    await harness.close();
  }
});

it('stops watching clients when the card unmounts', async () => {
  const harness = await createHarness();
  let closed = false;

  try {
    harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] .port-trigger')?.focus();
    await flush();
    expect(harness.activeWatchers).toBe(1);

    await harness.close();

    closed = true;

    expect(harness.activeWatchers).toBe(0);
  } finally {
    if (!closed) {
      await harness.close();
    }
  }
});

it('keeps the tooltip working and shows no new text when the first read fails', async () => {
  const harness = await createHarness({clients: {}});

  try {
    const lan4 = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"]');

    lan4?.querySelector<HTMLElement>('.port-trigger')?.focus();
    await flush();

    const text = (): string => lan4?.querySelector('.tooltip')?.textContent ?? '';

    expect(text()).not.toContain('Connected devices');

    harness.clients?.setState({error: new ClientsReadError('NO_ANSWER', 'device offline')});
    await flush();

    expect(text()).toContain('RX 1.8 GB');
    expect(text()).not.toContain('Connected devices');
    expect(text()).not.toContain('device offline');

    harness.clients?.setSnapshot(clientsSnapshot([
      makeClient({name: 'Work laptop', displayName: 'Work laptop'}),
    ]));
    await flush();

    expect(text()).toContain('Work laptop');
  } finally {
    await harness.close();
  }
});

it('keeps the last device names when a later read fails and clears them when the session ends', async () => {
  const harness = await createHarness({
    clients: {
      snapshot: clientsSnapshot([makeClient({name: 'Work laptop', displayName: 'Work laptop'})]),
    },
  });

  try {
    const lan4 = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"]');

    lan4?.querySelector<HTMLElement>('.port-trigger')?.focus();
    await flush();

    const text = (): string => lan4?.querySelector('.tooltip')?.textContent ?? '';
    const before = text();

    expect(before).toContain('Work laptop');

    harness.clients?.setState({error: new ClientsReadError('NO_ANSWER', 'device offline')});
    await flush();

    expect(text()).toBe(before);
    expect(text()).toContain('Work laptop');

    harness.clients?.setSnapshot(null);
    await flush();

    expect(text()).not.toContain('Work laptop');
    expect(text()).toContain('RX 1.8 GB');
    expect(text()).not.toContain('device offline');
  } finally {
    await harness.close();
  }
});

it('keeps the card working when the clients service is missing', async () => {
  const state = defaultState(inventory());

  setDescription(state, 'GigabitEthernet0/3', 'Office uplink');

  const harness = await createHarness({state, clients: false});

  try {
    expect(harness.target.querySelectorAll('[data-port-id]')).toHaveLength(6);
    expect(harness.target.querySelector('[data-port-id="LAN4"] .speed')?.textContent).toContain('100 M');

    const trigger = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] .port-trigger');

    trigger?.focus();
    await flush();

    const text = harness.target.querySelector('[data-port-id="LAN4"] .tooltip')?.textContent ?? '';

    expect(text).toContain('Office uplink');
    expect(text).toContain('RX 1.8 GB');
    expect(text).not.toContain('Connected devices');
    expect(harness.watchIntervals).toEqual([]);
    expect(harness.activeWatchers).toBe(0);

    harness.fixture.tick();
    await flush();

    expect(harness.target.querySelector('[data-port-id="LAN4"] .speed')?.textContent).toContain('100 M');
    expect(harness.target.querySelector('[role="status"].stale')).toBeNull();
  } finally {
    await harness.close();
  }
});

it('does not open a tooltip or clients watch for a down port', async () => {
  const harness = await createHarness();

  try {
    const trigger = harness.target.querySelector<HTMLElement>('[data-port-id="LAN1"] .port-trigger');

    trigger?.focus();
    await flush();

    expect(harness.target.querySelector('[data-port-id="LAN1"] .tooltip')).toBeNull();
    expect(harness.watchIntervals).toEqual([]);
    expect(harness.activeWatchers).toBe(0);
  } finally {
    await harness.close();
  }
});

function openRename(harness: Awaited<ReturnType<typeof createHarness>>, layerIndex: number) {
  harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] .description')?.click();

  const layer = harness.fixture.overlay.layers[layerIndex];

  if (layer === undefined) {
    throw new Error('rename modal not rendered');
  }

  return {
    layer,
    type(value: string): void {
      const input = layer.contentElement.querySelector<HTMLElement & {value: string}>('mndw-input');

      if (input === null) {
        throw new Error('rename modal not rendered');
      }

      input.value = value;

      input.dispatchEvent(new Event('input', {bubbles: true}));
    },
    press(button: 'save' | 'clear' | 'cancel'): void {
      layer.contentElement.querySelector<HTMLElement>(`mndw-button.${button}`)?.click();
    },
  };
}

const WRITE_LAN4 = (description: unknown): RciQuery => ({
  path: 'interface',
  data: {description, name: 'GigabitEthernet0/3'},
  extractData: false,
});

it('saves and clears a port name through the shared interface write only after Save', async () => {
  const harness = await createHarness();
  const description = (): string | null | undefined =>
    harness.target.querySelector('[data-port-id="LAN4"] .description-text')?.textContent;

  try {
    const first = openRename(harness, 0);

    first.type('  Office uplink  ');
    first.press('save');
    await flush();

    expect(harness.fixture.interfaces.applyCalls).toEqual([[WRITE_LAN4('Office uplink')]]);
    expect(harness.batches.flat().some((query) => query.path === 'system.configuration.save')).toBe(false);
    expect(description()).toBe('Office uplink');
    expect(first.layer.state).toBe('closed');
    expect(harness.fixture.toastCalls).toMatchObject([{type: 'success', message: 'Port name saved'}]);

    const clear = openRename(harness, 1);

    clear.press('clear');
    await flush();

    expect(harness.fixture.interfaces.applyCalls).toHaveLength(1);

    clear.press('save');
    await flush();

    expect(harness.fixture.interfaces.applyCalls.at(-1)).toEqual([WRITE_LAN4({no: true})]);
    expect(description()).toBe('');
    expect(clear.layer.state).toBe('closed');

    const cancel = openRename(harness, 2);

    cancel.type('Do not save');
    cancel.press('cancel');
    await flush();

    expect(harness.fixture.interfaces.applyCalls).toHaveLength(2);
    expect(cancel.layer.state).toBe('closed');
  } finally {
    await harness.close();
  }
});

it('closes the rename modal without a write or a toast when the name is unchanged', async () => {
  const state = defaultState(inventory());

  setDescription(state, 'GigabitEthernet0/3', 'Office uplink');

  const harness = await createHarness({state});

  try {
    const rename = openRename(harness, 0);

    rename.type('Office uplink');
    rename.press('save');
    await flush();

    expect(harness.fixture.interfaces.applyCalls).toEqual([]);
    expect(harness.fixture.toastCalls).toEqual([]);
    expect(rename.layer.state).toBe('closed');
  } finally {
    await harness.close();
  }
});

it('keeps validation and write errors inside the rename modal', async () => {
  let failure = new Error('not set');
  const harness = await createHarness({
    apply: () => Promise.reject(failure),
  });

  try {
    const rename = openRename(harness, 0);
    const alert = (): string | null | undefined =>
      rename.layer.contentElement.querySelector('[role="alert"]')?.textContent;

    rename.type('x'.repeat(65));
    rename.press('save');
    await flush();

    expect(alert()).toContain('64 characters or fewer');
    expect(harness.fixture.interfaces.applyCalls).toEqual([]);

    failure = new InterfaceWriteError(
      [{query: WRITE_LAN4('Office uplink'), errors: {interface: {code: 'x', message: 'Description too long'}}}],
      null,
    );

    rename.type('Office uplink');
    rename.press('save');
    await flush();

    expect(alert()).toContain('Description too long');

    failure = new Error('rci unavailable');

    rename.press('save');
    await flush();

    expect(alert()).toContain('Could not save the port name.');
    expect(rename.layer.isOpen).toBe(true);
    expect(harness.fixture.toastCalls).toEqual([]);
  } finally {
    await harness.close();
  }
});

it('treats a write that was not read back as saved and reads again without writing again', async () => {
  const harness = await createHarness({
    apply: (_queries, publish) =>
      Promise.resolve({kind: 'written-not-reread', replies: publish(), error: new Error('read')}),
  });

  try {
    const refreshes = harness.fixture.interfaces.refreshCalls.length;
    const rename = openRename(harness, 0);

    rename.type('Office uplink');
    rename.press('save');
    await flush();

    expect(rename.layer.state).toBe('closed');
    expect(harness.fixture.toastCalls).toMatchObject([{type: 'success', message: 'Port name saved'}]);
    expect(harness.fixture.interfaces.applyCalls).toHaveLength(1);
    expect(harness.fixture.interfaces.refreshCalls).toHaveLength(refreshes + 1);
  } finally {
    await harness.close();
  }
});

it('moves, removes, and adds ordered settings rows and persists each change', async () => {
  const harness = await createHarness();

  try {
    harness.fixture.tile.click('settings');

    const settingsLayer = harness.fixture.overlay.layers[0];

    if (settingsLayer === undefined) {
      throw new Error('settings modal not rendered');
    }

    expect(settingsLayer.options.title).toBe('Port display settings');

    const rowNames = (): string[] =>
      Array.from(settingsLayer.contentElement.querySelectorAll('.rows .row-name'))
        .map((row) => row.textContent?.trim() ?? '');

    expect(rowNames()).toEqual(['Description', 'Speed', 'Duplex']);

    const firstButton = settingsLayer.contentElement.querySelector<HTMLElement & {disabled: boolean}>(
      '.rows li:first-child mndw-button',
    );
    const lastButton = settingsLayer.contentElement.querySelector<HTMLElement & {disabled: boolean}>(
      '.rows li:last-child mndw-button:nth-of-type(2)',
    );

    expect(firstButton?.disabled).toBe(true);
    expect(lastButton?.disabled).toBe(true);

    settingsLayer.contentElement.querySelector('mndw-button[aria-label="Move Description down"]')?.click();
    await flush();
    expect(rowNames()).toEqual(['Speed', 'Description', 'Duplex']);
    settingsLayer.contentElement.querySelector('mndw-button[aria-label="Remove Duplex"]')?.click();
    await flush();
    expect(rowNames()).toEqual(['Speed', 'Description']);

    const settingsSelect = settingsLayer.contentElement.querySelector<HTMLElement & {value: string}>('mndw-select');

    if (settingsSelect === null) {
      throw new Error('settings select not rendered');
    }

    settingsSelect.value = 'rx-total';

    settingsSelect.dispatchEvent(new Event('change', {bubbles: true}));
    settingsLayer.contentElement.querySelector('mndw-button[variant="primary"]')?.click();
    await flush();
    expect(rowNames()).toEqual(['Speed', 'Description', 'Received total']);
    await flush();

    await expect(harness.fixture.context.storage.instance.get('line-settings')).resolves.toBe(
      JSON.stringify({rows: ['speed', 'description', 'rx-total']}),
    );
  } finally {
    await harness.close();
  }
});

it('falls back from legacy settings and restores valid ordered rows', async () => {
  const harness = await createHarness({
    storedSettings: {name: false, duplex: false, speed: false, traffic: 'none', errors: false},
  });

  try {
    const port = harness.target.querySelector('[data-port-id="LAN4"]');

    expect(port?.querySelector('.description')).not.toBeNull();
    expect(port?.querySelector('.duplex')).not.toBeNull();
    expect(port?.querySelector('.speed')).not.toBeNull();
    harness.fixture.tile.click('settings');
    expect(harness.fixture.overlay.layers[0]?.contentElement.querySelectorAll('.rows .row-name')).toHaveLength(3);
  } finally {
    await harness.close();
  }
});

it('hides the description rename row when descriptions are not configured', async () => {
  const harness = await createHarness({storedSettings: {rows: ['speed']}});

  try {
    expect(harness.target.querySelectorAll('.description')).toHaveLength(0);
  } finally {
    await harness.close();
  }
});

it('hides Add when eight valid rows are configured', async () => {
  const harness = await createHarness({
    storedSettings: {
      rows: ['description', 'speed', 'duplex', 'rx-total', 'tx-total', 'rx-rate', 'tx-rate', 'separator'],
    },
  });

  try {
    harness.fixture.tile.click('settings');

    expect(harness.fixture.overlay.layers[0]?.contentElement.querySelectorAll('.rows li')).toHaveLength(8);
    expect(harness.fixture.overlay.layers[0]?.contentElement.querySelector('mndw-select')).toBeNull();
  } finally {
    await harness.close();
  }
});

it('draws every configured row for every port and leaves zero errors empty', async () => {
  const harness = await createHarness({
    storedSettings: {
      rows: ['description', 'speed', 'rx-total', 'rx-errors', 'tx-errors', 'rx-dropped', 'tx-dropped', 'separator'],
    },
  });

  try {
    const portColumns = [...harness.target.querySelectorAll<HTMLElement>('[data-port-id]')];

    expect(portColumns).toHaveLength(6);
    expect(portColumns.every((port) => port.querySelectorAll('.cell').length === 8)).toBe(true);
    expect(harness.target.querySelector('[data-port-id="LAN1"] .speed')?.textContent?.trim()).toBe('—');
    expect(harness.target.querySelector('[data-port-id="LAN1"] .description-text')?.textContent).toBe('');
    expect(harness.target.querySelector('[data-port-id="LAN4"] .rx-total')?.textContent).toContain('RX 1.8 GB');
    expect(harness.target.querySelector('[data-port-id="LAN4"] .rx-errors')?.textContent?.trim()).toBe('');
    expect(harness.target.querySelector('[data-port-id="LAN4"] .tx-errors')?.textContent).toContain('TXErr 3');
    expect(harness.target.querySelector('[data-port-id="LAN4"] .rx-dropped')?.textContent).toContain('RXDrop 1');
    expect(harness.target.querySelector('[data-port-id="LAN4"] .tx-dropped')?.textContent?.trim()).toBe('');
    expect(harness.target.querySelector('[data-port-id="LAN1"] .rx-errors')?.textContent?.trim()).toBe('');
  } finally {
    await harness.close();
  }
});

it('shows dashes for unavailable counters but keeps down-port totals', async () => {
  const state = defaultState(inventory());

  delete state.counters['GigabitEthernet0/2'];
  state.counters['GigabitEthernet0/1'] = {txbytes: '250000'};

  const harness = await createHarness({
    state,
    storedSettings: {rows: ['rx-total', 'tx-total', 'rx-rate', 'tx-rate', 'separator']},
  });

  try {
    const downPort = harness.target.querySelector<HTMLElement>('[data-port-id="LAN1"]');
    const missingCounters = harness.target.querySelector<HTMLElement>('[data-port-id="LAN3"]');
    const partialCounters = harness.target.querySelector<HTMLElement>('[data-port-id="LAN2"]');

    expect(downPort?.querySelector('.rx-total')?.textContent).toContain('RX');
    expect(downPort?.querySelector('.tx-total')?.textContent).toContain('TX');
    expect(partialCounters?.querySelector('.rx-total')?.textContent?.trim()).toBe('—');
    expect(partialCounters?.querySelector('.tx-total')?.textContent).toContain('TX');

    for (const kind of ['rx-total', 'tx-total', 'rx-rate', 'tx-rate']) {
      const cell = missingCounters?.querySelector<HTMLElement>(`.${kind}`);

      expect(cell?.textContent?.trim()).toBe('—');
      expect(cell?.querySelector('[aria-hidden="true"]')?.textContent).toBe('—');
    }

    expect(missingCounters?.querySelector('.separator')?.textContent?.trim()).toBe('');
    expect(missingCounters?.querySelector('.separator')?.getAttribute('aria-hidden')).toBe('true');
  } finally {
    await harness.close();
  }
});

it('shows receive and send rates in their configured rows after the next poll', async () => {
  const harness = await createHarness({storedSettings: {rows: ['rx-rate', 'tx-rate']}});

  try {
    harness.state.counters['GigabitEthernet0/3'] = counterSnapshot(8397.675819, 1_844_689_407, 987_659_321);

    harness.fixture.tick();
    await flush();

    expect(harness.target.querySelector('[data-port-id="LAN4"] .rx-rate')?.textContent).toContain('RX 12 kb/s');
    expect(harness.target.querySelector('[data-port-id="LAN4"] .tx-rate')?.textContent).toContain('TX 4 kb/s');
  } finally {
    await harness.close();
  }
});

it('moves the focus between ports with the arrow keys', async () => {
  const switchports = inventory({
    layout: [['0'], ['1', '2', '3', '4']],
    list: (switchportsFixture as unknown as Switchports).list.slice(0, 5),
  });
  const harness = await createHarness({switchports});
  const trigger = (id: string): HTMLElement => {
    const element = harness.target.querySelector<HTMLElement>(`[data-port-id="${id}"] .port-trigger`);

    if (element === null) {
      throw new Error(`port ${id} not rendered`);
    }

    return element;
  };

  try {
    const triggers = [...harness.target.querySelectorAll<HTMLElement>('.port-trigger')];

    expect(triggers.filter((element) => element.tabIndex === 0)).toHaveLength(1);

    trigger('WAN').focus();
    trigger('WAN').dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown', bubbles: true}));
    expect(document.activeElement).toBe(trigger('LAN1'));

    const scrollIntoView = vi.fn();

    Object.defineProperty(trigger('LAN2'), 'scrollIntoView', {value: scrollIntoView});
    trigger('LAN1').dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowRight', bubbles: true}));
    expect(document.activeElement).toBe(trigger('LAN2'));
    expect(scrollIntoView).toHaveBeenCalledWith({block: 'nearest', inline: 'nearest'});

    trigger('LAN2').dispatchEvent(new KeyboardEvent('keydown', {key: 'End', bubbles: true}));
    expect(document.activeElement).toBe(trigger('LAN4'));
    trigger('LAN4').dispatchEvent(new KeyboardEvent('keydown', {key: 'Home', bubbles: true}));
    expect(document.activeElement).toBe(trigger('WAN'));
    expect(harness.target.querySelector('.rows-scroll')?.getAttribute('class')).toContain('rows-scroll');
    expect(portsWidgetSource).toMatch(/\.rows-scroll\s*\{[^}]*overflow:\s*auto/su);
  } finally {
    await harness.close();
  }
});

it('provides one roving description stop and opens rename from that row', async () => {
  const state = defaultState(inventory());

  setDescription(state, 'GigabitEthernet0/3', 'Office uplink');

  const harness = await createHarness({state});

  try {
    const buttons = [...harness.target.querySelectorAll<HTMLButtonElement>('.description')];
    const lan4 = harness.target.querySelector<HTMLButtonElement>('[data-port-id="LAN4"] .description');

    expect(buttons.filter((button) => button.tabIndex === 0)).toHaveLength(1);
    expect(lan4?.getAttribute('aria-label')).toBe('Rename port 4: Office uplink');
    expect(harness.target.querySelector('[data-port-id="LAN1"] .description-text')?.textContent).toBe('');
    expect(harness.target.querySelector('[data-port-id="LAN1"] .description mndw-icon')?.getAttribute('name'))
      .toBe('pencil');

    lan4?.focus();
    lan4?.dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowLeft', bubbles: true}));
    expect(document.activeElement).toBe(harness.target.querySelector('[data-port-id="LAN3"] .description'));
    (document.activeElement as HTMLButtonElement).dispatchEvent(
      new KeyboardEvent('keydown', {key: 'End', bubbles: true}),
    );
    expect(document.activeElement).toBe(harness.target.querySelector('[data-port-id="LAN5"] .description'));
    (document.activeElement as HTMLButtonElement).click();
    expect(harness.fixture.overlay.layers[0]?.options.title).toBe('Rename port 5');
  } finally {
    await harness.close();
  }
});

it('keeps the last data and marks it stale after a failed poll', async () => {
  const harness = await createHarness();
  const button = (): Element | null => harness.target.querySelector('[data-port-id="LAN4"]');

  try {
    const label = button()?.getAttribute('aria-label');

    harness.state.fail = true;

    harness.fixture.tick();
    await flush();

    expect(harness.target.textContent).toContain('Showing the last known state; the update failed');
    expect(button()?.getAttribute('aria-label')).toBe(label);
    expect(button()?.querySelector('.speed')?.textContent).toContain('100 M');

    harness.state.fail = false;

    harness.fixture.tick();
    await flush();

    expect(harness.target.textContent).not.toContain('Showing the last known state; the update failed');
  } finally {
    await harness.close();
  }
});

function linkClasses(harness: Awaited<ReturnType<typeof createHarness>>, portId: string): string[] {
  const trigger = harness.target.querySelector(`[data-port-id="${portId}"] .port-trigger`);

  return ['up', 'down'].filter((name) => trigger?.classList.contains(name));
}

it('shows the link of every port on a device in extender mode', async () => {
  const switchports = inventory({
    layout: [['0', '1', '2', '3']],
    list: (switchportsFixture as unknown as Switchports).list.slice(0, 4),
  });
  const state: RciState = {
    ...defaultState(switchports),
    show: structuredClone(extenderFixture.show) as Record<string, RciReply>,
    sc: structuredClone(extenderFixture.sc) as Record<string, RciReply>,
    ipoe: structuredClone(extenderFixture.ipoe) as Record<string, RciReply>,
    mode: 'extender',
  };
  const harness = await createHarness({switchports, state});

  try {
    expect(['WAN', 'LAN1', 'LAN2', 'LAN3'].map((id) => linkClasses(harness, id))).toEqual([
      ['down'],
      ['down'],
      ['up'],
      ['down'],
    ]);
    expect(harness.target.querySelector('[role="status"].stale')).toBeNull();
  } finally {
    await harness.close();
  }
});

it('keeps the link of a port when its WAN role cannot be read', async () => {
  const state = defaultState(inventory());

  // An IPoE item without `iptv-port` and `voip-port`: the role check of a port reads them.
  state.ipoe = {GigabitEthernet1: {'inet-port': '0'}};

  const harness = await createHarness({state});

  try {
    expect(linkClasses(harness, 'LAN4')).toEqual(['up']);
    expect(linkClasses(harness, 'LAN1')).toEqual(['down']);
  } finally {
    await harness.close();
  }
});

it('keeps the stale line after a poll when the interface collection cannot be built', async () => {
  const harness = await createHarness();

  try {
    expect(harness.target.querySelector('[role="status"].stale')).toBeNull();

    // A reply set without its `show` part: building the collection throws.
    harness.fixture.interfaces.setReplies(
      createTestInterfaceReplies({show: undefined as never, sc: {}}),
    );
    await flush();

    expect(harness.target.textContent).toContain('Showing the last known state; the update failed');

    // A good poll must not clear it: the stream of collections is over.
    harness.fixture.tick();
    await flush();

    expect(harness.target.textContent).toContain('Showing the last known state; the update failed');
  } finally {
    await harness.close();
  }
});

it('shows the stale line when the first interface collection cannot be built', async () => {
  const state = defaultState(inventory());

  state.show = undefined as never;

  const harness = await createHarness({state});

  try {
    harness.fixture.tick();
    await flush();

    expect(harness.target.textContent).toContain('Showing the last known state; the update failed');
  } finally {
    await harness.close();
  }
});

it('shows the empty message without polling when the router has no port inventory', async () => {
  const harness = await createHarness({switchports: inventory({list: [], layout: []})});

  try {
    expect(harness.target.textContent).toContain('Port layout is not available for this router');
    expect(harness.target.querySelectorAll('[data-port-id]')).toHaveLength(0);
    expect(harness.batches).toHaveLength(0);
    expect(harness.fixture.interfaces.refreshCalls).toEqual([]);
    expect(harness.fixture.tile.actions).toEqual([]);
  } finally {
    await harness.close();
  }
});

it('omits tooltip totals and stat queries without port statistics', async () => {
  const harness = await createHarness({switchports: inventory({hasPortStats: false})});

  try {
    harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] .port-trigger')?.focus();
    await flush();

    const text = harness.target.querySelector('.tooltip')?.textContent ?? '';

    expect(text).toContain('Link changed');
    expect(text).toContain('29 minutes ago');
    expect(text).not.toContain('RX ');
    expect(harness.batches.some((batch) => batch.some((query) => query.path === 'show.interface.stat'))).toBe(false);
  } finally {
    await harness.close();
  }
});

it('reads counters once per tick and capabilities once, without a device query in the poll', async () => {
  const harness = await createHarness();

  try {
    expect(harness.batches).toHaveLength(2);
    expect(harness.batches[0].every((query) => query.path === 'show.interface.ethernet.capabilities')).toBe(true);
    expect(harness.batches[0]).toHaveLength(6);
    expect(harness.batches[1].every((query) => query.path === 'show.interface.stat')).toBe(true);
    expect(harness.batches[1]).toHaveLength(6);

    harness.fixture.tick();
    await flush();

    expect(harness.batches).toHaveLength(3);
    expect(harness.batches[2].every((query) => query.path === 'show.interface.stat')).toBe(true);

    const trigger = harness.target.querySelector<HTMLElement>('[data-port-id="LAN4"] .port-trigger');

    trigger?.focus();
    await flush();
    expect(harness.batches).toHaveLength(3);
    expect(harness.watchIntervals).toEqual([5000]);

    harness.fixture.tick();
    await flush();
    expect(harness.batches).toHaveLength(4);
    expect(harness.batches[3]).toHaveLength(6);
    expect(harness.batches[3].every((query) => query.path === 'show.interface.stat')).toBe(true);

    trigger?.blur();
    await flush();
    harness.fixture.tick();
    await flush();
    expect(harness.batches).toHaveLength(5);
    expect(harness.batches[4]).toHaveLength(6);
    expect(harness.activeWatchers).toBe(0);
  } finally {
    await harness.close();
  }
});

it('refreshes the shared interface read on every tick with a maximum age under the poll period', async () => {
  const harness = await createHarness();

  try {
    harness.fixture.tick();
    await flush();

    expect(harness.fixture.interfaces.refreshCalls).toEqual([
      {maxAgeMs: 4000, signal: expect.any(AbortSignal)},
      {maxAgeMs: 4000, signal: expect.any(AbortSignal)},
    ]);
    expect(harness.batches.flat().some((query) => ['show.interface', 'show.rc.interface'].includes(query.path)))
      .toBe(false);
  } finally {
    await harness.close();
  }
});

it('updates the host widget title for the active locale', async () => {
  const harness = await createHarness({useInstance: true});

  try {
    expect(harness.fixture.tileTitles.at(-1)).toBe('Ports');

    harness.i18n.setLocale('ru', ruMessages);
    await flush();

    expect(harness.fixture.tileTitles.at(-1)).toBe('Порты');
    expect(harness.target.querySelector('[data-ports-widget]')?.getAttribute('aria-label')).toBe('Порты');
  } finally {
    await harness.close();
  }
});
