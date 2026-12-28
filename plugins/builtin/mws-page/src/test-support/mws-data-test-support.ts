import {TestBed} from '@angular/core/testing';
import {DestroyRef} from '@angular/core';
import type {
  BackendClient,
  Client,
  ClientLink,
  ClientNode,
  ClientsSnapshot,
  DeviceInfo,
  MwsSnapshot,
  PluginClients,
  PluginMws,
} from '@mndw/sdk';
import {type TestMws, type TestPluginContext, createTestPluginContext} from '@mndw/sdk/testing';
import {defer, finalize, of} from 'rxjs';
import {onTestFinished, vi} from 'vitest';
import {parseMwsSnapshot} from '../../../../../frontend/host/src/services/domain/mws/mws-read';
import {clientHosts} from '../api/client-hosts';
import {mwsNodes} from '../api/mws-nodes';
import {MwsApiService} from '../api/mws-api.service';
import {normalizeBridge, normalizeVersion} from '../api/normalize';
import type {DeviceHostRecord} from '../api/rci.types';
import type {MwsNode} from '../domain/mws/mws.types';
import {loadFixture} from '../fixtures/load';
import {
  DEVICE_CLIENTS,
  DEVICE_INFO,
  DEVICE_MWS,
  MWSD_BACKEND,
  MWS_MOCK_OPTIONS,
  type MwsMockOptions,
  PLUGIN_TIMERS,
} from '../tokens';
import {MwsDataService} from '../services/mws-data.service';
import {MwsdStatusService} from '../services/mwsd-status.service';
import {MwsMockDataService} from '../services/mws-mock-data.service';
import {fakeBackend, readyStatus} from './fake-backend';

export {fakeBackend, readyStatus};

export interface FakeApi {
  readonly showVersion: ReturnType<typeof vi.fn>;
  readonly showDeviceList: ReturnType<typeof vi.fn>;
  readonly showBridge0: ReturnType<typeof vi.fn>;
  readonly showControllerDescription: ReturnType<typeof vi.fn>;
  readonly showControllerTelemetry: ReturnType<typeof vi.fn>;
}

export function memberReply(name: string): unknown {
  const raw = loadFixture<unknown>(name);

  if (name === 'show-mws-member-wireless.json') {
    return (raw as [{show: {mws: {member: unknown}}}])[0].show.mws.member;
  }

  if (name === 'show-mws-member-port-appearances.json') {
    return (raw as {member: unknown}).member;
  }

  return raw;
}

export function snapshotFromReply(reply: unknown): MwsSnapshot {
  return parseMwsSnapshot(reply, 0).snapshot;
}

export function fixtureMwsSnapshot(name = 'show-mws-member.json'): MwsSnapshot {
  return snapshotFromReply(memberReply(name));
}

export function fixtureMwsNodes(name = 'show-mws-member.json'): ReturnType<typeof mwsNodes> {
  return mwsNodes(fixtureMwsSnapshot(name));
}

export function mwsNodesFromReply(reply: unknown): ReturnType<typeof mwsNodes> {
  return mwsNodes(snapshotFromReply(reply));
}

export const HOST: DeviceInfo = {
  deviceName: 'My Router',
  vendor: 'Keenetic',
  manufacturer: 'Keenetic',
  model: 'Hopper',
  series: 'Hopper',
  region: 'WW',
  hwId: 'id',
  hwVersion: '1',
  firmwareVersion: '5.1.1',
  firmwareRelease: '5.1.1',
  features: [],
  components: [],
  switchports: {list: [], layout: [], hasPortStats: false},
  usb: {ports: []},
  hasFeature: () => false,
  hasComponent: () => false,
};

const CONTROLLER_NODE: ClientNode = {kind: 'controller'};
const EXTENDER_CID = '1a2c4e6a-0000-4000-8000-0000000000a1';

function wired(node: ClientNode, port: string | null, speed: number | null): ClientLink {
  return {kind: 'wired', node, port, speed};
}

function wifi(
  node: ClientNode,
  accessPoint: string | null,
  band: '2.4' | '5' | '6' | null = null,
  mlo = false,
): ClientLink {
  return {kind: 'wifi', node, accessPoint, band, mlo, rssi: null, txRate: null, spatialStreams: null};
}

function fixtureClient(mac: string, displayName: string, link: ClientLink, overrides: Partial<Client> = {}): Client {
  return {
    mac,
    macKind: 'global',
    name: displayName,
    hostname: null,
    displayName,
    registered: true,
    ipv4: null,
    ipv6: [],
    segment: null,
    online: true,
    link,
    uptime: null,
    firstSeen: null,
    lastSeen: null,
    traffic: null,
    lastLink: null,
    ...overrides,
  };
}

function snapshotOf(clients: readonly Client[]): ClientsSnapshot {
  return {clients, extenders: [], source: 'device-list', issues: [], memory: 'unavailable', readAt: 0};
}

export function fixtureClientsSnapshot(): ClientsSnapshot {
  return snapshotOf([
    fixtureClient('02:7d:4a:91:c3:43', 'Client A', wired(CONTROLLER_NODE, '2', 1000)),
    fixtureClient('02:7d:4a:91:c3:54', 'Former Client A', {kind: 'unknown', node: null}, {online: false}),
  ]);
}

export function fixtureHosts(): DeviceHostRecord[] {
  return clientHosts(fixtureClientsSnapshot());
}

export function connectionFixtureClientsSnapshot(): ClientsSnapshot {
  const extender: ClientNode = {kind: 'extender', cid: EXTENDER_CID};

  return snapshotOf([
    fixtureClient('02:7d:4a:91:d0:01', 'Desktop PC', wired(CONTROLLER_NODE, '2', 1000)),
    fixtureClient('02:7d:4a:91:d0:02', 'Hero 4G+', wired(extender, '0', 1000)),
    fixtureClient('02:7d:4a:91:d0:07', 'Work laptop', wired(extender, '0', 100)),
    fixtureClient('02:7d:4a:91:d0:03', 'Phone', wifi(CONTROLLER_NODE, 'WifiMaster0/AccessPoint0', '2.4')),
    fixtureClient('02:7d:4a:91:d0:04', 'Tablet', wifi(extender, 'WifiMaster1/AccessPoint0', '5')),
    fixtureClient('02:7d:4a:91:d0:05', 'Laptop', wifi(CONTROLLER_NODE, null, null, true)),
    fixtureClient('02:7d:4a:91:d0:06', 'Smart TV', {kind: 'unknown', node: CONTROLLER_NODE}),
  ]);
}

export function connectionFixtureHosts(): DeviceHostRecord[] {
  return clientHosts(connectionFixtureClientsSnapshot());
}

export function testHost(overrides: Partial<DeviceHostRecord> & {readonly mac: string}): DeviceHostRecord {
  return {
    mac: overrides.mac,
    name: overrides.mac,
    registered: false,
    ip: null,
    uptime: null,
    lastSeen: null,
    connection: 'unknown',
    port: null,
    speed: null,
    active: true,
    mwsCid: null,
    ...overrides,
  };
}

export interface RecordingClients {
  readonly source: PluginClients;
  readonly watch: ReturnType<typeof vi.fn>;
  readonly activeWatches: () => number;
}

export function recordingClients(source: PluginClients): RecordingClients {
  let active = 0;
  const watch = vi.fn((options?: {readonly intervalMs?: number}) =>
    defer(() => {
      active += 1;

      return source.watch(options).pipe(finalize(() => {
        active -= 1;
      }));
    })
  );
  const wrapped: PluginClients = {
    get snapshot(): ClientsSnapshot | null {
      return source.snapshot;
    },
    snapshot$: source.snapshot$,
    watch,
    refresh: (options) => source.refresh(options),
    wake: (mac, options) => source.wake(mac, options),
    settings: (mac, options) => source.settings(mac, options),
    validate: (mac, changes, settings) => source.validate(mac, changes, settings),
    apply: (mac, changes, options) => source.apply(mac, changes, options),
    save: (options) => source.save(options),
  };

  return {source: wrapped, watch, activeWatches: () => active};
}

export interface RecordingMws {
  readonly source: PluginMws;
  readonly test: TestMws | undefined;
  readonly watch: ReturnType<typeof vi.fn>;
  readonly activeWatches: () => number;
}

export function recordingMws(source: PluginMws, test?: TestMws): RecordingMws {
  let active = 0;
  const watch = vi.fn((options?: {readonly intervalMs?: number}) =>
    defer(() => {
      active += 1;

      return source.watch(options).pipe(finalize(() => {
        active -= 1;
      }));
    })
  );
  const wrapped: PluginMws = {
    get support(): PluginMws['support'] {
      return source.support;
    },
    get snapshot(): MwsSnapshot | null {
      return source.snapshot;
    },
    snapshot$: source.snapshot$,
    watch,
    refresh: (options) => source.refresh(options),
  };

  return {source: wrapped, test, watch, activeWatches: () => active};
}

const serviceRecordings = new WeakMap<MwsDataService, RecordingClients>();
const mwsServiceRecordings = new WeakMap<MwsDataService, RecordingMws>();

export function clientsRecording(service: MwsDataService): RecordingClients {
  const recorded = serviceRecordings.get(service);

  if (recorded === undefined) {
    throw new Error('expected a live service made by makeLiveService');
  }

  return recorded;
}

export function mwsRecording(service: MwsDataService): RecordingMws {
  const recorded = mwsServiceRecordings.get(service);

  if (recorded === undefined) {
    throw new Error('expected a live service made by makeLiveService');
  }

  return recorded;
}

export function goodApi(): FakeApi {
  return {
    showVersion: vi.fn(() => of(normalizeVersion(loadFixture('show-version.json')))),
    showDeviceList: vi.fn((): DeviceHostRecord[] => []),
    showBridge0: vi.fn(() => of(normalizeBridge(loadFixture('show-interface-bridge0.json')))),
    showControllerDescription: vi.fn(() => of(HOST.deviceName)),
    showControllerTelemetry: vi.fn(() => of(null)),
  };
}

export function makeLiveServiceWithBackend(
  api: FakeApi,
  backend: BackendClient | null,
  fixture?: TestPluginContext,
): MwsDataService {
  const activeFixture = fixture ?? createTestPluginContext({
    device: {domain: {clients: {snapshot: fixtureClientsSnapshot()}, mws: {snapshot: fixtureMwsSnapshot()}}},
  });
  const clientsSource = activeFixture.clients?.source;
  const mwsSource = activeFixture.mws?.source;
  const recorded = clientsSource === undefined ? undefined : recordingClients(clientsSource);
  const recordedMws = mwsSource === undefined ? undefined : recordingMws(mwsSource, activeFixture.mws);

  api.showDeviceList.mockImplementation(() => clientHosts(activeFixture.clients?.source.snapshot ?? null));

  TestBed.configureTestingModule({
    providers: [
      MwsDataService,
      MwsdStatusService,
      {provide: MwsApiService, useValue: api as unknown as MwsApiService},
      {provide: DEVICE_INFO, useValue: HOST},
      {provide: DEVICE_CLIENTS, useValue: recorded?.source ?? clientsSource},
      {provide: DEVICE_MWS, useValue: recordedMws?.source ?? mwsSource},
      {provide: MWSD_BACKEND, useValue: backend},
      {provide: PLUGIN_TIMERS, useValue: activeFixture.context.timers},
    ],
  });

  const service = TestBed.inject(MwsDataService);

  if (recorded !== undefined) {
    serviceRecordings.set(service, recorded);
  }

  if (recordedMws !== undefined) {
    mwsServiceRecordings.set(service, recordedMws);
  }

  // After the test, not with the injector: a test then sees whether the service itself let go of its watches.
  onTestFinished(() => activeFixture.unmount());

  return service;
}

export function makeLiveService(api: FakeApi, fixture?: TestPluginContext): MwsDataService {
  return makeLiveServiceWithBackend(api, null, fixture);
}

export function makeMockService(
  api: FakeApi,
  mockOptions: MwsMockOptions,
  backend: BackendClient | null = null,
): MwsMockDataService {
  const fixture = createTestPluginContext();

  TestBed.configureTestingModule({
    providers: [
      MwsMockDataService,
      MwsdStatusService,
      {provide: MwsApiService, useValue: api as unknown as MwsApiService},
      {provide: DEVICE_INFO, useValue: HOST},
      {provide: DEVICE_CLIENTS, useValue: fixture.clients?.source},
      {provide: DEVICE_MWS, useValue: fixture.mws?.source},
      {provide: MWSD_BACKEND, useValue: backend},
      {provide: MWS_MOCK_OPTIONS, useValue: mockOptions},
      {provide: PLUGIN_TIMERS, useValue: fixture.context.timers},
    ],
  });

  const service = TestBed.inject(MwsMockDataService);

  TestBed.inject(DestroyRef).onDestroy(() => fixture.unmount());

  return service;
}

export function countNodes(roots: MwsNode[]): number {
  return roots.reduce((count, node) => count + 1 + countNodes(node.children.map((link) => link.node)), 0);
}

export function countClients(roots: MwsNode[]): number {
  return roots.reduce(
    (count, node) => count + node.clients.length + countClients(node.children.map((link) => link.node)),
    0,
  );
}
