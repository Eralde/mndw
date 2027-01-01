import {TestBed} from '@angular/core/testing';
import {BackendBadGateway, ClientsReadError, MwsReadError} from '@mndw/sdk';
import {createTestPluginContext} from '@mndw/sdk/testing';
import {Subject, of, throwError} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {BridgeInterfaceRecord} from '../api/rci.types';
import {findNodeById} from '../domain/mws/map-builder';
import {
  clientsRecording,
  connectionFixtureClientsSnapshot,
  fakeBackend,
  fixtureClientsSnapshot,
  fixtureMwsSnapshot,
  goodApi,
  makeLiveService,
  makeLiveServiceWithBackend,
  mwsRecording,
  readyStatus,
  snapshotFromReply,
} from '../test-support/mws-data-test-support';
import {MWSD_STATUS_POLL_INTERVAL_MS, MWSD_STATUS_REQUEST_TIMEOUT_MS, POLL_INTERVAL_MS} from './mws-data.service';

const activeResponse = () => ({
  lastRefreshAt: new Date().toISOString(),
  persistentAvailable: true,
  persistentSessions: [{mac: '02:7d:4a:91:c3:21', live: true, telemetry: {sampledAt: new Date().toISOString()}}],
});

describe('MwsDataService', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refreshes map data every three seconds', async () => {
    const api = goodApi();
    const service = makeLiveService(api);
    const recorded = clientsRecording(service);
    const recordedMws = mwsRecording(service);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(POLL_INTERVAL_MS).toBe(3_000);
    expect(recorded.watch).toHaveBeenCalledWith({intervalMs: 3_000});
    expect(recordedMws.watch).toHaveBeenCalledWith({intervalMs: 3_000});
    expect(recorded.activeWatches()).toBe(1);
    expect(recordedMws.activeWatches()).toBe(1);
    expect(api.showBridge0).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(api.showBridge0).toHaveBeenCalledTimes(2);
  });

  it('reaches ready with the built forest after version + first poll succeed', async () => {
    const service = makeLiveService(goodApi());

    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.phase()).toBe('ready');
    expect(service.roots()).toHaveLength(1);
    expect(service.roots()[0].name).toBe('My Router');
    expect(service.pollError()).toBe(false);
    expect(service.lastUpdatedAt()).not.toBeNull();
  });

  it('starts in checking and marks absent backend unavailable without affecting topology', async () => {
    const service = makeLiveService(goodApi());

    expect(service.extraFeaturesAvailability()).toBe('checking');
    expect(service.extraFeaturesPresentation()).toBe('checking');

    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.phase()).toBe('ready');
    expect(service.extraFeaturesAvailability()).toBe('unavailable');
    expect(service.extraFeaturesPresentation()).toBe('unavailable');
    expect(service.roots().some((node) => node.mwsdStatus !== undefined)).toBe(false);
  });

  it('retries without starting duplicate mwsd polling loops', async () => {
    const fetch = vi.fn(() => Promise.resolve(activeResponse()));
    const service = makeLiveServiceWithBackend(goodApi(), fakeBackend(fetch));

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);

    service.retry();
    expect(service.extraFeaturesAvailability()).toBe('checking');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(MWSD_STATUS_POLL_INTERVAL_MS);

    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('keeps the last answer for one failed mwsd read and invalidates the projection at the second', async () => {
    const api = goodApi();
    const fetch = vi.fn()
      .mockResolvedValueOnce(activeResponse())
      .mockRejectedValueOnce(new BackendBadGateway('nodes'))
      .mockRejectedValueOnce(new BackendBadGateway('nodes'));
    const status = vi.fn().mockResolvedValue(readyStatus());
    const service = makeLiveServiceWithBackend(api, fakeBackend(fetch, status));

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.extraFeaturesAvailability()).toBe('active');
    expect(service.extraFeaturesPresentation()).toBe('active');

    // One failed read is no news: the last answer stays, as the header badge already waits for a second one.
    await vi.advanceTimersByTimeAsync(MWSD_STATUS_POLL_INTERVAL_MS);
    expect(service.extraFeaturesAvailability()).toBe('active');
    expect(service.extraFeaturesPresentation()).toBe('active');
    expect(service.phase()).toBe('ready');
    expect(service.pollError()).toBe(false);
    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.mwsdStatus?.state).not.toBe('unavailable');
    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.wifiPower).toBeDefined();

    // The second one in a row shows the state as it is: the projection is invalidated at once.
    await vi.advanceTimersByTimeAsync(MWSD_STATUS_POLL_INTERVAL_MS);
    expect(service.extraFeaturesAvailability()).toBe('limited');
    expect(service.extraFeaturesPresentation()).toBe('limited');
    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.mwsdStatus?.state).toBe('unavailable');
    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.wifiPower).toBeUndefined();
  });

  it('uses the refreshed typed controller description as the graph name', async () => {
    const api = goodApi();
    const service = makeLiveService(api);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.roots()[0].name).toBe('My Router');

    api.showControllerDescription.mockReturnValueOnce(of('Renamed Router'));
    service.refreshNow();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.roots()[0].name).toBe('Renamed Router');
  });

  it('stays in error and never polls when show.version fails; retry recovers', async () => {
    const api = goodApi();
    const fetch = vi.fn(() => Promise.resolve(activeResponse()));

    api.showVersion.mockReturnValueOnce(throwError(() => new Error('boom')));

    const service = makeLiveServiceWithBackend(api, fakeBackend(fetch));

    service.start();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(service.phase()).toBe('error');
    expect(mwsRecording(service).watch).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    service.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.phase()).toBe('ready');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('shows a full-page error when the first poll fails', async () => {
    const api = goodApi();

    api.showBridge0.mockReturnValueOnce(throwError(() => new Error('boom')));

    const service = makeLiveService(api);

    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.phase()).toBe('error');
  });

  it('keeps the last good map and raises pollError on a later poll failure, then clears it', async () => {
    const api = goodApi();
    const service = makeLiveService(api);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.phase()).toBe('ready');
    expect(service.pollError()).toBe(false);
    expect(service.roots()[0].name).toBe('My Router');

    api.showBridge0.mockReturnValueOnce(throwError(() => new Error('boom')));
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(service.phase()).toBe('ready');
    expect(service.pollError()).toBe(true);
    expect(service.roots()[0].name).toBe('My Router');
    expect(service.roots()[0].clients).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
    expect(service.phase()).toBe('ready');
    expect(service.pollError()).toBe(false);
    expect(service.roots()[0].name).toBe('My Router');
  });

  it('keeps the last good map and raises pollError on a later clients failure, then clears it', async () => {
    const fixture = createTestPluginContext({
      device: {domain: {clients: {snapshot: fixtureClientsSnapshot()}, mws: {snapshot: fixtureMwsSnapshot()}}},
    });
    const clients = fixture.clients;

    if (clients === undefined) {
      throw new Error('expected the test clients fixture');
    }

    const api = goodApi();
    const service = makeLiveService(api, fixture);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.phase()).toBe('ready');
    expect(service.pollError()).toBe(false);
    expect(service.roots()[0].clients).toHaveLength(1);

    clients.setState({error: new ClientsReadError('NO_ANSWER', 'boom')});
    expect(service.phase()).toBe('ready');
    expect(service.pollError()).toBe(true);
    expect(service.roots()[0].clients).toHaveLength(1);

    clients.setState({error: null});
    expect(service.pollError()).toBe(false);
  });

  it('applies client snapshots from clients.watch to the map', async () => {
    const fixture = createTestPluginContext({device: {domain: {clients: {}, mws: {snapshot: fixtureMwsSnapshot()}}}});
    const clients = fixture.clients;

    if (clients === undefined) {
      throw new Error('expected the test clients fixture');
    }

    const service = makeLiveService(goodApi(), fixture);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.phase()).toBe('loading');

    clients.setSnapshot(fixtureClientsSnapshot());
    expect(service.phase()).toBe('ready');
    expect(service.roots()[0].clients).toHaveLength(1);
    expect(service.roots()[0].clients[0].name).toBe('Client A');

    clients.setSnapshot(connectionFixtureClientsSnapshot());
    expect(service.roots()[0].clients).toHaveLength(7);
  });

  it('keeps the clients that are not online in a list of their own, out of the map and its numbers', async () => {
    const service = makeLiveService(goodApi());
    const emitted: string[] = [];

    // The window of an offline client reads the list when a map arrives, so the list must be there first.
    service.snapshots$.subscribe((roots) => {
      emitted.push(`${roots[0]?.clients.length}:${service.offlineClients().length}`);
    });
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.offlineClients().map((client) => client.name)).toEqual(['Former Client A']);
    expect(service.roots()[0].clients.map((client) => client.name)).toEqual(['Client A']);
    expect(emitted).toEqual(['1:1']);
  });

  it('keeps an extender dual-band across a poll that lists it without capabilities', async () => {
    const service = makeLiveService(goodApi());
    const mws = mwsRecording(service).test;
    const dualBand = (): boolean | undefined => findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.dualBand;

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(dualBand()).toBe(true);

    const snapshot = fixtureMwsSnapshot();

    mws?.setSnapshot({
      ...snapshot,
      extenders: snapshot.extenders.map((node) =>
        node.mac === '02:7d:4a:91:c3:21'
          ? {...node, capabilities: {}}
          : node
      ),
    });
    expect(dualBand()).toBe(true);
  });

  it('maps an empty member list to ready with a controller-only forest', async () => {
    const fixture = createTestPluginContext({
      device: {domain: {clients: {snapshot: fixtureClientsSnapshot()}, mws: {snapshot: snapshotFromReply([])}}},
    });
    const service = makeLiveService(goodApi(), fixture);

    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.phase()).toBe('ready');
    expect(service.roots()).toHaveLength(1);
    expect(service.lastUpdatedAt()).not.toBeNull();
  });

  it('maps a non-controller support result to the unsupported phase', async () => {
    const fixture = createTestPluginContext({device: {
      domain: {clients: {snapshot: fixtureClientsSnapshot()},
        mws: {support: {kind: 'not-controller', reason: 'no-mws-component'}}},
    }});
    const service = makeLiveService(goodApi(), fixture);

    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.phase()).toBe('unsupported');
    expect(service.extraFeaturesAvailability()).toBe('unavailable');
    expect(service.extraFeaturesPresentation()).toBe('unavailable');
  });

  it('shows an error when the domain MWS service is missing', async () => {
    const api = goodApi();
    const fixture = createTestPluginContext({
      device: {domain: {clients: {snapshot: fixtureClientsSnapshot()}}},
    });
    const service = makeLiveService(api, fixture);

    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.phase()).toBe('error');
    expect(api.showBridge0).not.toHaveBeenCalled();
  });

  it('waits while MWS support is unknown, then applies the first shared snapshot', async () => {
    const fixture = createTestPluginContext({
      device: {domain: {clients: {snapshot: fixtureClientsSnapshot()}, mws: {support: {kind: 'unknown'}}}},
    });
    const service = makeLiveService(goodApi(), fixture);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.phase()).toBe('loading');

    fixture.mws?.setState({support: {kind: 'controller'}});
    fixture.mws?.setSnapshot(fixtureMwsSnapshot());

    expect(service.phase()).toBe('ready');
  });

  it('keeps the built map when the shared state only says a read started or ended', async () => {
    const fixture = createTestPluginContext({
      device: {domain: {clients: {snapshot: fixtureClientsSnapshot()}, mws: {snapshot: fixtureMwsSnapshot()}}},
    });
    const service = makeLiveService(goodApi(), fixture);

    service.start();
    await vi.advanceTimersByTimeAsync(0);

    const roots = service.roots();

    fixture.mws?.setState({refreshing: true});
    fixture.mws?.setState({refreshing: false});
    expect(service.roots()).toBe(roots);

    fixture.mws?.setSnapshot(fixtureMwsSnapshot());
    expect(service.roots()).not.toBe(roots);
  });

  it('shows a full-page error when the first shared MWS read fails', async () => {
    const fixture = createTestPluginContext({
      device: {domain: {clients: {snapshot: fixtureClientsSnapshot()}, mws: {support: {kind: 'unknown'}}}},
    });
    const service = makeLiveService(goodApi(), fixture);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    fixture.mws?.setState({error: new MwsReadError('NO_ANSWER', 'member read failed')});

    expect(service.phase()).toBe('error');
    expect(service.pollError()).toBe(false);
  });

  it('keeps the last good map on a later shared MWS read failure, then clears it', async () => {
    const fixture = createTestPluginContext({
      device: {domain: {clients: {snapshot: fixtureClientsSnapshot()}, mws: {snapshot: fixtureMwsSnapshot()}}},
    });
    const service = makeLiveService(goodApi(), fixture);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.phase()).toBe('ready');

    fixture.mws?.setState({error: new MwsReadError('NO_ANSWER', 'member read failed')});
    expect(service.phase()).toBe('ready');
    expect(service.pollError()).toBe(true);
    expect(service.roots()).toHaveLength(1);

    fixture.mws?.setState({error: null});
    expect(service.pollError()).toBe(false);
  });

  it('treats non-controller as terminal until the service is remounted', async () => {
    const fetch = vi.fn(() => Promise.resolve(activeResponse()));
    const fixture = createTestPluginContext({device: {
      domain: {clients: {snapshot: fixtureClientsSnapshot()},
        mws: {support: {kind: 'not-controller', reason: 'no-mws-component'}}},
    }});
    const service = makeLiveServiceWithBackend(goodApi(), fakeBackend(fetch), fixture);
    const recordedMws = mwsRecording(service);

    service.start();
    await vi.advanceTimersByTimeAsync(0);

    const callsAfterUnsupported = recordedMws.watch.mock.calls.length;

    service.retry();
    service.start();
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(service.phase()).toBe('unsupported');
    expect(recordedMws.watch).toHaveBeenCalledTimes(callsAfterUnsupported);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('maps an UNSUPPORTED member read to the unsupported phase', async () => {
    const service = makeLiveService(goodApi());

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    mwsRecording(service).test?.setState({error: new MwsReadError('UNSUPPORTED', 'unsupported')});

    expect(service.phase()).toBe('unsupported');
    expect(service.extraFeaturesAvailability()).toBe('unavailable');
  });

  it('skips polls while hidden and refreshes immediately on becoming visible', async () => {
    const api = goodApi();
    const service = makeLiveService(api);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.showBridge0).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {configurable: true, value: true});
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS * 3);
    expect(api.showBridge0).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {configurable: true, value: false});
    document.dispatchEvent(new Event('visibilitychange'));
    expect(api.showBridge0).toHaveBeenCalledTimes(2);
  });

  it('emits each good forest on snapshots$', async () => {
    const service = makeLiveService(goodApi());
    const emissions: number[] = [];

    service.snapshots$.subscribe((roots) => emissions.push(roots.length));
    service.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);

    expect(emissions).toEqual([1, 1]);
  });

  it('refreshes immediately when polling is idle', async () => {
    const api = goodApi();
    const fixture = createTestPluginContext({
      device: {
        domain: {clients: {snapshot: fixtureClientsSnapshot()}, mws: {snapshot: fixtureMwsSnapshot()}},
      },
    });
    const service = makeLiveService(api, fixture);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.showBridge0).toHaveBeenCalledTimes(1);

    service.refreshNow();

    expect(api.showBridge0).toHaveBeenCalledTimes(2);
    expect(fixture.clients?.refreshCalls).toHaveLength(1);
    expect(fixture.mws?.refreshCalls).toHaveLength(1);
  });

  it('coalesces refresh requests that arrive during an active poll', async () => {
    const api = goodApi();
    const pendingBridge = new Subject<BridgeInterfaceRecord>();

    api.showBridge0.mockReturnValueOnce(pendingBridge);

    const service = makeLiveService(api);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.showBridge0).toHaveBeenCalledTimes(1);

    service.refreshNow();
    service.refreshNow();
    expect(api.showBridge0).toHaveBeenCalledTimes(1);

    pendingBridge.next({mac: '02:7d:4a:91:c3:10', address: '192.168.1.1', uptime: 3201, isOnline: true});
    pendingBridge.complete();
    await vi.advanceTimersByTimeAsync(0);

    expect(api.showBridge0).toHaveBeenCalledTimes(2);
  });

  it('does not queue a refresh before polling starts', async () => {
    const api = goodApi();
    const service = makeLiveService(api);

    service.refreshNow();
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(api.showBridge0).toHaveBeenCalledTimes(1);
  });

  it('recovers a hidden refresh on the next visibility event', async () => {
    const api = goodApi();
    const service = makeLiveService(api);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.showBridge0).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {configurable: true, value: true});
    service.refreshNow();
    expect(api.showBridge0).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', {configurable: true, value: false});
    document.dispatchEvent(new Event('visibilitychange'));

    expect(api.showBridge0).toHaveBeenCalledTimes(2);
  });

  it('cancels a pending follow-up when the service is destroyed', async () => {
    const api = goodApi();
    const pendingBridge = new Subject<BridgeInterfaceRecord>();

    api.showBridge0.mockReturnValueOnce(pendingBridge);

    const service = makeLiveService(api);
    const recorded = clientsRecording(service);
    const recordedMws = mwsRecording(service);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(recorded.activeWatches()).toBe(1);
    expect(recordedMws.activeWatches()).toBe(1);
    service.refreshNow();

    TestBed.resetTestingModule();
    expect(recorded.activeWatches()).toBe(0);
    expect(recordedMws.activeWatches()).toBe(0);
    pendingBridge.next({mac: '02:7d:4a:91:c3:10', address: '192.168.1.1', uptime: 3201, isOnline: true});
    pendingBridge.complete();
    await vi.advanceTimersByTimeAsync(0);

    expect(api.showBridge0).toHaveBeenCalledTimes(1);
  });

  it('polls mwsd independently and annotates a ready RCI map', async () => {
    const api = goodApi();
    const fetch = vi.fn(() =>
      Promise.resolve({
        lastRefreshAt: new Date().toISOString(),
        persistentAvailable: true,
        persistentSessions: [{mac: '02:7d:4a:91:c3:21', live: true, telemetry: {sampledAt: new Date().toISOString()}}],
      })
    );
    const status = vi.fn();
    const backend = fakeBackend(fetch, status);
    const service = makeLiveServiceWithBackend(api, backend);

    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.phase()).toBe('ready');
    expect(fetch).toHaveBeenCalledWith('nodes', expect.objectContaining({as: 'json', signal: expect.any(AbortSignal)}));
    expect(status).not.toHaveBeenCalled();
    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.mwsdStatus?.state).toBe('live');
  });

  it('keeps RCI ready when mwsd rejects and recovers on a later status tick', async () => {
    const api = goodApi();
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error('backend unavailable'))
      .mockResolvedValueOnce({
        lastRefreshAt: new Date().toISOString(),
        persistentAvailable: true,
        persistentSessions: [{mac: '02:7d:4a:91:c3:21', live: true, telemetry: {sampledAt: new Date().toISOString()}}],
      });
    const status = vi.fn().mockResolvedValue(readyStatus());
    const service = makeLiveServiceWithBackend(api, fakeBackend(fetch, status));

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.phase()).toBe('ready');
    expect(service.pollError()).toBe(false);

    await vi.advanceTimersByTimeAsync(MWSD_STATUS_POLL_INTERVAL_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(service.phase()).toBe('ready');
    expect(service.pollError()).toBe(false);
    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.mwsdStatus?.state).toBe('live');
  });

  it('times out an ignored-abort request without blocking later status polls', async () => {
    const api = goodApi();
    const pending = new Promise<unknown>(() => undefined);
    const fetch = vi.fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({
        lastRefreshAt: new Date().toISOString(),
        persistentAvailable: true,
        persistentSessions: [],
      });
    const status = vi.fn().mockResolvedValue(readyStatus());
    const service = makeLiveServiceWithBackend(api, fakeBackend(fetch, status));

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(MWSD_STATUS_REQUEST_TIMEOUT_MS);
    await vi.advanceTimersByTimeAsync(MWSD_STATUS_POLL_INTERVAL_MS);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(service.phase()).toBe('ready');
  });

  it('reapplies the last good mwsd status after an RCI refresh rebuilds the map', async () => {
    const api = goodApi();
    const backend = fakeBackend(vi.fn(() =>
      Promise.resolve({
        lastRefreshAt: new Date().toISOString(),
        persistentAvailable: true,
        persistentSessions: [{mac: '02:7d:4a:91:c3:21', live: true, telemetry: {sampledAt: new Date().toISOString()}}],
      })
    ));
    const service = makeLiveServiceWithBackend(api, backend);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.mwsdStatus?.state).toBe('live');

    service.refreshNow();
    await vi.advanceTimersByTimeAsync(0);

    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.mwsdStatus?.state).toBe('live');
  });

  it('merges credential-independent persistent session state and reapplies it after topology rebuild', async () => {
    const api = goodApi();
    const backend = fakeBackend(vi.fn(() =>
      Promise.resolve({
        lastRefreshAt: new Date().toISOString(),
        persistentAvailable: true,
        persistentSessions: [{mac: '02:7d:4a:91:c3:21', live: true}],
      })
    ));
    const service = makeLiveServiceWithBackend(api, backend);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.persistentSession).toBe(true);
    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.mwsdStatus?.state).toBe('starting');

    service.refreshNow();
    await vi.advanceTimersByTimeAsync(0);

    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.persistentSession).toBe(true);
  });

  it('prunes retained persistent sessions when a node leaves the topology', async () => {
    const api = goodApi();
    const backend = fakeBackend(vi.fn(() => Promise.resolve(activeResponse())));
    const service = makeLiveServiceWithBackend(api, backend);

    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.persistentSession).toBe(true);

    mwsRecording(service).test?.setSnapshot(snapshotFromReply([]));
    service.refreshNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.roots()[0]?.children).toHaveLength(0);

    service.refreshNow();
    await vi.advanceTimersByTimeAsync(0);

    expect(findNodeById(service.roots(), '02:7d:4a:91:c3:21')?.persistentSession).toBeUndefined();
  });
});
