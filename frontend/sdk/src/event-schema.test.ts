import {readFileSync, readdirSync} from 'node:fs';
import {z} from 'zod';
import {describe, expect, it} from 'vitest';

import {eventCapabilitySchema} from './capability-schema.js';
import {MaxEventPayloadBytes, type MndwEvent, createEventSchemaDocument, eventSchema} from './event-schema.js';

const checkReadonlyEventType = (topicEvent: MndwEvent, payloadEvent: MndwEvent): void => {
  // @ts-expect-error SDK events must not allow topic mutation.
  topicEvent.topic = 'plugin.started';

  if (payloadEvent.topic === 'net.dns_changed') {
    // @ts-expect-error SDK events must not allow nested payload mutation.
    payloadEvent.payload.resolvers[0] = '9.9.9.9';
  }
};

void checkReadonlyEventType;

const validEvent = (topic: string, source: MndwEvent['source'], payload: Record<string, unknown>): MndwEvent => {
  return {
    id: '01J5KZ00000000000000000000',
    ts: 1725552000123,
    topic,
    source,
    payload,
  } as MndwEvent;
};

const readEventFixtures = (kind: 'valid' | 'invalid'): unknown[] => {
  return readdirSync(new URL(`../fixtures/events/${kind}/`, import.meta.url))
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map((file) => {
      return JSON.parse(
        readFileSync(new URL(`../fixtures/events/${kind}/${file}`, import.meta.url), 'utf8'),
      ) as unknown;
    });
};

const eventFixtureTopics = (kind: 'valid' | 'invalid'): Set<string> => {
  return new Set(
    readEventFixtures(kind).map((fixture) => {
      return (fixture as {topic?: string}).topic ?? '';
    }),
  );
};

describe('event contract', () => {
  it('accepts every v1 topic with its documented payload', () => {
    const fixtures = readEventFixtures('valid');
    const topics = eventFixtureTopics('valid');

    expect(fixtures).toHaveLength(50);
    expect(topics.size).toBe(36);

    for (const fixture of fixtures) {
      expect(eventSchema.parse(fixture)).toEqual(fixture);
    }
  });

  it('accepts Wi-Fi client events without an interface', () => {
    const join = validEvent('wifi.client_join', 'log', {mac: 'aa:bb:cc:dd:ee:ff'});
    const leave = validEvent('wifi.client_leave', 'log', {mac: 'aa:bb:cc:dd:ee:ff'});

    expect(eventSchema.parse(join)).toEqual(join);
    expect(eventSchema.parse(leave)).toEqual(leave);
  });

  it('allows clock sync without an offset', () => {
    expect(eventSchema.parse(validEvent('clock.synced', 'hook', {}))).toEqual(
      validEvent('clock.synced', 'hook', {}),
    );
  });

  it('accepts only optional device facts for daemon start events', () => {
    const daemonStart = {version: '2.0.0'};
    const withDeviceFacts = {...daemonStart, device_uptime_ms: 3_600_000, device_rebooted: true};

    expect(eventSchema.parse(validEvent('daemon.started', 'internal', daemonStart))).toEqual(
      validEvent('daemon.started', 'internal', daemonStart),
    );
    expect(eventSchema.parse(validEvent('daemon.started', 'internal', withDeviceFacts))).toEqual(
      validEvent('daemon.started', 'internal', withDeviceFacts),
    );
    expect(() => eventSchema.parse(validEvent('daemon.started', 'internal', {...daemonStart, uptime_ms: 12})))
      .toThrow();
    expect(() => eventSchema.parse(validEvent('daemon.started', 'internal', {...daemonStart, device_uptime_ms: -1})))
      .toThrow();
  });

  it('requires an error only for terminal plugin failures and closes the reason list', () => {
    const failed = validEvent('plugin.stopped', 'internal', {name: 'demo', reason: 'failed', error: 'exit status 1'});

    expect(eventSchema.parse(failed)).toEqual(failed);
    expect(() => eventSchema.parse(validEvent('plugin.stopped', 'internal', {name: 'demo', reason: 'failed'})))
      .toThrow();
    expect(() => eventSchema.parse(validEvent('plugin.stopped', 'internal', {name: 'demo', reason: 'crashed'})))
      .toThrow();
  });

  it('requires interface identifiers for IP change events', () => {
    const payload = {
      interface: 'WifiMaster0/WifiStation0',
      systemName: 'apcli0',
      address: '192.0.2.18',
      mask: '255.255.255.0',
      link: 'up',
      connected: true,
    };

    expect(eventSchema.parse(validEvent('net.ip_changed', 'hook', payload))).toMatchObject({payload});

    const invalidPayloads: Record<string, unknown>[] = [
      {
        ...payload,
        interface: '',
      },
      {
        ...payload,
        systemName: '',
      },
      {
        systemName: payload.systemName,
        address: payload.address,
        mask: payload.mask,
        link: payload.link,
        connected: payload.connected,
      },
      {
        interface: payload.interface,
        address: payload.address,
        mask: payload.mask,
        link: payload.link,
        connected: payload.connected,
      },
    ];

    for (const invalidPayload of invalidPayloads) {
      expect(() => eventSchema.parse(validEvent('net.ip_changed', 'hook', invalidPayload))).toThrow();
    }
  });

  it('accepts telemetry gathering changes and rejects invalid sources or payloads', () => {
    const event = validEvent('telemetry.gathering_changed', 'internal', {enabled: false});

    expect(eventSchema.parse(event)).toEqual(event);
    expect(() => eventSchema.parse({...event, payload: {enabled: false, extra: true}})).toThrow();
    expect(() => eventSchema.parse({...event, source: 'hook'})).toThrow();
  });

  it('rejects malformed envelopes and payloads', () => {
    expect(() => eventSchema.parse({...validEvent('wan.connected', 'hook', {}), id: 'bad'})).toThrow();
    expect(() =>
      eventSchema.parse(validEvent(
        'wan.connected',
        'internal',
        {
          interface: 'ppp0',
          address: '192.0.2.1',
          mask: '255.255.255.0',
          gateway: '192.0.2.254',
        },
      ))
    ).toThrow();
    expect(() =>
      eventSchema.parse(validEvent(
        'wan.connected',
        'hook',
        {
          interface: 'ppp0',
          address: '192.0.2.1',
          mask: '255.255.255.0',
          gateway: '192.0.2.254',
          extra: true,
        },
      ))
    ).toThrow();
  });

  it('takes extender events from the internal tracker, requires the MAC, and rejects log sources', () => {
    const wired = validEvent(
      'mws.extender_connected',
      'internal',
      {mac: 'aa:bb:cc:dd:ee:ff', link: 'wired', name: 'Hall'},
    );
    const internal = validEvent('mws.extender_disconnected', 'internal', {mac: 'aa:bb:cc:dd:ee:ff'});
    const payload = {mac: 'aa:bb:cc:dd:ee:ff', iface: 'WifiMaster1/Backhaul0'};

    expect(eventSchema.parse(wired)).toEqual(wired);
    expect(eventSchema.parse(internal)).toEqual(internal);
    expect(() => eventSchema.parse(validEvent('mws.extender_disconnected', 'log', {mac: payload.mac}))).toThrow();
    expect(() => eventSchema.parse(validEvent('mws.extender_connected', 'log', payload))).toThrow();
    expect(() => eventSchema.parse(validEvent('mws.extender_connected', 'internal', {...payload, extra: true})))
      .toThrow();
    expect(() => eventSchema.parse(validEvent('wifi.extender_join', 'log', payload))).toThrow();
    expect(() => eventSchema.parse(validEvent('wifi.extender_leave', 'log', payload))).toThrow();
  });

  it('validates event capabilities', () => {
    expect(eventCapabilitySchema.parse('events:mws')).toBe('events:mws');
    expect(eventCapabilitySchema.parse('events:*')).toBe('events:*');
    expect(eventCapabilitySchema.parse('events:wan,wifi,net')).toBe('events:wan,wifi,net');
    expect(() => eventCapabilitySchema.parse('events:WAN')).toThrow();
    expect(() => eventCapabilitySchema.parse('events:')).toThrow();
    expect(() => eventCapabilitySchema.parse('events:wan,')).toThrow();
  });

  it('generates a JSON Schema document from the runtime schema', () => {
    const document = createEventSchemaDocument();

    expect(document.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(document.title).toBe('mndw unified event');
    expect(JSON.stringify(document)).toContain('daemon.updated');
  });

  it('throws when the event schema contains an unrepresentable Zod type', () => {
    expect(() => createEventSchemaDocument(z.date())).toThrow();
  });

  it('rejects shared invalid fixtures and enforces the payload limit', () => {
    for (const fixture of readEventFixtures('invalid')) {
      expect(eventSchema.safeParse(fixture).success).toBe(false);
    }

    const oversized = JSON.parse(readFileSync(
      new URL('../fixtures/events/invalid/oversized-payload.json', import.meta.url),
      'utf8',
    )) as {payload: unknown};

    expect(new TextEncoder().encode(JSON.stringify(oversized.payload)).length).toBeGreaterThan(MaxEventPayloadBytes);
  });

  it('has a valid and invalid fixture for every new event topic', () => {
    const topics = [
      'wifi.client_move',
      'mws.session_up',
      'mws.session_down',
      'mws.extender_added',
      'mws.extender_removed',
      'port.link_up',
      'port.link_down',
    ];
    const validTopics = eventFixtureTopics('valid');
    const invalidTopics = eventFixtureTopics('invalid');

    for (const topic of topics) {
      expect(validTopics.has(topic), `valid fixture for ${topic}`).toBe(true);
      expect(invalidTopics.has(topic), `invalid fixture for ${topic}`).toBe(true);
    }
  });
});
