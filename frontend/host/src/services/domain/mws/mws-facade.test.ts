import type {MwsSnapshot, MwsState} from '@mndw/sdk';
import {Observable, Subject} from 'rxjs';
import {describe, expect, it, vi} from 'vitest';
import {createPluginLifetime} from '../../../runtime/plugin-lifetime.js';
import {createMwsFacade} from './mws-facade.js';
import type {MwsService} from './mws.service.js';

const snapshot = {
  controller: null,
  extenders: [],
  issues: [],
  readAt: 1,
} as MwsSnapshot;

describe('the MWS facade of a plugin context', () => {
  it('keeps host-only member MACs private and ends streams and calls with each plugin lifetime', async () => {
    const snapshots = new Subject<MwsSnapshot>();
    const states = new Subject<MwsState>();
    const service = {
      support: {kind: 'controller'},
      snapshot,
      memberMacs: new Set(['02:aa:00:00:00:10']),
      snapshot$: snapshots.asObservable(),
      watch: vi.fn((): Observable<MwsState> => states.asObservable()),
      refresh: vi.fn((): Promise<MwsSnapshot> => Promise.resolve(snapshot)),
    } as unknown as MwsService;
    const firstLifetime = createPluginLifetime();
    const secondLifetime = createPluginLifetime();
    const first = createMwsFacade(service, firstLifetime, new AbortController().signal);
    const second = createMwsFacade(service, secondLifetime, new AbortController().signal);
    const firstComplete = vi.fn();
    const secondComplete = vi.fn();

    first.snapshot$.subscribe({complete: firstComplete});
    second.snapshot$.subscribe({complete: secondComplete});

    expect('memberMacs' in first).toBe(false);
    expect(Object.keys(first)).toEqual(['support', 'snapshot', 'snapshot$', 'watch', 'refresh']);
    firstLifetime.end();

    expect(firstComplete).toHaveBeenCalledOnce();
    expect(secondComplete).not.toHaveBeenCalled();
    await expect(first.refresh()).rejects.toMatchObject({name: 'AbortError'});
    await expect(second.refresh()).resolves.toBe(snapshot);

    secondLifetime.end();
    expect(secondComplete).toHaveBeenCalledOnce();
  });

  it('passes watch options and completes the watch when its plugin ends', () => {
    const states = new Subject<MwsState>();
    const watch = vi.fn((): Observable<MwsState> => states.asObservable());
    const service = {
      support: {kind: 'controller'},
      snapshot,
      memberMacs: new Set<string>(),
      snapshot$: new Subject<MwsSnapshot>().asObservable(),
      watch,
      refresh: vi.fn((): Promise<MwsSnapshot> => Promise.resolve(snapshot)),
    } as unknown as MwsService;
    const lifetime = createPluginLifetime();
    const facade = createMwsFacade(service, lifetime, new AbortController().signal);
    const complete = vi.fn();
    const subscription = facade.watch({intervalMs: 4_321}).subscribe({complete});

    expect(watch).toHaveBeenCalledWith({intervalMs: 4_321});
    lifetime.end();
    expect(complete).toHaveBeenCalledOnce();
    subscription.unsubscribe();
  });

  it('passes caller cancellation to an in-flight refresh', async () => {
    const refresh = vi.fn((options?: {readonly signal?: AbortSignal}): Promise<MwsSnapshot | null> => {
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted.', 'AbortError')),
          {once: true},
        );
      });
    });
    const service = {
      support: {kind: 'controller'},
      snapshot,
      memberMacs: new Set<string>(),
      snapshot$: new Subject<MwsSnapshot>().asObservable(),
      watch: vi.fn((): Observable<MwsState> => new Subject<MwsState>().asObservable()),
      refresh,
    } as unknown as MwsService;
    const lifetime = createPluginLifetime();
    const pluginSignal = new AbortController();
    const facade = createMwsFacade(service, lifetime, pluginSignal.signal);
    const callerSignal = new AbortController();
    const callerRefresh = facade.refresh({signal: callerSignal.signal});

    callerSignal.abort();

    await expect(callerRefresh).rejects.toMatchObject({name: 'AbortError'});
    expect(refresh).toHaveBeenCalledWith({signal: expect.any(AbortSignal)});

    lifetime.end();
  });

  it('aborts an in-flight refresh when the plugin ends', async () => {
    const service = {
      support: {kind: 'controller'},
      snapshot,
      memberMacs: new Set<string>(),
      snapshot$: new Subject<MwsSnapshot>().asObservable(),
      watch: vi.fn((): Observable<MwsState> => new Subject<MwsState>().asObservable()),
      refresh: vi.fn((options?: {readonly signal?: AbortSignal}): Promise<MwsSnapshot | null> => {
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted.', 'AbortError')),
            {once: true},
          );
        });
      }),
    } as unknown as MwsService;
    const lifetime = createPluginLifetime();
    const pluginSignal = new AbortController();
    const facade = createMwsFacade(service, lifetime, pluginSignal.signal);
    const pending = facade.refresh();

    pluginSignal.abort();
    lifetime.end();

    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
  });

  it('keeps the last snapshot and support values after plugin end', () => {
    const service = {
      support: {kind: 'controller'},
      snapshot,
      memberMacs: new Set<string>(),
      snapshot$: new Subject<MwsSnapshot>().asObservable(),
      watch: vi.fn((): Observable<MwsState> => new Subject<MwsState>().asObservable()),
      refresh: vi.fn((): Promise<MwsSnapshot | null> => Promise.resolve(snapshot)),
    } as unknown as MwsService;
    const lifetime = createPluginLifetime();
    const facade = createMwsFacade(service, lifetime, new AbortController().signal);

    lifetime.end();
    Object.assign(service, {support: {kind: 'unknown'}, snapshot: null});

    expect(facade.snapshot).toBe(snapshot);
    expect(facade.support).toEqual({kind: 'controller'});
  });
});
