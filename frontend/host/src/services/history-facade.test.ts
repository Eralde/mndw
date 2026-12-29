import type {HistoryEventsResult, HistoryQueryResult, HistoryStoreStatus} from '@mndw/sdk';
import {describe, expect, it, vi} from 'vitest';
import {createPluginLifetime} from '../runtime/plugin-lifetime.js';
import {createHistoryFacade} from './history-facade.js';
import {type HistoryService, createHistoryService} from './history.service.js';

const range = {from: 1000, to: 2000};

const setup = () => {
  const query = vi.fn<HistoryService['query']>(() => Promise.resolve({} as HistoryQueryResult));
  const events = vi.fn<HistoryService['events']>(() => Promise.resolve({} as HistoryEventsResult));
  const status = vi.fn<HistoryService['status']>(() => Promise.resolve({} as HistoryStoreStatus));
  const service: HistoryService = {query, events, status};
  const lifetime = createPluginLifetime();
  const controller = new AbortController();

  return {service, query, events, status, lifetime, controller,
    history: createHistoryFacade(service, 'demo', lifetime, controller.signal)};
};

describe('createHistoryFacade', () => {
  it('reads the history of its own plugin id for every call', async () => {
    const {query, events, status, history} = setup();

    await history.query('wan', range);
    await history.events('outages', range);
    await history.status();

    expect(query.mock.calls[0]?.[0]).toBe('demo');
    expect(events.mock.calls[0]?.[0]).toBe('demo');
    expect(status.mock.calls[0]?.[0]).toBe('demo');
  });

  it('does not let an option change the plugin id', async () => {
    const {query, history} = setup();

    await history.query('wan', {...range, pluginId: 'other'} as typeof range);

    expect(query.mock.calls[0]?.[0]).toBe('demo');
    expect(query.mock.calls[0]?.[1]).toBe('wan');
  });

  it('rejects with AbortError after the plugin ended, without asking the daemon', async () => {
    const {query, lifetime, history} = setup();

    lifetime.end();

    await expect(history.query('wan', range)).rejects.toMatchObject({name: 'AbortError'});
    await expect(history.events('outages', range)).rejects.toMatchObject({name: 'AbortError'});
    await expect(history.status()).rejects.toMatchObject({name: 'AbortError'});
    expect(query).not.toHaveBeenCalled();
  });

  describe.each(['query', 'events', 'status'] as const)('%s in flight', (name) => {
    // Calls the facade with its own signal, and returns what the service got and how the call ends.
    const start = (own: AbortSignal | undefined) => {
      const fixture = setup();
      const method = fixture[name] as {mockImplementation: (implementation: never) => unknown};
      const seen: (AbortSignal | undefined)[] = [];

      method.mockImplementation(
        ((...args: unknown[]) => {
          const options = args[name === 'status' ? 1 : 2] as {signal?: AbortSignal} | undefined;

          seen.push(options?.signal);

          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () => reject(options.signal?.reason as Error));
          });
        }) as never,
      );

      const call = name === 'status'
        ? fixture.history.status({signal: own})
        : fixture.history[name]('wan', {...range, signal: own});

      return {...fixture, call, seen};
    };

    it('aborts when the context signal aborts', async () => {
      const {controller, call, seen} = start(undefined);

      controller.abort();

      await expect(call).rejects.toMatchObject({name: 'AbortError'});
      expect(seen[0]?.aborted).toBe(true);
    });

    it('aborts when the signal of the call aborts', async () => {
      const own = new AbortController();
      const {call} = start(own.signal);

      own.abort();

      await expect(call).rejects.toMatchObject({name: 'AbortError'});
    });
  });

  it('rejects instead of throwing when called with no options', async () => {
    const {history} = setup();

    await expect(history.query('wan', undefined as never)).rejects.toBeInstanceOf(TypeError);
  });
});

describe('createHistoryService', () => {
  it('reports a daemon 401 to the session guard and keeps no copy of an answer', async () => {
    const onUnauthorized = vi.fn();
    const guard = vi.fn(() => onUnauthorized);
    const fetchImpl = vi.fn(() => Promise.resolve(new Response('{}', {status: 401})));
    const service = createHistoryService(fetchImpl as unknown as typeof fetch, guard);

    await expect(service.status('demo')).rejects.toMatchObject({code: 'SESSION_ENDED'});
    await expect(service.status('demo')).rejects.toMatchObject({code: 'SESSION_ENDED'});

    expect(onUnauthorized).toHaveBeenCalledTimes(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
