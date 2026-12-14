import type {MndwEvent} from '@mndw/sdk';
import {eventSchema} from '@mndw/sdk-internal';
import {map} from 'rxjs';
import {describe, expect, it, vi} from 'vitest';
import {createPluginLifetime} from '../runtime/plugin-lifetime.js';
import {FakeWebSocket} from '../testing/fake-web-socket.js';
import {EventStreamManager} from './event-stream.service.js';

const event = (id: string, topic: string) => ({
  id,
  ts: 1725552000123,
  topic,
  source: topic === 'net.dns_changed' || topic === 'wifi.client_join' ? 'log' : 'internal',
  payload: topic === 'plugin.started'
    ? {name: 'demo'}
    : topic === 'wifi.client_join'
    ? {mac: '00:11:22:33:44:55', band: '5g', ssid: 'ssid', iface: 'wlan0'}
    : {resolvers: ['1.1.1.1']},
});

const limitedManager = () => {
  const sockets: FakeWebSocket[] = [];
  const delays: number[] = [];
  const reconnects: Array<() => void> = [];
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
    clearTimeout: (() => undefined) as typeof globalThis.clearTimeout,
    random: () => 0.5,
  });
  const states: boolean[] = [];

  manager.subscribeLiveUpdatesUnavailable((unavailable) => states.push(unavailable));

  const facade = manager.createFacade('instance-1', 'demo', ['events:net'], createPluginLifetime());

  facade.select$('net').subscribe();

  return {manager, sockets, delays, reconnects, states};
};

describe('EventStreamManager', () => {
  it('select$ delivers matching events and unregisters on unsubscribe', () => {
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

    expect(eventSchema.safeParse(event('01J5KZ00000000000000000000', 'net.dns_changed')).success).toBe(true);
    sockets[0]?.open();

    expect(JSON.parse(sockets[0]?.sent[0] ?? '{}')).toEqual({type: 'subscribe', topics: ['net']});
    expect(JSON.parse(sockets[0]?.sent[1] ?? '{}')).toEqual({type: 'replay', after: '', limit: 100});

    sockets[0]?.receive({type: 'replay', events: [], hasMore: false});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'net.dns_changed')});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000001', 'wifi.client_join')});

    expect(handler).toHaveBeenCalledTimes(1);

    const firstCall = handler.mock.calls[0]?.[0] as {topic?: string} | undefined;

    expect(firstCall?.topic).toBe('net.dns_changed');

    subscription?.unsubscribe();
    expect(sockets[0]?.readyState).toBe(3);
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000002', 'net.dns_changed')});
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

    facade.select$('net.dns_changed').subscribe(handler);
    sockets[0]?.open();

    expect(JSON.parse(sockets[0]?.sent[0] ?? '{}')).toEqual({type: 'subscribe', topics: ['net.dns_changed']});
    sockets[0]?.receive({type: 'replay', events: [], hasMore: false});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'net.dns_changed')});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000001', 'wifi.client_join')});

    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]?.topic).toBe('net.dns_changed');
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
      request: 'net.dns_changed',
      topics: ['net.dns_changed'],
    },
    {
      name: 'comma lists and multiple grants and requests narrow together',
      capabilities: ['events:wan,plugin', 'events:net'],
      request: 'plugin,net.dns_changed,wan.connected',
      topics: ['net.dns_changed', 'plugin', 'wan.connected'],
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

  it('drains replay pages, deduplicates overlap, and calls resync after buffered live events', () => {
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
    const resync = vi.fn();
    const facade = manager.createFacade('instance-1', 'demo', ['events:*'], createPluginLifetime());

    facade.select$('*').subscribe(handler);
    facade.resync$.subscribe(resync);
    sockets[0]?.open();
    sockets[0]?.receive({type: 'replay', events: [event('01J5KZ00000000000000000000', 'plugin.started')],
      hasMore: true});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000002', 'plugin.started')});
    sockets[0]?.receive({type: 'replay', events: [event('01J5KZ00000000000000000001', 'plugin.started')],
      hasMore: false});

    expect(handler).toHaveBeenCalledTimes(3);
    expect(resync).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sockets[0]?.sent[2] ?? '{}')).toEqual({
      type: 'replay',
      after: '01J5KZ00000000000000000000',
      limit: 100,
    });
  });

  it('subscribes immediately during replay and deduplicates replay/live overlap for new topics', () => {
    const sockets: FakeWebSocket[] = [];
    const manager = new EventStreamManager({
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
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

    pluginFacade.select$('plugin').subscribe(pluginHandler);

    expect(JSON.parse(sockets[0]?.sent[2] ?? '{}')).toEqual({type: 'subscribe', topics: ['net', 'plugin']});

    const netEvent = event('01J5KZ00000000000000000000', 'net.dns_changed');
    const pluginEvent = event('01J5KZ00000000000000000001', 'plugin.started');

    sockets[0]?.receive({type: 'replay', events: [netEvent], hasMore: true});
    sockets[0]?.receive({type: 'event', event: pluginEvent});
    sockets[0]?.receive({type: 'replay', events: [pluginEvent], hasMore: false});

    expect(netHandler).toHaveBeenCalledTimes(1);
    expect(pluginHandler).toHaveBeenCalledTimes(1);
    expect(pluginHandler.mock.calls[0]?.[0]?.id).toBe(pluginEvent.id);

    const nextPluginEvent = event('01J5KZ00000000000000000002', 'plugin.started');

    sockets[0]?.receive({type: 'event', event: nextPluginEvent});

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
      {type: 'replay', after: '', limit: 100},
    ]);

    second?.unsubscribe();
  });

  it('reopens after unsubscribe-to-empty during replay and resumes from last delivered event', () => {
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

    const deliveredEvent = event('01J5KZ00000000000000000000', 'net.dns_changed');
    const bufferedEvent = event('01J5KZ00000000000000000001', 'net.dns_changed');

    sockets[0]?.receive({type: 'replay', events: [deliveredEvent], hasMore: true});
    sockets[0]?.receive({type: 'event', event: bufferedEvent});
    subscription?.unsubscribe();

    expect(sockets[0]?.readyState).toBe(3);
    expect(reconnects).toHaveLength(0);
    expect(handler).toHaveBeenCalledOnce();

    facade.select$('net').subscribe(handler);

    expect(sockets).toHaveLength(2);

    sockets[1]?.open();

    expect(JSON.parse(sockets[1]?.sent[0] ?? '{}')).toEqual({type: 'subscribe', topics: ['net']});
    expect(JSON.parse(sockets[1]?.sent[1] ?? '{}')).toEqual({
      type: 'replay',
      after: deliveredEvent.id,
      limit: 100,
    });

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
    pluginFacade.select$('plugin').subscribe(handler);
    sockets[0]?.receive({type: 'error', code: 'CURSOR_EXPIRED', message: 'expired'});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'plugin.started')});

    expect(handler).toHaveBeenCalledOnce();
    expect(JSON.parse(sockets[0]?.sent[2] ?? '{}')).toEqual({type: 'subscribe', topics: ['net', 'plugin']});

    sockets[0]?.close();
    reconnects[0]?.();
    sockets[1]?.open();

    expect(JSON.parse(sockets[1]?.sent[0] ?? '{}')).toEqual({type: 'subscribe', topics: ['net', 'plugin']});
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

    const firstEvent = event('01J5KZ00000000000000000000', 'net.dns_changed');
    const secondEvent = event('01J5KZ00000000000000000001', 'net.dns_changed');

    sockets[0]?.receive({type: 'event', event: firstEvent});
    sockets[0]?.receive({type: 'event', event: secondEvent});

    expect(mutationErrors).toHaveLength(6);
    expect(mutationErrors.every((error) => error instanceof TypeError)).toBe(true);
    expect(netEvents).toHaveLength(2);
    expect(netEvents[0]).toBe(allEvents[0]);
    expect(netEvents[1]).toBe(allEvents[1]);
    expect(netEvents.map(({topic}) => topic)).toEqual(['net.dns_changed', 'net.dns_changed']);
    expect(netEvents.map(({payload}) => payload)).toEqual([
      {resolvers: ['1.1.1.1']},
      {resolvers: ['1.1.1.1']},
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
    const diagnostic = vi.fn();
    const manager = new EventStreamManager({
      diagnostic,
      WebSocket: class extends FakeWebSocket {
        constructor() {
          super();
          sockets.push(this);
        }
      } as unknown as typeof WebSocket,
    });
    const subscriberError = vi.fn();
    const healthy = vi.fn<(event: MndwEvent) => void>();
    const resync = vi.fn();
    const facade = manager.createFacade('instance-1', 'demo', ['events:plugin'], createPluginLifetime());

    facade.select$('plugin').pipe(map(() => {
      throw new Error('subscriber pipeline failed');
    }))
      .subscribe({error: subscriberError});
    facade.select$('plugin').subscribe(healthy);
    facade.resync$.subscribe(resync);
    sockets[0]?.open();
    sockets[0]?.receive({type: 'error', code: 'CURSOR_EXPIRED', message: 'expired'});
    sockets[0]?.receive({type: 'event', event: event('01J5KZ00000000000000000000', 'plugin.started')});

    expect(healthy).toHaveBeenCalledTimes(1);
    expect(subscriberError).toHaveBeenCalledOnce();
    expect(resync).toHaveBeenCalledTimes(1);
    expect(diagnostic).toHaveBeenCalled();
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
      sockets[2]?.receive({type: 'replay', events: [], hasMore: false});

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
