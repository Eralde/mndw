// @vitest-environment happy-dom
import {describe, expect, it} from 'vitest';
import {
  ClientActionError,
  type ClientSpeedLimitRange,
  ClientsReadError,
  type ClientsSnapshot,
  type ClientsState,
} from '../client-source.js';
import {createTestPluginContext} from './plugin-context.js';

function makeSnapshot(overrides: Partial<ClientsSnapshot> = {}): ClientsSnapshot {
  return {
    clients: [],
    extenders: [],
    source: 'device-list',
    issues: [],
    memory: 'unavailable',
    readAt: 0,
    ...overrides,
  };
}

describe('test clients fake', () => {
  it('exposes a settable snapshot, emits it, and records calls', async () => {
    const fixture = createTestPluginContext();
    const clients = fixture.context.device.domain.clients;
    const snapshots: ClientsSnapshot[] = [];
    const states: Array<{snapshot: ClientsSnapshot | null}> = [];
    const signal = new AbortController().signal;

    clients.snapshot$.subscribe((snapshot) => snapshots.push(snapshot));
    clients.watch().subscribe((state) => states.push(state));
    expect(fixture.clients?.snapshot).toBeNull();

    const snapshot = makeSnapshot({readAt: 123});

    fixture.clients?.setSnapshot(snapshot);

    expect(clients.snapshot).toBe(snapshot);
    expect(snapshots).toEqual([snapshot]);
    expect(states.at(-1)?.snapshot).toBe(snapshot);
    await expect(clients.refresh({signal})).resolves.toBe(snapshot);
    await expect(clients.wake('02:00:00:00:00:01', {signal})).resolves.toBeUndefined();
    expect(fixture.clients?.refreshCalls).toEqual([{signal}]);
    expect(fixture.clients?.wakeCalls).toEqual([{mac: '02:00:00:00:00:01', options: {signal}}]);
    fixture.unmount();
  });

  it('starts from a supplied snapshot and emits no snapshot$ value before setSnapshot()', async () => {
    const snapshot = makeSnapshot({readAt: 123});
    const fixture = createTestPluginContext({device: {domain: {clients: {snapshot}}}});
    const clients = fixture.context.device.domain.clients;
    const seen: ClientsSnapshot[] = [];

    clients.snapshot$.subscribe((value) => seen.push(value));

    expect(fixture.clients?.snapshot).toBe(snapshot);
    expect(clients.snapshot).toBe(snapshot);
    expect(seen).toEqual([]);

    const next = makeSnapshot({readAt: 456});

    fixture.clients?.setSnapshot(next);

    expect(seen).toEqual([next]);
    await expect(clients.refresh()).resolves.toBe(next);
    fixture.unmount();
  });

  it('sets error and refreshing on the watched state', () => {
    const fixture = createTestPluginContext();
    const clients = fixture.context.device.domain.clients;
    const states: ClientsState[] = [];
    const failure = new ClientsReadError('NO_ANSWER', 'device offline');

    clients.watch().subscribe((state) => states.push(state));
    fixture.clients?.setState({error: failure, refreshing: true});

    expect(states.at(-1)).toEqual({snapshot: null, error: failure, refreshing: true});

    const snapshot = makeSnapshot();

    fixture.clients?.setSnapshot(snapshot);

    expect(states.at(-1)).toEqual({snapshot, error: null, refreshing: false});
    fixture.unmount();
  });

  it('answers refresh and wake through callbacks', async () => {
    const snapshot = makeSnapshot({readAt: 7});
    const fixture = createTestPluginContext({
      device: {domain: {clients: {refresh: () => snapshot, wake: () => undefined}}},
    });
    const clients = fixture.context.device.domain.clients;

    await expect(clients.refresh()).resolves.toBe(snapshot);
    await expect(clients.wake('02:00:00:00:00:01')).resolves.toBeUndefined();
    fixture.unmount();
  });

  it('answers settings, apply and save through callbacks and records the calls', async () => {
    const settings = {
      mac: '02:00:00:00:00:01',
      name: null,
      fixedIp: null,
      lanNetworks: [],
      wifi: null,
      access: null,
      storedSchedule: null,
      priority: null,
      speedLimitKbps: null,
      schedules: [],
      policyIds: [],
      readAt: 1,
    };
    const option = {access: {kind: 'deny'}, label: {kind: 'deny'}, disabled: false} as const;
    const fixture = createTestPluginContext({
      device: {
        domain: {
          clients: {
            settings: () => settings,
            apply: () => ({kind: 'unchanged'}),
            accessOptions: () => [option],
          },
        },
      },
    });
    const clients = fixture.context.device.domain.clients;
    const changes = [{kind: 'name', name: 'Desk'}] as const;

    await expect(clients.settings(settings.mac)).resolves.toBe(settings);
    await expect(clients.apply(settings.mac, [])).resolves.toEqual({kind: 'unchanged'});
    await expect(clients.apply(settings.mac, changes)).resolves.toEqual({kind: 'unchanged'});
    await expect(clients.save()).resolves.toBeUndefined();
    expect(clients.validate(settings.mac, changes, settings)).toEqual([]);
    expect(clients.accessOptions(settings, {segmentPolicyLabel: null})).toEqual([option]);
    expect(clients.priorities.map(({value}) => value)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(clients.priorities.filter(({isDefault}) => isDefault)).toEqual([{value: 6, isDefault: true}]);
    expect(clients.speedLimitRange).toEqual({minKbps: 64, maxKbps: 2500000});

    // A plugin's own fake of another firmware's range must compile.
    const other: ClientSpeedLimitRange = {minKbps: 100, maxKbps: 200};

    expect(other.maxKbps).toBe(200);
    expect(fixture.clients?.settingsCalls).toEqual([settings.mac]);
    expect(fixture.clients?.applyCalls).toEqual([{mac: settings.mac, changes}]);
    expect(fixture.clients?.saveCalls).toBe(1);
    fixture.unmount();
  });

  it('rejects settings and apply that the test did not describe', async () => {
    const fixture = createTestPluginContext();
    const clients = fixture.context.device.domain.clients;

    await expect(clients.settings('02:00:00:00:00:01')).rejects.toThrow('not configured');
    await expect(clients.apply('02:00:00:00:00:01', [{kind: 'name', name: null}])).rejects.toThrow('not configured');
    fixture.unmount();
  });

  it('preserves typed errors from refresh and wake callbacks', async () => {
    const readError = new ClientsReadError('NO_ANSWER', 'device offline');
    const refused = new ClientActionError('REFUSED', 'device refused', 'host not found');
    const fixture = createTestPluginContext({
      device: {
        domain: {
          clients: {
            refresh: () => Promise.reject(readError),
            wake: () => {
              throw refused;
            },
          },
        },
      },
    });
    const clients = fixture.context.device.domain.clients;

    await expect(clients.refresh()).rejects.toBe(readError);
    await expect(clients.wake('02:00:00:00:00:01')).rejects.toBe(refused);
    fixture.unmount();
  });

  it('can omit the domain block or either service', () => {
    const withoutDomain = createTestPluginContext({device: {domain: false}});
    const withoutServices = createTestPluginContext({device: {domain: {}}});
    const policiesOnly = createTestPluginContext({device: {domain: {policies: {}}}});

    expect('domain' in withoutDomain.context.device).toBe(false);
    expect(withoutDomain.clients).toBeUndefined();
    expect('clients' in withoutServices.context.device.domain).toBe(false);
    expect(withoutServices.clients).toBeUndefined();
    expect('clients' in policiesOnly.context.device.domain).toBe(false);
    expect(policiesOnly.clients).toBeUndefined();
    withoutDomain.unmount();
    withoutServices.unmount();
    policiesOnly.unmount();
  });

  it('ends streams and rejects calls after unmount', async () => {
    const fixture = createTestPluginContext();
    const clients = fixture.context.device.domain.clients;
    let completed = false;

    clients.snapshot$.subscribe({complete: () => completed = true});
    fixture.unmount();

    expect(completed).toBe(true);
    await expect(clients.refresh()).rejects.toMatchObject({name: 'AbortError'});
    await expect(clients.wake('02:00:00:00:00:01')).rejects.toMatchObject({name: 'AbortError'});
  });
});
