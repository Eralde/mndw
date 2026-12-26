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
    const service = {
      get snapshot(): ClientsSnapshot {
        return snapshot;
      },
      snapshot$: snapshots.asObservable(),
      watch: vi.fn((): Observable<ClientsState> => states.asObservable()),
      refresh: vi.fn((): Promise<ClientsSnapshot> => Promise.resolve(snapshot)),
      wake: vi.fn((): Promise<void> => Promise.resolve()),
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
  });
});
