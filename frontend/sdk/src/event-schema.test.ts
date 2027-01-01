import {readFileSync, readdirSync} from 'node:fs';
import {z} from 'zod';
import {describe, expect, it} from 'vitest';

import {eventCapabilitySchema} from './capability-schema.js';
import {MaxEventPayloadBytes, type MndwEvent, createEventSchemaDocument, eventSchema} from './event-schema.js';

const checkReadonlyEventType = (topicEvent: MndwEvent, payloadEvent: MndwEvent): void => {
  // @ts-expect-error SDK events must not allow topic mutation.
  topicEvent.topic = 'plugin.started';

  if (payloadEvent.topic === 'net.ip_changed') {
    // @ts-expect-error SDK events must not allow nested payload mutation.
    payloadEvent.payload.address = '192.0.2.1';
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

    expect(fixtures).toHaveLength(62);
    expect(topics.size).toBe(39);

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

  it('accepts device events when optional captured details are absent', () => {
    const cases = [
      validEvent('wan.connected', 'hook', {interface: 'ppp0', address: '192.0.2.1'}),
      validEvent('wan.disconnected', 'hook', {}),
      validEvent('net.dhcp_lease', 'log', {mac: '02:00:00:00:00:42', ip: '192.0.2.42', action: 'add'}),
      validEvent('usb.attached', 'hook', {device: 'sda', port: 'usb1'}),
      validEvent('fs.mounted', 'hook', {directory: '/opt'}),
      validEvent('fs.unmounted', 'hook', {directory: '/opt'}),
    ];

    for (const event of cases) {
      expect(eventSchema.parse(event)).toEqual(event);
    }
  });

  it('keeps internet-checker payloads open and bounds a known restoration duration', () => {
    const lost = validEvent('wan.internet_lost', 'log', {status: '0x0000'});
    const restored = validEvent('wan.internet_restored', 'log', {down_ms: 120_000, probe: 'device'});

    expect(eventSchema.parse(lost)).toEqual(lost);
    expect(eventSchema.parse(restored)).toEqual(restored);
    expect(() => eventSchema.parse(validEvent('wan.internet_restored', 'log', {down_ms: -1}))).toThrow();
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
    expect(eventCapabilitySchema.parse('events:firmware')).toBe('events:firmware');
    expect(() => eventCapabilitySchema.parse('events:net.dns_changed')).toThrow();
    expect(() => eventCapabilitySchema.parse('events:WAN')).toThrow();
    expect(() => eventCapabilitySchema.parse('events:')).toThrow();
    expect(() => eventCapabilitySchema.parse('events:wan,')).toThrow();
  });

  it('counts notice text, labels, and translations as Unicode code points', () => {
    const validText = JSON.parse(readFileSync(
      new URL('../fixtures/events/valid/plugin-notice-max-text.json', import.meta.url),
      'utf8',
    )) as Extract<MndwEvent, {topic: 'plugin.notice'}>;
    const invalidText = JSON.parse(readFileSync(
      new URL('../fixtures/events/invalid/plugin-notice-text-too-long.json', import.meta.url),
      'utf8',
    )) as Extract<MndwEvent, {topic: 'plugin.notice'}>;
    const invalidTranslation = JSON.parse(readFileSync(
      new URL('../fixtures/events/invalid/plugin-notice-translation-too-long.json', import.meta.url),
      'utf8',
    )) as Extract<MndwEvent, {topic: 'plugin.notice'}>;

    expect([...validText.payload.label]).toHaveLength(160);
    expect([...validText.payload.text]).toHaveLength(240);
    expect(validText.payload.text).toBe(`${'я'.repeat(239)}🙂`);
    expect([...(validText.payload.texts?.en ?? '')]).toHaveLength(240);
    expect([...(validText.payload.texts?.ru ?? '')]).toHaveLength(240);
    expect(eventSchema.parse(validText)).toEqual(validText);

    expect([...invalidText.payload.text]).toHaveLength(241);
    expect(invalidText.payload.text).toBe(`${validText.payload.text}я`);
    expect(eventSchema.safeParse(invalidText).success).toBe(false);
    expect([...(invalidTranslation.payload.texts?.fr ?? '')]).toHaveLength(241);
    expect(eventSchema.safeParse(invalidTranslation).success).toBe(false);
  });

  it('accepts unknown lowercase language tags and rejects malformed tags', () => {
    const notice = validEvent(
      'plugin.notice',
      'internal',
      {
        plugin: 'device-backup',
        label: 'Device Backup',
        key: 'backup.failed',
        level: 'error',
        text: 'Backup failed',
        texts: {'fr': 'La sauvegarde a échoué', 'pt-br': 'Falha no backup'},
      },
    );

    expect(eventSchema.parse(notice)).toEqual(notice);

    for (const language of ['EN', 'en_US', 'e', 'en--us']) {
      const payload = {...notice.payload, texts: {[language]: 'Translation'}};

      expect(eventSchema.safeParse({...notice, payload}).success, `language ${language}`).toBe(false);
    }
  });

  it('requires daemon-owned plugin and label fields in the notice event', () => {
    const event = validEvent(
      'plugin.notice',
      'internal',
      {plugin: 'device-backup', label: 'Device Backup', key: 'backup.failed', level: 'error', text: 'Backup failed'},
    );

    expect(eventSchema.parse(event)).toEqual(event);
    expect(eventSchema.safeParse({...event, payload: {...event.payload, plugin: undefined}}).success).toBe(false);
    expect(eventSchema.safeParse({...event, payload: {...event.payload, label: ''}}).success).toBe(false);
    expect(eventSchema.safeParse({...event, payload: {...event.payload, label: 'x'.repeat(161)}}).success).toBe(false);
    expect(eventSchema.safeParse({...event, payload: {...event.payload, label: undefined}}).success).toBe(false);
    expect(eventSchema.safeParse({...event, payload: {...event.payload, extra: true}}).success).toBe(false);
  });

  it('rejects notice controls and bidi characters in every human-readable field', () => {
    const notice = (field: 'label' | 'text' | 'texts'): Extract<MndwEvent, {topic: 'plugin.notice'}> => {
      const payload: Record<string, unknown> = {
        plugin: 'device-backup',
        label: 'Device Backup',
        key: 'backup.failed',
        level: 'error',
        text: 'Backup failed',
      };

      if (field === 'texts') {
        payload.texts = {ru: 'Копия не сохранена'};
      }

      return validEvent('plugin.notice', 'internal', payload) as Extract<MndwEvent, {topic: 'plugin.notice'}>;
    };

    for (const value of ['\n', '\r', '\u0085', '\u2028', '\u202a', '\u202e', '\u2066', '\u2069']) {
      for (const field of ['label', 'text', 'texts'] as const) {
        const event = notice(field);
        const payload = {...event.payload};

        if (field === 'texts') {
          payload.texts = {ru: value};
        } else {
          payload[field] = value;
        }

        expect(eventSchema.safeParse({...event, payload}).success, `${field} ${JSON.stringify(value)}`).toBe(false);
      }
    }
  });

  it('accepts a notice at the 4 KiB payload boundary and rejects one byte over', () => {
    const largest = JSON.parse(readFileSync(
      new URL('../fixtures/events/valid/plugin-notice-max-payload.json', import.meta.url),
      'utf8',
    )) as Extract<MndwEvent, {topic: 'plugin.notice'}>;
    const oversized = JSON.parse(readFileSync(
      new URL('../fixtures/events/invalid/plugin-notice-payload-too-large.json', import.meta.url),
      'utf8',
    )) as Extract<MndwEvent, {topic: 'plugin.notice'}>;

    expect(new TextEncoder().encode(JSON.stringify(largest.payload)).length).toBe(MaxEventPayloadBytes);
    expect(eventSchema.parse(largest)).toEqual(largest);
    expect(new TextEncoder().encode(JSON.stringify(oversized.payload)).length).toBe(MaxEventPayloadBytes + 1);
    expect(eventSchema.safeParse(oversized).success).toBe(false);
  });

  it('keeps the largest mndw-language texts within the Go JSON payload limit', () => {
    const notice = JSON.parse(readFileSync(
      new URL('../fixtures/events/valid/plugin-notice-worst-case.json', import.meta.url),
      'utf8',
    )) as Extract<MndwEvent, {topic: 'plugin.notice'}>;
    const encodedBytes = new TextEncoder().encode(JSON.stringify(notice.payload)).length;

    expect([...notice.payload.label]).toHaveLength(160);
    expect(notice.payload.plugin).toHaveLength(255);
    expect(notice.payload.key).toHaveLength(64);
    expect([...notice.payload.text]).toHaveLength(240);
    expect([...(notice.payload.texts?.en ?? '')]).toHaveLength(240);
    expect([...(notice.payload.texts?.ru ?? '')]).toHaveLength(240);
    expect(encodedBytes).toBe(3926);
    expect(encodedBytes).toBeLessThan(MaxEventPayloadBytes);
    expect(eventSchema.parse(notice)).toEqual(notice);
  });

  it('counts Go JSON HTML escapes in the payload byte limit', () => {
    const notice = validEvent(
      'plugin.notice',
      'internal',
      {
        plugin: 'device-backup',
        label: '<'.repeat(160),
        key: 'backup.failed',
        level: 'error',
        text: '<'.repeat(240),
        texts: {en: '<'.repeat(240), ru: '<'.repeat(240)},
      },
    );

    expect(eventSchema.safeParse(notice).success).toBe(false);
  });

  it('pins the shared event socket error fixtures', () => {
    const notPermitted = JSON.parse(readFileSync(
      new URL('../fixtures/events/error.golden.json', import.meta.url),
      'utf8',
    )) as Record<string, unknown>;
    const limit = JSON.parse(readFileSync(
      new URL('../fixtures/events/error-publish-limit.golden.json', import.meta.url),
      'utf8',
    )) as Record<string, unknown>;
    const invalidMessage = JSON.parse(readFileSync(
      new URL('../fixtures/events/error-publish-invalid-message.golden.json', import.meta.url),
      'utf8',
    )) as Record<string, unknown>;
    const closed = JSON.parse(readFileSync(
      new URL('../fixtures/events/error-closed.golden.json', import.meta.url),
      'utf8',
    )) as Record<string, unknown>;
    const cursorExpired = JSON.parse(readFileSync(
      new URL('../fixtures/events/error-cursor-expired.golden.json', import.meta.url),
      'utf8',
    )) as Record<string, unknown>;

    expect(notPermitted).toEqual({type: 'error', code: 'not_permitted', message: 'requested topics are not granted'});
    expect(limit).toEqual({type: 'error', code: 'limit', message: 'plugin notice rate limit exceeded'});
    expect(invalidMessage).toEqual({type: 'error', code: 'bad_request', message: 'plugin is supplied by mndwd'});
    expect(closed).toEqual({type: 'error', code: 'closed', message: 'plugin event socket is closed'});
    expect(cursorExpired).toEqual({type: 'error', code: 'cursor_expired',
      message: 'replay cursor is no longer retained'});
  });

  it('generates a JSON Schema document from the runtime schema', () => {
    const document = createEventSchemaDocument();

    expect(document.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(document.title).toBe('mndw unified event');

    const serialized = JSON.stringify(document);

    expect(serialized).toContain('daemon.updated');
    expect(serialized).toContain('plugin.notice');
    expect(serialized).toContain('"maxLength":240');
    expect(serialized).toContain('"maxLength":160');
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
