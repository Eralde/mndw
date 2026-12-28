import type {ClientsSnapshot, ClientsState} from '@mndw/sdk';
import {Observable, Subject} from 'rxjs';
import {describe, expect, it, vi} from 'vitest';
import {createPluginLifetime} from '../../../runtime/plugin-lifetime.js';
import {createClientsFacade} from './clients-facade.js';
import type {ClientsService} from './clients.service.js';

describe('the clients facade of a plugin context', () => {
  it('completes streams and rejects calls after the plugin ends', async () => {
    const snapshot: ClientsSnapshot = {
      clients: [],
      extenders: [],
      source: 'device-list',
      issues: [],
      memory: 'unavailable',
      readAt: 1,
    };
    const snapshots = new Subject<ClientsSnapshot>();
    const states = new Subject<ClientsState>();
    const apply = vi.fn(() => Promise.resolve({kind: 'unchanged'}));
    const service = {
      get snapshot(): ClientsSnapshot {
        return snapshot;
      },
      snapshot$: snapshots.asObservable(),
      watch: vi.fn((): Observable<ClientsState> => states.asObservable()),
      refresh: vi.fn((): Promise<ClientsSnapshot> => Promise.resolve(snapshot)),
      wake: vi.fn((): Promise<void> => Promise.resolve()),
      settings: vi.fn(() => Promise.resolve({})),
      apply,
      save: vi.fn((): Promise<void> => Promise.resolve()),
    } as unknown as ClientsService;
    const lifetime = createPluginLifetime();
    const controller = new AbortController();
    const facade = createClientsFacade(service, lifetime, controller.signal);
    const snapshotComplete = vi.fn();
    const watchComplete = vi.fn();

    facade.snapshot$.subscribe({complete: snapshotComplete});
    facade.watch().subscribe({complete: watchComplete});

    controller.abort();
    lifetime.end();

    expect(snapshotComplete).toHaveBeenCalledOnce();
    expect(watchComplete).toHaveBeenCalledOnce();
    expect(facade.snapshot).toBe(snapshot);
    await expect(facade.refresh()).rejects.toMatchObject({name: 'AbortError'});
    await expect(facade.wake('02:00:00:00:00:01')).rejects.toMatchObject({name: 'AbortError'});
    await expect(facade.settings('02:00:00:00:00:01')).rejects.toMatchObject({name: 'AbortError'});
    await expect(facade.apply('02:00:00:00:00:01', [{kind: 'name', name: null}])).rejects.toMatchObject({
      name: 'AbortError',
    });
    await expect(facade.save()).rejects.toMatchObject({name: 'AbortError'});
    expect(apply).not.toHaveBeenCalled();
  });

  it('passes settings, apply and save to the service with the plugin signal while the plugin lives', async () => {
    const settings = vi.fn(() => Promise.resolve({}));
    const apply = vi.fn(() => Promise.resolve({kind: 'unchanged'}));
    const save = vi.fn((): Promise<void> => Promise.resolve());
    const service = {
      snapshot$: new Subject<ClientsSnapshot>().asObservable(),
      memberMacs: new Set(['02:00:00:00:00:10']),
      settings,
      apply,
      save,
    } as unknown as ClientsService;
    const facade = createClientsFacade(service, createPluginLifetime(), new AbortController().signal);
    const changes = [{kind: 'name', name: 'Desk'}] as const;

    expect('memberMacs' in facade).toBe(false);
    await facade.settings('02:00:00:00:00:01');
    await facade.apply('02:00:00:00:00:01', changes);
    await facade.save();

    expect(settings).toHaveBeenCalledWith('02:00:00:00:00:01', {signal: expect.any(AbortSignal)});
    expect(apply).toHaveBeenCalledWith('02:00:00:00:00:01', changes, {signal: expect.any(AbortSignal)});
    expect(save).toHaveBeenCalledWith({signal: expect.any(AbortSignal)});

    const settingsValue = {
      mac: '02:00:00:00:00:01',
      name: null,
      fixedIp: null,
      lanNetworks: [],
      wifi: null,
      access: {kind: 'permit'},
      storedSchedule: null,
      priority: 6,
      speedLimit: {kind: 'none'},
      schedules: [],
      policyIds: ['Policy0'],
      readAt: 0,
    } as const;

    expect(facade.validate('02:00:00:00:00:01', [{kind: 'name', name: '  '}], settingsValue)).toEqual([
      {change: 0, code: 'NAME_INVALID'},
    ]);
    expect(facade.accessOptions(settingsValue).map(({label}) => label.kind)).toEqual([
      'segment',
      'default',
      'schedule',
      'deny',
      'policy',
    ]);
    expect(facade.priorities.map(({value, isDefault}) => [value, isDefault])).toEqual(
      [1, 2, 3, 4, 5, 6, 7].map((value) => [value, value === 6]),
    );
    expect(facade.speedLimitRange).toEqual({minKbps: 64, maxKbps: 2500000});
    expect(facade.accessOptions(settingsValue, {segmentPolicyLabel: 'Work'})[0]?.label).toEqual({
      kind: 'segment',
      policy: 'Work',
    });
  });
});
