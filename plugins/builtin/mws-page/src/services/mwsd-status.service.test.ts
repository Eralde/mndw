import {TestBed} from '@angular/core/testing';
import {BackendBadGateway, type BackendClient, type BackendStatus} from '@mndw/sdk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MWSD_BACKEND} from '../tokens';
import {fakeBackend, readyStatus} from '../test-support/fake-backend';
import type {MwsNode} from '../domain/mws/mws.types';
import {
  EXTRA_FEATURES_STARTING_TIMEOUT_MS,
  MWSD_STATUS_POLL_INTERVAL_MS,
  MWSD_STATUS_REQUEST_TIMEOUT_MS,
  MwsdStatusService,
  extraFeaturesSettingsTarget,
} from './mwsd-status.service';

const EXTENDER_MAC = '02:7d:4a:91:c3:21';

function extender(): MwsNode {
  return {
    id: EXTENDER_MAC,
    cid: null,
    name: 'Extender',
    model: null,
    ip: null,
    mac: EXTENDER_MAC,
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients: [],
    dualBand: false,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
  };
}

const activeResponse = () => ({
  lastRefreshAt: new Date().toISOString(),
  persistentAvailable: true,
  persistentSessions: [{mac: '02:7d:4a:91:c3:21', live: true}],
});

function makeStatusService(backend: BackendClient | null): MwsdStatusService {
  TestBed.configureTestingModule({
    providers: [MwsdStatusService, {provide: MWSD_BACKEND, useValue: backend}],
  });

  return TestBed.inject(MwsdStatusService);
}

describe('MwsdStatusService', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    vi.useFakeTimers();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    vi.useRealTimers();
  });

  it('marks a missing backend unavailable without emitting poll outcomes', async () => {
    const service = makeStatusService(null);
    const outcome = vi.fn();

    service.resetForStart();
    service.projectionChanges$.subscribe(outcome);
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.extraFeaturesAvailability()).toBe('unavailable');
    expect(service.extraFeaturesPresentation()).toBe('unavailable');
    expect(service.extraFeaturesSetupReasons()).toEqual([]);
    expect(outcome).not.toHaveBeenCalled();
  });

  it('maps backend status and blocker reasons', async () => {
    const fetch = vi.fn().mockRejectedValue(new BackendBadGateway('nodes'));
    const status = vi.fn().mockResolvedValue({
      kind: 'service',
      state: 'blocked',
      retryAfterSeconds: null,
      blockers: [
        {
          capability: 'persistent-rci-session:write',
          reason: 'not-granted',
        },
        {
          capability: 'persistent-rci-session:write',
          reason: 'prerequisite-unavailable',
          prerequisite: 'controller-token',
        },
        {
          capability: 'persistent-rci-session:write',
          reason: 'future-reason',
          prerequisite: 'future-code',
        },
      ],
    } as BackendStatus);
    const service = makeStatusService(fakeBackend(fetch, status));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.extraFeaturesAvailability()).toBe('blocked');
    expect(service.extraFeaturesPresentation()).toBe('blocked');
    expect(service.extraFeaturesSetupReasons()).toEqual(['capability', 'controller-token', 'generic']);
  });

  it('maps a valid unavailable persistent snapshot to unavailable presentation', async () => {
    const response = {lastRefreshAt: null, persistentAvailable: false, persistentSessions: []};
    const service = makeStatusService(fakeBackend(vi.fn().mockResolvedValue(response)));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.extraFeaturesAvailability()).toBe('unavailable');
    expect(service.extraFeaturesPresentation()).toBe('unavailable');
  });

  it.each(
    [
      [{state: 'disabled'}, 'blocked', ['generic']],
      [{state: 'not-approved'}, 'blocked', ['generic']],
      [{state: 'maintenance', retryAfterSeconds: 2}, 'starting', []],
      [{state: 'starting', retryAfterSeconds: 3}, 'starting', []],
      [{state: 'incompatible', requiredProtocol: 2, supportedProtocols: [1]}, 'incompatible', []],
      [{state: 'unavailable'}, 'unavailable', []],
      [{state: 'blocked', blockers: [{capability: 'persistent-rci-session:write', reason: 'not-granted'}]}, 'blocked', [
        'capability',
      ]],
      [
        {
          state: 'blocked',
          blockers: [{
            capability: 'persistent-rci-session:write',
            reason: 'prerequisite-unavailable',
            prerequisite: 'controller-token',
          }],
        },
        'blocked',
        ['controller-token'],
      ],
    ] as const,
  )('maps backend status %o to %s', async (backendStatus, expected, reasons) => {
    const status = vi.fn().mockResolvedValue(
      {kind: 'service', retryAfterSeconds: null, ...backendStatus} as BackendStatus,
    );
    const service = makeStatusService(fakeBackend(vi.fn().mockRejectedValue(new Error('nodes unavailable')), status));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.extraFeaturesAvailability()).toBe(expected);
    expect(service.extraFeaturesSetupReasons()).toEqual(reasons);
  });

  it('reports extender-session setup when backend is ready but has no sessions', async () => {
    const response = {
      lastRefreshAt: new Date().toISOString(),
      persistentAvailable: true,
      persistentTargetCount: 2,
      persistentSessionCount: 0,
      persistentSessions: [],
    };
    const status = vi.fn().mockResolvedValue(readyStatus());
    const service = makeStatusService(fakeBackend(vi.fn().mockResolvedValue(response), status));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.extraFeaturesAvailability()).toBe('unavailable');
    expect(service.extraFeaturesSetupReasons()).toEqual(['extender-session']);
  });

  it('keeps extra features active and shows a reboot when every extender has lost its session', async () => {
    const response = {
      lastRefreshAt: new Date().toISOString(),
      persistentAvailable: true,
      persistentTargetCount: 1,
      persistentSessionCount: 0,
      persistentSessions: [],
      reboots: [{mac: EXTENDER_MAC, acceptedAt: '1999-01-01T00:00:00Z', ageMs: 10_000}],
    };
    const status = vi.fn().mockResolvedValue(readyStatus());
    const service = makeStatusService(fakeBackend(vi.fn().mockResolvedValue(response), status));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.extraFeaturesAvailability()).toBe('active');
    expect(service.extraFeaturesSetupReasons()).toEqual([]);
    expect(status).not.toHaveBeenCalled();
    expect(service.mergeInto([extender()], Date.now())[0]?.connectionState).toBe('rebooting');
  });

  it('shows a reconnect, not the setup message, when the only extender lost a session it had', async () => {
    const withSession = {
      lastRefreshAt: new Date().toISOString(),
      persistentAvailable: true,
      persistentTargetCount: 1,
      persistentSessionCount: 1,
      persistentSessions: [{mac: EXTENDER_MAC, live: true}],
    };
    const withoutSession = {...withSession, persistentSessionCount: 0, persistentSessions: []};
    const fetch = vi.fn().mockResolvedValueOnce(withSession).mockResolvedValue(withoutSession);
    const status = vi.fn().mockResolvedValue(readyStatus());
    const service = makeStatusService(fakeBackend(fetch, status));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);
    service.retainForNodes([extender()]);
    await vi.advanceTimersByTimeAsync(MWSD_STATUS_POLL_INTERVAL_MS);

    expect(service.extraFeaturesAvailability()).toBe('active');
    expect(service.extraFeaturesSetupReasons()).toEqual([]);
    expect(status).not.toHaveBeenCalled();
    expect(service.mergeInto([extender()], Date.now())[0]?.connectionState).toBe('reconnecting');
  });

  it('keeps a ready backend with failed nodes access in limited state', async () => {
    const status = vi.fn().mockResolvedValue(readyStatus());
    const service = makeStatusService(fakeBackend(vi.fn().mockRejectedValue(new Error('nodes unavailable')), status));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.extraFeaturesAvailability()).toBe('limited');
    expect(service.extraFeaturesSetupReasons()).toEqual([]);
  });

  it('debounces limited presentation until the second consecutive poll', async () => {
    const fetch = vi.fn().mockRejectedValue(new BackendBadGateway('nodes'));
    const status = vi.fn().mockResolvedValue(readyStatus());
    const service = makeStatusService(fakeBackend(fetch, status));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.extraFeaturesAvailability()).toBe('limited');
    expect(service.extraFeaturesPresentation()).toBe('checking');

    await vi.advanceTimersByTimeAsync(MWSD_STATUS_POLL_INTERVAL_MS);

    expect(service.extraFeaturesAvailability()).toBe('limited');
    expect(service.extraFeaturesPresentation()).toBe('limited');
  });

  it('shows taking-longer after continuous starting and resets on a new start', async () => {
    const fetch = vi.fn().mockRejectedValue(new BackendBadGateway('nodes'));
    const status = vi.fn().mockResolvedValue(
      {kind: 'service', state: 'starting', retryAfterSeconds: null} as BackendStatus,
    );
    const service = makeStatusService(fakeBackend(fetch, status));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(EXTRA_FEATURES_STARTING_TIMEOUT_MS);

    expect(service.extraFeaturesPresentation()).toBe('taking-longer');

    service.stop();
    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    expect(service.extraFeaturesAvailability()).toBe('starting');
    expect(service.extraFeaturesPresentation()).toBe('starting');
  });

  it('resets both debounce counters on stop without changing visible state', () => {
    const service = makeStatusService(fakeBackend(vi.fn()));

    service.setExtraFeaturesAvailability('active');
    service.setExtraFeaturesAvailability('limited');
    service.stop();

    expect(service.extraFeaturesAvailability()).toBe('limited');
    expect(service.extraFeaturesPresentation()).toBe('active');

    service.setExtraFeaturesAvailability('limited');

    expect(service.extraFeaturesPresentation()).toBe('active');
  });

  it('clears the continuous-starting clock on stop without changing presentation', async () => {
    const service = makeStatusService(fakeBackend(vi.fn()));

    service.setExtraFeaturesAvailability('starting');
    await vi.advanceTimersByTimeAsync(EXTRA_FEATURES_STARTING_TIMEOUT_MS - 1_000);
    service.stop();
    expect(service.extraFeaturesAvailability()).toBe('starting');
    expect(service.extraFeaturesPresentation()).toBe('starting');

    await vi.advanceTimersByTimeAsync(1_000);
    service.setExtraFeaturesAvailability('starting');

    expect(service.extraFeaturesPresentation()).toBe('starting');
  });

  it('emits synchronously after every applied outcome, including repeated unchanged limited outcomes', async () => {
    const status = vi.fn().mockResolvedValue(readyStatus());
    const service = makeStatusService(
      fakeBackend(vi.fn().mockRejectedValue(new BackendBadGateway('nodes')), status),
    );
    const seen: Array<[string, string]> = [];

    service.resetForStart();
    service.projectionChanges$.subscribe(() => {
      seen.push([service.extraFeaturesAvailability(), service.extraFeaturesPresentation()]);
    });
    service.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(MWSD_STATUS_POLL_INTERVAL_MS);
    await vi.advanceTimersByTimeAsync(MWSD_STATUS_POLL_INTERVAL_MS);

    expect(seen).toEqual([
      ['limited', 'checking'],
      ['limited', 'limited'],
      ['limited', 'limited'],
    ]);
  });

  it('continues polling after an ignored-abort request times out', async () => {
    const pending = new Promise<unknown>(() => undefined);
    const fetch = vi.fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(activeResponse());
    const status = vi.fn().mockResolvedValue(readyStatus());
    const service = makeStatusService(fakeBackend(fetch, status));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(MWSD_STATUS_REQUEST_TIMEOUT_MS + MWSD_STATUS_POLL_INTERVAL_MS);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(service.extraFeaturesAvailability()).toBe('active');
  });

  it('continues polling after a backend status request ignores abort', async () => {
    const fetch = vi.fn(() =>
      Promise.resolve({
        lastRefreshAt: new Date().toISOString(),
        persistentAvailable: true,
        persistentTargetCount: 2,
        persistentSessionCount: 0,
        persistentSessions: [],
      })
    );
    const pending = new Promise<BackendStatus>(() => undefined);
    const status = vi.fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(readyStatus());
    const service = makeStatusService(fakeBackend(fetch, status));

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(MWSD_STATUS_REQUEST_TIMEOUT_MS + 1_000);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenCalledTimes(2);
    expect(service.extraFeaturesAvailability()).toBe('unavailable');
    expect(service.extraFeaturesSetupReasons()).toEqual(['extender-session']);
  });

  it('retains current nodes and derives merged status using the supplied timestamp', async () => {
    const response = {
      lastRefreshAt: '1970-01-01T00:00:00.000Z',
      persistentAvailable: true,
      persistentSessions: [{
        mac: '02:7d:4a:91:c3:21',
        live: true,
        telemetry: {sampledAt: '1970-01-01T00:00:00.000Z'},
      }],
    };
    const service = makeStatusService(fakeBackend(vi.fn().mockResolvedValue(response)));
    const node = extender();

    service.resetForStart();
    service.start();
    await vi.advanceTimersByTimeAsync(0);
    service.retainForNodes([node]);

    expect(service.mergeInto([node], 90_000)[0]?.mwsdStatus?.state).toBe('stale');
  });
});

describe('extraFeaturesSettingsTarget', () => {
  it('leads to the Plugins tab only when the capability is the one reason', () => {
    expect(extraFeaturesSettingsTarget(['capability'])).toEqual({kind: 'settings', tab: 'plugins'});
    expect(extraFeaturesSettingsTarget(['capability', 'controller-token'])).toEqual({kind: 'settings', tab: 'general'});
    expect(extraFeaturesSettingsTarget([])).toEqual({kind: 'settings', tab: 'general'});
  });
});
