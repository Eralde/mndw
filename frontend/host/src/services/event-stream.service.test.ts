import {readFileSync} from 'node:fs';
import type {EventSelectOptions, MndwEvent} from '@mndw/sdk';
import {eventSchema} from '@mndw/sdk-internal';
import {type Subscription, map} from 'rxjs';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createPluginLifetime} from '../runtime/plugin-lifetime.js';
import {FakeWebSocket} from '../testing/fake-web-socket.js';
import {EventStreamManager} from './event-stream.service.js';

const cursorExpiredError = JSON.parse(readFileSync(
  new URL('../../../../contracts/events/fixtures/error-cursor-expired.golden.json', import.meta.url),
  'utf8',
)) as {type: 'error'; code: string; message: string};

const event = (id: string, topic: string) => ({
  id,
  ts: 1725552000123,
  topic,
  source: topic === 'wifi.client_join' ? 'log' : topic === 'net.ip_changed' ? 'hook' : 'internal',
  payload: topic === 'plugin.started'
    ? {name: 'demo'}
    : topic === 'wifi.client_join'
    ? {mac: '00:11:22:33:44:55', iface: 'WifiMaster1/AccessPoint0', band: '5GHz'}
    : topic === 'net.ip_changed'
    ? {
      interface: 'ppp0',
      systemName: 'ppp0',
      address: '192.0.2.1',
      mask: '255.255.255.0',
      link: 'up',
      connected: true,
    }
    : {},
});

// A ULID-shaped id for tests that deliver many events.
const eventId = (n: number): string => `01J5KZ${String(n).padStart(20, '0')}`;

const limitedManager = () => {
  const sockets: FakeWebSocket[] = [];
  const delays: number[] = [];
  const reconnects: Array<() => void> = [];
  const cleared: unknown[] = [];
  const manager = new EventStreamManager({
    WebSocket: class extends FakeWebSocket {
      constructor() {
        super();
        sockets.push(this);
      }
    } as unknown as typeof WebSocket,
    setTimeout: ((handler: () => void, delay: number) => {
      reconnects.push(handler);
      delays.push(delay);

      return reconnects.length as unknown as ReturnType<typeof globalThis.setTimeout>;
    }) as typeof globalThis.setTimeout,
    clearTimeout: ((timer: unknown) => {
      cleared.push(timer);
    }) as typeof globalThis.clearTimeout,
    random: () => 0.5,
  });
  const states: boolean[] = [];

  manager.subscribeLiveUpdatesUnavailable((unavailable) => states.push(unavailable));

  const facade = manager.createFacade('instance-1', 'demo', ['events:net'], createPluginLifetime());

  facade.select$('net').subscribe();

  return {manager, sockets, delays, reconnects, cleared, states};
};

// A browser throws "Illegal invocation" for a timer function called as a method of another object.
const installBrowserTimers = (strict: {setTimeout: boolean; clearTimeout: boolean}) => {
  const pending = new Map<number, () => void>();
  const cleared: number[] = [];
  let nextTimer = 1;
  const checkReceiver = (receiver: unknown, enabled: boolean): void => {
    if (enabled && receiver !== undefined && receiver !== globalThis) {
      throw new TypeError('Illegal invocation');
    }
  };
  const setTimer = function(this: unknown, handler: () => void): number {
    checkReceiver(this, strict.setTimeout);
    pending.set(nextTimer, handler);

    return nextTimer++;
  };
  const clearTimer = function(this: unknown, timer: number): void {
    checkReceiver(this, strict.clearTimeout);
    cleared.push(timer);
    pending.delete(timer);
  };

  vi.stubGlobal('setTimeout', setTimer);
  vi.stubGlobal('clearTimeout', clearTimer);

  return {pending, cleared};
};

describe('EventStreamManager', () => {
  it('select$ delivers matching events, fetches no history on a first connection, and unregisters on unsubscribe', () => {
    const sockets: FakeWebSocket[] = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
    const handler = vi.fn<(event: MndwEvent) => void>();
    const facade = manager.createFacade('instance-1', 'demo', ['events:net'], createPluginLifetime());

    expect(facade).toBeDefined();

    const subscription = facade.select$('net').subscribe(handler);

    expect(eventSchema.safeParse(event('01J5KZ00000000000000000000', 'net.ip_changed')).success).toBe(true);
    sockets[0]?.open();

    // A fresh connection asks for no history: the only wire message is the subscription.
    expect(sockets[0]?.sent.map((message) => JSON.parse(message) as unknown)).toEqual([{
      type: 'subscribe',
      topics: ['net'],
    }]);

    sockets[0]?.receive({type: 'replay', events: [], hasMore: false});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'net.ip_changed')});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000001', 'wifi.client_join')});

    expect(handler).toHaveBeenCalledTimes(1);

    const firstCall = handler.mock.calls[0]?.[0] as {topic?: string} | undefined;

    expect(firstCall?.topic).toBe('net.ip_changed');

    subscription?.unsubscribe();
    expect(sockets[0]?.readyState).toBe(3);
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000002', 'net.ip_changed')});
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('select$ applies the same capability narrowing as before', () => {
    const sockets: FakeWebSocket[] = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
    const handler = vi.fn<(event: MndwEvent) => void>();
    const facade = manager.createFacade('instance-1', 'demo', ['events:net'], createPluginLifetime());

    facade.select$('net.ip_changed').subscribe(handler);
    sockets[0]?.open();

    expect(JSON.parse(sockets[0]?.sent[0] ?? '{}')).toEqual({type: 'subscribe', topics: ['net.ip_changed']});
    sockets[0]?.receive({type: 'replay', events: [], hasMore: false});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'net.ip_changed')});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000001', 'wifi.client_join')});

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]?.topic).toBe('net.ip_changed');
  });

  it.each([
    {
      name: 'wildcard grant narrows to each requested topic',
      capabilities: ['events:*'],
      request: 'net,plugin',
      topics: ['net', 'plugin'],
    },
    {
      name: 'wildcard request narrows to each granted topic',
      capabilities: ['events:wan'],
      request: '*',
      topics: ['wan'],
    },
    {
      name: 'both wildcards remain wildcard',
      capabilities: ['events:*'],
      request: '*',
      topics: ['*'],
    },
    {
      name: 'parent grant narrows to child request',
      capabilities: ['events:net'],
      request: 'net.ip_changed',
      topics: ['net.ip_changed'],
    },
    {
      name: 'comma lists and multiple grants and requests narrow together',
      capabilities: ['events:wan,plugin', 'events:net'],
      request: 'plugin,net.ip_changed,wan.connected',
      topics: ['net.ip_changed', 'plugin', 'wan.connected'],
    },
    {
      name: 'multiple grants intersect a wildcard request',
      capabilities: ['events:wan,plugin', 'events:net'],
      request: '*',
      topics: ['net', 'plugin', 'wan'],
    },
  ])('narrows $name', ({capabilities, request, topics}) => {
    const sockets: FakeWebSocket[] = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
    const facade = manager.createFacade('instance-1', 'demo', capabilities, createPluginLifetime());

    facade.select$(request).subscribe();

    sockets[0]?.open();

    expect(JSON.parse(sockets[0]?.sent[0] ?? '{}')).toEqual({type: 'subscribe', topics});
  });

  it.each([
    {capabilities: ['events:plugin.started'], topic: 'plugin', required: 'events:plugin'},
    {capabilities: ['events:net'], topic: 'plugin', required: 'events:plugin'},
    {capabilities: ['events:net'], topic: 'usb.device_added', required: 'events:usb'},
  ])('errors when $topic is outside granted capabilities', ({capabilities, topic, required}) => {
    const manager = new EventStreamManager({WebSocket: FakeWebSocket as unknown as typeof WebSocket});
    const facade = manager.createFacade('instance-1', 'demo', capabilities, createPluginLifetime());
    const error = vi.fn();

    facade.select$(topic).subscribe({error});

    expect(error).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining(`manifest capability "${required}"`),
    }));
  });

  it('errors for a specific ungranted topic in a wildcard list', () => {
    const manager = new EventStreamManager({WebSocket: FakeWebSocket as unknown as typeof WebSocket});
    const facade = manager.createFacade('instance-1', 'demo', ['events:net'], createPluginLifetime());
    const error = vi.fn();

    facade.select$(['*', 'usb.device_added']).subscribe({error});

    expect(error).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('manifest capability "events:usb"'),
    }));
  });

  it('exposes an inert facade when the plugin has no event capabilities', () => {
    const sockets: FakeWebSocket[] = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
    const facade = manager.createFacade('instance-1', 'demo', [], createPluginLifetime());
    const selectError = vi.fn();
    const resyncComplete = vi.fn();

    facade.select$('plugin').subscribe({error: selectError});
    facade.resync$.subscribe({complete: resyncComplete});

    expect(selectError).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining('manifest capability "events:plugin"'),
    }));
    expect(resyncComplete).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(0);
  });

  it.each(['*', ['*']])('completes a wildcard-only request without event capabilities: %j', (request) => {
    const sockets: FakeWebSocket[] = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
    const facade = manager.createFacade('instance-1', 'demo', [], createPluginLifetime());
    const complete = vi.fn();
    const error = vi.fn();

    facade.select$(request).subscribe({complete, error});

    expect(complete).toHaveBeenCalledOnce();
    expect(error).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
  });

  it('does not deliver topics outside the effective filter for a wildcard request', () => {
    const sockets: FakeWebSocket[] = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
    const handler = vi.fn<(event: MndwEvent) => void>();
    const facade = manager.createFacade('instance-1', 'demo', ['events:wan'], createPluginLifetime());

    facade.select$('*').subscribe(handler);
    sockets[0]?.open();
    sockets[0]?.receive({type: 'replay', events: [], hasMore: false});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'plugin.started')});

    expect(handler).not.toHaveBeenCalled();
  });

  it('drains catch-up pages on a reconnect, deduplicates overlap, and calls resync after buffered live events', () => {
    const sockets: FakeWebSocket[] = [];
    const reconnects: Array<() => void> = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
      setTimeout: ((handler: () => void) => {
        reconnects.push(handler);

        return reconnects.length as unknown as ReturnType<typeof globalThis.setTimeout>;
      }) as typeof globalThis.setTimeout,
      clearTimeout: (() => undefined) as typeof globalThis.clearTimeout,
    });
    const handler = vi.fn<(event: MndwEvent) => void>();
    const resync = vi.fn();
    const facade = manager.createFacade('instance-1', 'demo', ['events:*'], createPluginLifetime());

    facade.select$('*').subscribe(handler);
    facade.resync$.subscribe(resync);
    sockets[0]?.open();
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'plugin.started')});

    expect(handler).toHaveBeenCalledTimes(1);

    sockets[0]?.close();
    reconnects[0]?.();
    sockets[1]?.open();

    expect(JSON.parse(sockets[1]?.sent[0] ?? '{}')).toEqual({type: 'subscribe', topics: ['*']});
    expect(JSON.parse(sockets[1]?.sent[1] ?? '{}')).toEqual({type: 'replay', after: '01J5KZ00000000000000000000'});

    sockets[1]?.receive({type: 'replay', events: [event('01J5KZ00000000000000000001', 'plugin.started')],
      hasMore: true});
    sockets[1]?.receive({type: 'event', event: event('01J5KZ00000000000000000003', 'plugin.started')});
    sockets[1]?.receive({type: 'replay', events: [event('01J5KZ00000000000000000002', 'plugin.started')],
      hasMore: false});

    expect(handler).toHaveBeenCalledTimes(4);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sockets[1]?.sent[2] ?? '{}')).toEqual({
      type: 'replay',
      after: '01J5KZ00000000000000000001',
    });
  });

  it('subscribes immediately during catch-up and deduplicates replay/live overlap for new topics', () => {
    const sockets: FakeWebSocket[] = [];
    const reconnects: Array<() => void> = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
      setTimeout: ((handler: () => void) => {
        reconnects.push(handler);

        return reconnects.length as unknown as ReturnType<typeof globalThis.setTimeout>;
      }) as typeof globalThis.setTimeout,
      clearTimeout: (() => undefined) as typeof globalThis.clearTimeout,
    });
    const netHandler = vi.fn<(event: MndwEvent) => void>();
    const pluginHandler = vi.fn<(event: MndwEvent) => void>();
    const netFacade = manager.createFacade('instance-net', 'net-plugin', ['events:net'], createPluginLifetime());
    const pluginFacade = manager.createFacade(
      'instance-plugin',
      'plugin-listener',
      ['events:plugin'],
      createPluginLifetime(),
    );

    netFacade.select$('net').subscribe(netHandler);
    sockets[0]?.open();
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'net.ip_changed')});
    sockets[0]?.close();
    reconnects[0]?.();
    sockets[1]?.open();

    pluginFacade.select$('plugin').subscribe(pluginHandler);

    expect(JSON.parse(sockets[1]?.sent[2] ?? '{}')).toEqual({type: 'subscribe', topics: ['net', 'plugin']});

    const netEvent = event('01J5KZ00000000000000000001', 'net.ip_changed');
    const pluginEvent = event('01J5KZ00000000000000000002', 'plugin.started');

    sockets[1]?.receive({type: 'replay', events: [netEvent], hasMore: true});
    sockets[1]?.receive({type: 'event', event: pluginEvent});
    sockets[1]?.receive({type: 'replay', events: [pluginEvent], hasMore: false});

    expect(netHandler).toHaveBeenCalledTimes(2);
    expect(pluginHandler).toHaveBeenCalledTimes(1);
    expect(pluginHandler.mock.calls[0]?.[0]?.id).toBe(pluginEvent.id);

    const nextPluginEvent = event('01J5KZ00000000000000000003', 'plugin.started');

    sockets[1]?.receive({type: 'event', event: nextPluginEvent});

    expect(pluginHandler).toHaveBeenCalledTimes(2);
    expect(pluginHandler.mock.calls[1]?.[0]?.id).toBe(nextPluginEvent.id);
  });

  it('does not resend when subscriptions leave the sorted wire filter set unchanged', () => {
    const sockets: FakeWebSocket[] = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
    const facade = manager.createFacade('instance-1', 'demo', ['events:net,plugin'], createPluginLifetime());
    const first = facade.select$('net,plugin').subscribe();

    sockets[0]?.open();

    const second = facade.select$('plugin,net').subscribe();

    first?.unsubscribe();

    expect(sockets[0]?.sent.map((message) => JSON.parse(message) as unknown)).toEqual([
      {type: 'subscribe', topics: ['net', 'plugin']},
    ]);

    second?.unsubscribe();
  });

  it('reopens after unsubscribe-to-empty and resumes catch-up from the last delivered event', () => {
    const sockets: FakeWebSocket[] = [];
    const reconnects: Array<() => void> = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
      setTimeout: ((handler: () => void) => {
        reconnects.push(handler);

        return reconnects.length as unknown as ReturnType<typeof globalThis.setTimeout>;
      }) as typeof globalThis.setTimeout,
      clearTimeout: (() => undefined) as typeof globalThis.clearTimeout,
    });
    const handler = vi.fn<(event: MndwEvent) => void>();
    const facade = manager.createFacade('instance-1', 'demo', ['events:net'], createPluginLifetime());
    const subscription = facade.select$('net').subscribe(handler);

    sockets[0]?.open();

    const deliveredEvent = event('01J5KZ00000000000000000000', 'net.ip_changed');
    const bufferedEvent = event('01J5KZ00000000000000000001', 'net.ip_changed');

    sockets[0]?.receive({type: 'event', event: deliveredEvent});

    expect(handler).toHaveBeenCalledTimes(1);

    subscription?.unsubscribe();

    expect(sockets[0]?.readyState).toBe(3);
    expect(reconnects).toHaveLength(0);

    facade.select$('net').subscribe(handler);

    expect(sockets).toHaveLength(2);

    sockets[1]?.open();

    expect(JSON.parse(sockets[1]?.sent[0] ?? '{}')).toEqual({type: 'subscribe', topics: ['net']});

    expect(JSON.parse(sockets[1]?.sent[1] ?? '{}')).toEqual({type: 'replay', after: deliveredEvent.id});

    sockets[1]?.receive({type: 'replay', events: [bufferedEvent], hasMore: false});

    expect(handler).toHaveBeenCalledTimes(2);
    expect(handler.mock.calls[1]?.[0]?.id).toBe(bufferedEvent.id);
  });

  it('keeps current filters after cursor expiry and sends them on reconnect', () => {
    const sockets: FakeWebSocket[] = [];
    const reconnects: Array<() => void> = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
      setTimeout: ((handler: () => void) => {
        reconnects.push(handler);

        return reconnects.length as unknown as ReturnType<typeof globalThis.setTimeout>;
      }) as typeof globalThis.setTimeout,
      clearTimeout: (() => undefined) as typeof globalThis.clearTimeout,
    });
    const handler = vi.fn<(event: MndwEvent) => void>();
    const netFacade = manager.createFacade('instance-net', 'net-plugin', ['events:net'], createPluginLifetime());
    const pluginFacade = manager.createFacade(
      'instance-plugin',
      'plugin-listener',
      ['events:plugin'],
      createPluginLifetime(),
    );

    netFacade.select$('net').subscribe();
    sockets[0]?.open();
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'net.ip_changed')});
    pluginFacade.select$('plugin').subscribe(handler);

    expect(JSON.parse(sockets[0]?.sent[1] ?? '{}')).toEqual({type: 'subscribe', topics: ['net', 'plugin']});

    sockets[0]?.close();
    reconnects[0]?.();
    sockets[1]?.open();

    expect(JSON.parse(sockets[1]?.sent[0] ?? '{}')).toEqual({type: 'subscribe', topics: ['net', 'plugin']});

    sockets[1]?.receive(cursorExpiredError);
    sockets[1]?.receive({type: 'event', event: event('01J5KZ00000000000000000001', 'plugin.started')});

    expect(handler).toHaveBeenCalledOnce();
  });

  it('freezes each event before sharing it with subscribers and filtering later events', () => {
    const sockets: FakeWebSocket[] = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
    const mutationErrors: unknown[] = [];
    const allFacade = manager.createFacade('instance-all', 'all-events', ['events:*'], createPluginLifetime());
    const netFacade = manager.createFacade('instance-net', 'net-events', ['events:net'], createPluginLifetime());
    const allEvents: MndwEvent[] = [];
    const netEvents: MndwEvent[] = [];

    allFacade.select$('*').subscribe((received) => {
      allEvents.push(received);

      const mutable = received as unknown as {topic: string; payload: {resolvers: string[]}};

      try {
        mutable.payload.resolvers = ['9.9.9.9'];
      } catch (error) {
        mutationErrors.push(error);
      }

      try {
        mutable.payload.resolvers[0] = '9.9.9.9';
      } catch (error) {
        mutationErrors.push(error);
      }

      try {
        mutable.topic = 'plugin.started';
      } catch (error) {
        mutationErrors.push(error);
      }
    });
    netFacade.select$('net').subscribe((received) => netEvents.push(received));
    sockets[0]?.open();
    sockets[0]?.receive({type: 'replay', events: [], hasMore: false});

    const firstEvent = event('01J5KZ00000000000000000000', 'net.ip_changed');
    const secondEvent = event('01J5KZ00000000000000000001', 'net.ip_changed');

    sockets[0]?.receive({type: 'event', event: firstEvent});
    sockets[0]?.receive({type: 'event', event: secondEvent});

    expect(mutationErrors).toHaveLength(6);
    expect(mutationErrors.every((error) => error instanceof TypeError)).toBe(true);
    expect(netEvents).toHaveLength(2);
    expect(netEvents[0]).toBe(allEvents[0]);
    expect(netEvents[1]).toBe(allEvents[1]);
    expect(netEvents.map(({topic}) => topic)).toEqual(['net.ip_changed', 'net.ip_changed']);
    expect(netEvents.map(({payload}) => payload)).toEqual([
      {
        interface: 'ppp0',
        systemName: 'ppp0',
        address: '192.0.2.1',
        mask: '255.255.255.0',
        link: 'up',
        connected: true,
      },
      {
        interface: 'ppp0',
        systemName: 'ppp0',
        address: '192.0.2.1',
        mask: '255.255.255.0',
        link: 'up',
        connected: true,
      },
    ]);
  });

  it('completes select$ and resync$ when the lifetime ends', () => {
    const sockets: FakeWebSocket[] = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
    const lifetime = createPluginLifetime();
    const facade = manager.createFacade('instance-1', 'demo', ['events:*'], lifetime);
    const eventComplete = vi.fn();
    const resyncComplete = vi.fn();

    facade.select$('*').subscribe({complete: eventComplete});
    facade.resync$.subscribe({complete: resyncComplete});
    lifetime.end();

    expect(eventComplete).toHaveBeenCalledOnce();
    expect(resyncComplete).toHaveBeenCalledOnce();
    expect(sockets[0]?.readyState).toBe(3);
  });

  it('preserves live registrations through cursor expiry and isolates subscriber errors', () => {
    const sockets: FakeWebSocket[] = [];
    const reconnects: Array<() => void> = [];
    const diagnostic = vi.fn();
    const manager = new EventStreamManager({
      diagnostic,
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
      setTimeout: ((handler: () => void) => {
        reconnects.push(handler);

        return reconnects.length as unknown as ReturnType<typeof globalThis.setTimeout>;
      }) as typeof globalThis.setTimeout,
      clearTimeout: (() => undefined) as typeof globalThis.clearTimeout,
    });
    const subscriberError = vi.fn();
    const healthy = vi.fn<(event: MndwEvent) => void>();
    const resync = vi.fn();
    const netFacade = manager.createFacade('instance-net', 'net-plugin', ['events:net'], createPluginLifetime());
    const facade = manager.createFacade('instance-1', 'demo', ['events:plugin'], createPluginLifetime());

    netFacade.select$('net').subscribe();
    facade.select$('plugin').pipe(map(() => {
      throw new Error('subscriber pipeline failed');
    }))
      .subscribe({error: subscriberError});
    facade.select$('plugin').subscribe(healthy);
    facade.resync$.subscribe(resync);
    sockets[0]?.open();
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'net.ip_changed')});
    sockets[0]?.close();
    reconnects[0]?.();
    sockets[1]?.open();
    sockets[1]?.receive(cursorExpiredError);
    sockets[1]?.receive({type: 'event', event: event('01J5KZ00000000000000000001', 'plugin.started')});

    expect(healthy).toHaveBeenCalledTimes(1);
    expect(subscriberError).toHaveBeenCalledOnce();
    expect(resync).toHaveBeenCalledTimes(1);
    expect(diagnostic).toHaveBeenCalled();
  });

  describe('history', () => {
    const historyManager = () => {
      const sockets: FakeWebSocket[] = [];
      const reconnects: Array<() => void> = [];
      const manager = new EventStreamManager({
        WebSocket: class extends FakeWebSocket {
          constructor() {
            super();
            sockets.push(this);
          }
        } as unknown as typeof WebSocket,
        setTimeout: ((handler: () => void) => {
          reconnects.push(handler);

          return reconnects.length as unknown as ReturnType<typeof globalThis.setTimeout>;
        }) as typeof globalThis.setTimeout,
        clearTimeout: (() => undefined) as typeof globalThis.clearTimeout,
      });
      const sent = (index: number): unknown[] =>
        (sockets[index]?.sent ?? []).map((message) => JSON.parse(message) as unknown);
      const facade = (name: string, capabilities: readonly string[]) =>
        manager.createFacade(`instance-${name}`, name, capabilities, createPluginLifetime());
      const listen = (
        name: string,
        capabilities: readonly string[],
        topics: string,
        handler: (event: MndwEvent) => void,
        options?: EventSelectOptions,
      ): Subscription => {
        const events$ = facade(name, capabilities).select$(topics, options);

        return events$.subscribe(handler);
      };
      const ids = (handler: {mock: {calls: Array<[MndwEvent]>}}): string[] =>
        handler.mock.calls.map(([received]) => received.id);

      return {manager, sockets, reconnects, sent, facade, listen, ids};
    };

    it('gives history only to the asking subscription, also across a reconnect', () => {
      const {sockets, reconnects, sent, listen, ids} = historyManager();
      const asker = vi.fn<(event: MndwEvent) => void>();
      const watcher = vi.fn<(event: MndwEvent) => void>();

      listen('asker', ['events:net'], 'net', asker, {replay: 2});
      listen('watcher', ['events:net'], 'net', watcher);
      sockets[0]?.open();

      expect(sent(0)).toEqual([
        {type: 'subscribe', topics: ['net']},
        {type: 'history', id: 1, topics: ['net'], last: 2},
      ]);

      // The live event is newer than the history it overtakes; it must stay the catch-up cursor.
      sockets[0]?.receive({type: 'hello', ringSize: 1024});
      sockets[0]?.receive({type: 'event', event: event(eventId(2), 'net.ip_changed')});
      sockets[0]?.receive({
        type: 'history',
        id: 1,
        events: [event(eventId(0), 'net.ip_changed'), event(eventId(1), 'net.ip_changed')],
      });

      expect(ids(asker)).toEqual([eventId(0), eventId(1), eventId(2)]);
      expect(ids(watcher)).toEqual([eventId(2)]);

      // The catch-up cursor is the last live event; history never moved it, so nothing old is replayed.
      sockets[0]?.close();
      reconnects[0]?.();
      sockets[1]?.open();

      expect(sent(1)).toEqual([{type: 'subscribe', topics: ['net']}, {type: 'replay', after: eventId(2)}]);

      sockets[1]?.receive({type: 'replay', events: [], hasMore: false});

      expect(sent(1)).toHaveLength(2);
      expect(ids(watcher)).toEqual([eventId(2)]);
    });

    it('delivers history, then the live events it does not repeat, with no hole or duplicate', () => {
      const {sockets, listen, ids} = historyManager();
      const handler = vi.fn<(event: MndwEvent) => void>();

      listen('asker', ['events:net'], 'net', handler, {replay: 3});
      sockets[0]?.open();
      sockets[0]?.receive({type: 'event', event: event(eventId(3), 'net.ip_changed')});
      sockets[0]?.receive({type: 'event', event: event(eventId(4), 'net.ip_changed')});

      expect(handler).not.toHaveBeenCalled();

      sockets[0]?.receive({
        type: 'history',
        id: 1,
        events: [eventId(1), eventId(2), eventId(3)].map((id) => event(id, 'net.ip_changed')),
      });
      sockets[0]?.receive({type: 'event', event: event(eventId(5), 'net.ip_changed')});

      expect(ids(handler)).toEqual([eventId(1), eventId(2), eventId(3), eventId(4), eventId(5)]);
    });

    it('answers several requests in flight by their ids', () => {
      const {sockets, sent, listen, ids} = historyManager();
      const first = vi.fn<(event: MndwEvent) => void>();
      const second = vi.fn<(event: MndwEvent) => void>();

      listen('first', ['events:net'], 'net', first, {replay: 1});
      sockets[0]?.open();
      listen('second', ['events:net'], 'net', second, {replay: 5});

      // Each request goes out once, when its subscription starts.
      expect(sent(0).slice(1)).toEqual([
        {type: 'history', id: 1, topics: ['net'], last: 1},
        {type: 'history', id: 2, topics: ['net'], last: 5},
      ]);

      sockets[0]?.receive({
        type: 'history',
        id: 2,
        events: [eventId(0), eventId(1)].map((id) => event(id, 'net.ip_changed')),
      });

      expect(ids(first)).toEqual([]);
      expect(ids(second)).toEqual([eventId(0), eventId(1)]);

      sockets[0]?.receive({type: 'history', id: 1, events: [event(eventId(1), 'net.ip_changed')]});

      expect(ids(first)).toEqual([eventId(1)]);
    });

    it('ignores the answer of a subscription that left while its request was outstanding', () => {
      const {sockets, listen, ids} = historyManager();
      const left = vi.fn<(event: MndwEvent) => void>();
      const stays = vi.fn<(event: MndwEvent) => void>();
      const asking = listen('left', ['events:net'], 'net', left, {replay: 1});

      listen('stays', ['events:net'], 'net', stays, {replay: 1});
      sockets[0]?.open();
      asking.unsubscribe();
      sockets[0]?.receive({type: 'history', id: 1, events: [event(eventId(0), 'net.ip_changed')]});
      sockets[0]?.receive({type: 'history', id: 2, events: [event(eventId(1), 'net.ip_changed')]});

      expect(left).not.toHaveBeenCalled();
      expect(ids(stays)).toEqual([eventId(1)]);
    });

    it('asks for each subscription its own granted topics and delivers nothing outside them', () => {
      const {sockets, sent, listen, ids} = historyManager();
      const narrow = vi.fn<(event: MndwEvent) => void>();
      const wide = vi.fn<(event: MndwEvent) => void>();

      listen('narrow', ['events:net'], '*', narrow, {replay: 5});
      listen('wide', ['events:*'], '*', wide, {replay: 5});
      sockets[0]?.open();

      expect(sent(0).slice(1)).toEqual([
        {type: 'history', id: 1, topics: ['net'], last: 5},
        {type: 'history', id: 2, topics: ['*'], last: 5},
      ]);

      // The daemon serves the socket's union filter; a stray topic still never reaches the narrow plugin.
      const answer = [event(eventId(0), 'net.ip_changed'), event(eventId(1), 'plugin.started')];

      sockets[0]?.receive({type: 'history', id: 1, events: answer});
      sockets[0]?.receive({type: 'history', id: 2, events: answer});

      expect(ids(narrow)).toEqual([eventId(0)]);
      expect(ids(wide)).toEqual([eventId(0), eventId(1)]);
    });

    it('sends an unanswered request again after a reconnect, behind the catch-up', () => {
      const {sockets, reconnects, sent, listen, ids} = historyManager();
      const handler = vi.fn<(event: MndwEvent) => void>();

      listen('asker', ['events:net'], 'net', handler, {replay: 2});
      sockets[0]?.open();
      sockets[0]?.receive({type: 'event', event: event(eventId(1), 'net.ip_changed')});
      sockets[0]?.close();
      reconnects[0]?.();
      sockets[1]?.open();

      // The request waits for the catch-up: its events would otherwise repeat what the answer delivers.
      expect(sent(1)).toEqual([{type: 'subscribe', topics: ['net']}, {type: 'replay', after: eventId(1)}]);

      listen('late', ['events:net'], 'net', () => undefined, {replay: 1});

      expect(sent(1)).toHaveLength(2);

      sockets[1]?.receive({type: 'replay', events: [event(eventId(2), 'net.ip_changed')], hasMore: false});

      expect(sent(1)[2]).toEqual({type: 'history', id: 1, topics: ['net'], last: 2});

      // The answer is shorter than what the subscription already holds: the held older event still comes first.
      sockets[1]?.receive({type: 'history', id: 1, events: [event(eventId(2), 'net.ip_changed')]});

      expect(ids(handler)).toEqual([eventId(1), eventId(2)]);
      expect(sent(1)[3]).toEqual({type: 'history', id: 2, topics: ['net'], last: 1});
    });

    it('goes live-only when the daemon does not know history or rejects the request', () => {
      const {sockets, listen, ids} = historyManager();
      const old = vi.fn<(event: MndwEvent) => void>();
      const rejected = vi.fn<(event: MndwEvent) => void>();
      const unsupported = (): void =>
        sockets[0]?.receive({type: 'error', code: 'bad_request', message: 'unsupported message type "history"'});

      listen('old', ['events:net'], 'net', old, {replay: 1});
      sockets[0]?.open();
      sockets[0]?.receive({type: 'event', event: event(eventId(0), 'net.ip_changed')});

      expect(ids(old)).toEqual([]);

      unsupported();

      expect(ids(old)).toEqual([eventId(0)]);

      sockets[0]?.receive({type: 'event', event: event(eventId(1), 'net.ip_changed')});

      expect(ids(old)).toEqual([eventId(0), eventId(1)]);

      listen('rejected', ['events:net'], 'net', rejected, {replay: 1});
      sockets[0]?.receive({type: 'event', event: event(eventId(2), 'net.ip_changed')});
      sockets[0]?.receive({type: 'error', id: 2, code: 'bad_request', message: 'history failed'});

      expect(ids(rejected)).toEqual([eventId(2)]);
    });

    it('stops holding live events when the answer is far too late', () => {
      const {sockets, listen, ids} = historyManager();
      const handler = vi.fn<(event: MndwEvent) => void>();

      listen('asker', ['events:net'], 'net', handler, {replay: 1});
      sockets[0]?.open();

      for (let index = 0; index <= 1_024; index++) {
        sockets[0]?.receive({type: 'event', event: event(eventId(index), 'net.ip_changed')});
      }

      expect(ids(handler)).toHaveLength(1_025);
      expect(ids(handler)[0]).toBe(eventId(0));
    });

    it('asks for no history on the first connection and lets plugins resync after a reconnect without a cursor', () => {
      const {sockets, reconnects, facade} = historyManager();
      const resync = vi.fn();
      const stream = facade('plugin', ['events:net']);

      stream.select$('net').subscribe();
      stream.resync$.subscribe(resync);
      sockets[0]?.open();
      sockets[0]?.receive({type: 'hello', ringSize: 1024});

      expect(resync).not.toHaveBeenCalled();

      sockets[0]?.close();
      reconnects[0]?.();
      sockets[1]?.open();

      // Events published while the tab was away are unrecoverable without a cursor; the plugin refreshes once the
      // daemon has accepted the subscription.
      expect(resync).not.toHaveBeenCalled();

      sockets[1]?.receive({type: 'hello', ringSize: 1024});

      expect(resync).toHaveBeenCalledTimes(1);
    });

    it('asks again for history and moves the cursor on when the restarted daemon does not know the cursor', () => {
      const {sockets, reconnects, sent, facade, ids} = historyManager();
      const handler = vi.fn<(event: MndwEvent) => void>();
      const resync = vi.fn();
      const stream = facade('asker', ['events:net']);

      stream.select$('net', {replay: 2}).subscribe(handler);
      stream.resync$.subscribe(resync);
      sockets[0]?.open();
      sockets[0]?.receive({type: 'event', event: event(eventId(5), 'net.ip_changed')});
      sockets[0]?.close();
      reconnects[0]?.();
      sockets[1]?.open();

      expect(sent(1)).toEqual([{type: 'subscribe', topics: ['net']}, {type: 'replay', after: eventId(5)}]);

      sockets[1]?.receive(cursorExpiredError);

      expect(resync).toHaveBeenCalledTimes(1);
      expect(sent(1)[2]).toEqual({type: 'history', id: 1, topics: ['net'], last: 2});

      sockets[1]?.receive({type: 'history', id: 1, events: [event(eventId(8), 'net.ip_changed')]});
      sockets[1]?.receive({type: 'event', event: event(eventId(9), 'net.ip_changed')});

      expect(ids(handler)).toEqual([eventId(5), eventId(8), eventId(9)]);

      sockets[1]?.close();
      reconnects[1]?.();
      sockets[2]?.open();

      expect(sent(2)[1]).toEqual({type: 'replay', after: eventId(9)});
    });
  });

  describe('reconnect', () => {
    it('backs off up to the maximum, and a connection the daemon answered starts the delay over', () => {
      const {sockets, delays, reconnects} = limitedManager();

      for (let index = 0; index < 7; index++) {
        sockets[index]?.closeWith(1006);
        reconnects[index]?.();
      }

      expect(delays).toEqual([500, 1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);

      sockets[7]?.open();
      sockets[7]?.receive({type: 'hello', ringSize: 1024});
      sockets[7]?.closeWith(1006);

      expect(delays.at(-1)).toBe(500);
    });

    it('keeps one waiting reconnect when the same socket closes twice or a subscription arrives', () => {
      const {manager, sockets, delays, reconnects} = limitedManager();

      const other = manager.createFacade('instance-2', 'other', ['events:plugin'], createPluginLifetime());

      sockets[0]?.closeWith(1006);
      sockets[0]?.closeWith(1006);
      other.select$('plugin').subscribe();

      expect(delays).toEqual([500]);
      expect(sockets).toHaveLength(1);

      reconnects[0]?.();

      expect(sockets).toHaveLength(2);
    });

    it('stops retrying once the last subscriber leaves, as on sign-out after the session ended', () => {
      const {manager, sockets, delays, cleared, states} = limitedManager();

      const other = manager.createFacade('instance-2', 'other', ['events:plugin'], createPluginLifetime());

      other.select$('plugin').subscribe();
      sockets[0]?.open();
      sockets[0]?.closeWith(4101, 'SESSION_ENDED');

      // A socket closed for an ended session is retried like any other drop: the host signs out on the next
      // 401, which ends every facade.
      expect(delays).toEqual([500]);

      manager.disposeFacade('instance-1');

      expect(cleared).toEqual([]);

      manager.disposeFacade('instance-2');

      expect(cleared).toEqual([1]);
      expect(sockets).toHaveLength(1);
      expect(states).toEqual([]);

      // The next stream starts with a short delay again, and nothing was left waiting.
      const again = manager.createFacade('instance-3', 'again', ['events:net'], createPluginLifetime());

      again.select$('net').subscribe();

      expect(sockets).toHaveLength(2);

      sockets[1]?.closeWith(1006);

      expect(delays).toEqual([500, 500]);
    });
  });

  describe('browser timers', () => {
    const manager = (sockets: FakeWebSocket[]) => {
      const socketFactory = class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      };

      return new EventStreamManager({WebSocket: socketFactory as unknown as typeof WebSocket});
    };

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('schedules the reconnect with the global setTimeout, called without a receiver', () => {
      const timers = installBrowserTimers({setTimeout: true, clearTimeout: false});
      const sockets: FakeWebSocket[] = [];

      const facade = manager(sockets).createFacade('instance-1', 'demo', ['events:net'], createPluginLifetime());

      facade.select$('net').subscribe();
      sockets[0]?.open();
      sockets[0]?.closeWith(1006);

      expect(timers.pending.size).toBe(1);

      [...timers.pending.values()][0]?.();

      expect(sockets).toHaveLength(2);
    });

    it('cancels the waiting reconnect with the global clearTimeout, called without a receiver', () => {
      const timers = installBrowserTimers({setTimeout: false, clearTimeout: true});
      const sockets: FakeWebSocket[] = [];
      const events = manager(sockets);

      const facade = events.createFacade('instance-1', 'demo', ['events:net'], createPluginLifetime());

      facade.select$('net').subscribe();
      sockets[0]?.open();
      sockets[0]?.closeWith(1006);
      events.disposeFacade('instance-1');

      expect(timers.cleared).toEqual([1]);
      expect(timers.pending.size).toBe(0);
    });
  });

  describe('subscriber limit', () => {
    it('reports live updates unavailable and retries with a growing delay until a slot frees', () => {
      const {manager, sockets, delays, reconnects, states} = limitedManager();

      sockets[0]?.open();
      sockets[0]?.closeWith(4100, 'SUBSCRIBER_LIMIT');

      expect(manager.isLiveUpdatesUnavailable()).toBe(true);
      expect(states).toEqual([true]);

      reconnects[0]?.();
      sockets[1]?.open();
      sockets[1]?.closeWith(4100, 'SUBSCRIBER_LIMIT');

      // Opening the socket is not recovery, so the delay keeps growing.
      expect(delays).toEqual([2_000, 4_000]);
      expect(states).toEqual([true]);

      reconnects[1]?.();
      sockets[2]?.open();
      sockets[2]?.receive({type: 'hello', ringSize: 1024});

      expect(manager.isLiveUpdatesUnavailable()).toBe(false);
      expect(states).toEqual([true, false]);

      // A healthy connection starts the backoff over: the earlier refusals do not slow the next retry.
      sockets[2]?.closeWith(1006);

      expect(delays).toEqual([2_000, 4_000, 500]);
    });

    it('does not report an ordinary disconnect as unavailable', () => {
      const {manager, sockets, delays} = limitedManager();

      sockets[0]?.open();
      sockets[0]?.closeWith(1006);

      expect(manager.isLiveUpdatesUnavailable()).toBe(false);
      expect(delays).toEqual([500]);
    });

    it('clears the state when the last subscriber leaves', () => {
      const {manager, sockets, states} = limitedManager();

      sockets[0]?.closeWith(4100, 'SUBSCRIBER_LIMIT');
      manager.disposeFacade('instance-1');

      expect(manager.isLiveUpdatesUnavailable()).toBe(false);
      expect(states).toEqual([true, false]);
    });
  });
});
