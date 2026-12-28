import {EnvironmentInjector, createEnvironmentInjector} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {ClientsReadError, type ClientsSnapshot, MwsReadError} from '@mndw/sdk';
import {createTestPluginContext} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {clientHosts} from '../api/client-hosts';
import {MwsApiService} from '../api/mws-api.service';
import {
  connectionFixtureClientsSnapshot,
  fixtureClientsSnapshot,
  fixtureMwsSnapshot,
  recordingClients,
  recordingMws,
} from '../test-support/mws-data-test-support';
import {DEVICE_CLIENTS, DEVICE_MWS} from '../tokens';
import {
  MWS_WIDGET_CONTROLLER_NAME,
  MWS_WIDGET_POLL_INTERVAL_MS,
  MwsSummaryWidgetService,
} from './mws-summary-widget.service';

interface TestCard {
  readonly service: MwsSummaryWidgetService;
  readonly api: {readonly showDeviceList: ReturnType<typeof vi.fn>};
  readonly watch: ReturnType<typeof vi.fn>;
  readonly activeWatches: () => number;
  readonly mwsWatch: ReturnType<typeof vi.fn>;
  readonly activeMwsWatches: () => number;
  readonly clients: ReturnType<typeof createTestPluginContext>['clients'];
  readonly mws: ReturnType<typeof createTestPluginContext>['mws'];
  unmount(): void;
}

function setup(
  options: {
    snapshot?: ClientsSnapshot;
    includeMws?: boolean;
    mwsSnapshot?: ReturnType<typeof fixtureMwsSnapshot> | null;
    support?: {kind: 'not-controller'; reason: 'no-mws-component' | 'not-router-mode'};
  } = {},
): TestCard {
  const fixture = createTestPluginContext({
    device: {
      domain: {
        clients: options.snapshot === undefined ? {} : {snapshot: options.snapshot},
        ...(options.includeMws === false
          ? {}
          : {
            mws: {snapshot: options.mwsSnapshot === undefined ? fixtureMwsSnapshot() : options.mwsSnapshot,
              support: options.support},
          }),
      },
    },
  });
  const clients = fixture.clients;

  if (clients === undefined) {
    throw new Error('expected the test clients fixture');
  }

  const recorded = recordingClients(clients.source);
  const mws = fixture.mws;
  const recordedMws = mws === undefined ? undefined : recordingMws(mws.source, mws);
  const api = {
    showDeviceList: vi.fn(() => clientHosts(recorded.source.snapshot)),
  };

  TestBed.configureTestingModule({
    providers: [
      MwsSummaryWidgetService,
      {provide: MwsApiService, useValue: api as unknown as MwsApiService},
      {provide: DEVICE_CLIENTS, useValue: recorded.source},
      {provide: DEVICE_MWS, useValue: recordedMws?.source},
    ],
  });

  return {
    service: TestBed.inject(MwsSummaryWidgetService),
    api,
    watch: recorded.watch,
    activeWatches: recorded.activeWatches,
    mwsWatch: recordedMws?.watch ?? vi.fn(),
    activeMwsWatches: recordedMws?.activeWatches ?? (() => 0),
    clients,
    mws,
    unmount: () => fixture.unmount(),
  };
}

describe('MwsSummaryWidgetService', () => {
  let card: TestCard | undefined;

  beforeEach(() => {
    TestBed.resetTestingModule();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    card?.unmount();

    card = undefined;
  });

  it('watches the shared MWS and clients services at the fifteen second pace', () => {
    card = setup({snapshot: fixtureClientsSnapshot()});

    card.service.start();
    expect(card.watch).toHaveBeenCalledWith({intervalMs: MWS_WIDGET_POLL_INTERVAL_MS});
    expect(card.mwsWatch).toHaveBeenCalledWith({intervalMs: MWS_WIDGET_POLL_INTERVAL_MS});
    expect(MWS_WIDGET_POLL_INTERVAL_MS).toBe(15_000);
    expect(card.service.state()).toMatchObject({kind: 'ready', summary: {clients: 1}});
  });

  it('follows shared MWS and client snapshots and errors', () => {
    card = setup();

    card.service.start();
    expect(card.service.state()).toEqual({kind: 'loading'});

    card.mws?.setState({support: {kind: 'controller'}});
    card.mws?.setSnapshot(fixtureMwsSnapshot());
    card.clients?.setSnapshot(fixtureClientsSnapshot());
    expect(card.service.state()).toMatchObject({kind: 'ready', summary: {clients: 1}});
    expect(card.api.showDeviceList).toHaveBeenCalled();

    card.clients?.setSnapshot(connectionFixtureClientsSnapshot());
    expect(card.service.state()).toMatchObject({kind: 'ready', summary: {clients: 7}});

    const error = new ClientsReadError('NO_ANSWER', 'The device did not answer.');

    card.clients?.setState({error});
    expect(card.service.state()).toEqual({kind: 'error'});

    card.clients?.setState({error: null});
    expect(card.service.state()).toMatchObject({kind: 'ready', summary: {clients: 7}});

    card.mws?.setState({error: new MwsReadError('NO_ANSWER', 'The member read failed.')});
    expect(card.service.state()).toEqual({kind: 'error'});

    card.mws?.setState({error: null});
    expect(card.service.state()).toMatchObject({kind: 'ready', summary: {clients: 7}});
  });

  it('shows empty for a non-controller without watching clients', () => {
    card = setup({support: {kind: 'not-controller', reason: 'no-mws-component'}});

    card.service.start();

    expect(card.service.state()).toEqual({kind: 'empty'});
    expect(card.mwsWatch).toHaveBeenCalledOnce();
    expect(card.watch).not.toHaveBeenCalled();
    expect(card.api.showDeviceList).not.toHaveBeenCalled();
  });

  it('watches clients before MWS support is known and drops them once the device is no controller', () => {
    card = setup({mwsSnapshot: null});

    card.service.start();
    expect(card.activeWatches()).toBe(1);

    card.mws?.setState({support: {kind: 'not-controller', reason: 'not-router-mode'}});
    expect(card.activeWatches()).toBe(0);
    expect(card.service.state()).toEqual({kind: 'empty'});

    card.mws?.setState({support: {kind: 'controller'}});
    expect(card.activeWatches()).toBe(1);
  });

  it('shows empty when the controller answers its member list with the unsupported error', () => {
    card = setup();

    card.service.start();
    card.mws?.setState({error: new MwsReadError('UNSUPPORTED', 'No member list.')});

    expect(card.service.state()).toEqual({kind: 'empty'});
  });

  it('shows error and makes no service reads when domain MWS service is missing', () => {
    card = setup({includeMws: false});

    card.service.start();

    expect(card.service.state()).toEqual({kind: 'error'});
    expect(card.mwsWatch).not.toHaveBeenCalled();
    expect(card.watch).not.toHaveBeenCalled();
  });

  it('stops watching clients when destroyed', () => {
    card = setup({snapshot: fixtureClientsSnapshot()});

    card.service.start();
    expect(card.activeWatches()).toBe(1);
    expect(card.activeMwsWatches()).toBe(1);

    TestBed.resetTestingModule();
    expect(card.activeWatches()).toBe(0);
    expect(card.activeMwsWatches()).toBe(0);
  });

  it('shares one MWS source between two cards and keeps it alive until both close', () => {
    const fixture = createTestPluginContext({
      device: {domain: {clients: {snapshot: fixtureClientsSnapshot()}, mws: {snapshot: fixtureMwsSnapshot()}}},
    });
    const clients = fixture.clients;
    const mws = fixture.mws;

    if (clients === undefined || mws === undefined) {
      throw new Error('expected shared MWS and clients fixtures');
    }

    const recordedClients = recordingClients(clients.source);
    const recordedMws = recordingMws(mws.source, mws);
    const api = {showDeviceList: vi.fn(() => clientHosts(recordedClients.source.snapshot))};
    const providers = [
      MwsSummaryWidgetService,
      {provide: MwsApiService, useValue: api as unknown as MwsApiService},
      {provide: DEVICE_CLIENTS, useValue: recordedClients.source},
      {provide: DEVICE_MWS, useValue: recordedMws.source},
      {provide: MWS_WIDGET_CONTROLLER_NAME, useValue: 'Router'},
    ];

    TestBed.configureTestingModule({});

    const parent = TestBed.inject(EnvironmentInjector);
    const first = createEnvironmentInjector(providers, parent);
    const second = createEnvironmentInjector(providers, parent);

    try {
      first.get(MwsSummaryWidgetService).start();
      second.get(MwsSummaryWidgetService).start();

      expect(recordedMws.activeWatches()).toBe(2);
      expect(recordedClients.activeWatches()).toBe(2);

      first.destroy();
      expect(recordedMws.activeWatches()).toBe(1);
      expect(recordedClients.activeWatches()).toBe(1);

      second.destroy();
      expect(recordedMws.activeWatches()).toBe(0);
      expect(recordedClients.activeWatches()).toBe(0);
    } finally {
      fixture.unmount();
    }
  });
});
