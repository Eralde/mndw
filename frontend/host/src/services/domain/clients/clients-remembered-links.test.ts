import type {Client, ClientsSnapshot, RememberedLink} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import {parseClientsSnapshot} from './clients-read.js';
import {withRememberedLinks} from './clients-remembered-links.js';

const ONLINE = '02:00:00:00:00:01';
const OFFLINE = '02:00:00:00:00:02';
const NODE = '02:00:00:00:00:03';
const WIFI: RememberedLink = {kind: 'wifi', node: {kind: 'controller'}, port: null, band: '5', seenAt: 1000};

function snapshot(): ClientsSnapshot {
  return parseClientsSnapshot(
    {
      host: [
        {mac: ONLINE, active: true, port: 2},
        {mac: OFFLINE, active: false},
        {...{mac: NODE, active: false}, 'system-mode': 'extender'},
      ],
    },
    'device-list',
    5000,
  );
}

function clientOf(shown: ClientsSnapshot, mac: string): Client {
  const client = [...shown.clients, ...shown.extenders].find((entry) => entry.mac === mac);

  if (client === undefined) {
    throw new Error(`no client ${mac}`);
  }

  return client;
}

describe('remembered links in a client snapshot', () => {
  it('gives a client that is not online its remembered link and sets memory on', () => {
    const merged = withRememberedLinks(snapshot(), 'on', new Map([[OFFLINE, WIFI], [NODE, WIFI]]));

    expect(merged.memory).toBe('on');
    expect(clientOf(merged, OFFLINE).lastLink).toEqual(WIFI);
    expect(clientOf(merged, NODE).lastLink).toEqual(WIFI);
  });

  it('never gives a client that is online a remembered link, and never touches link', () => {
    const before = snapshot();
    const merged = withRememberedLinks(before, 'on', new Map([[ONLINE, WIFI], [OFFLINE, WIFI]]));

    expect(clientOf(merged, ONLINE).lastLink).toBeNull();
    expect(clientOf(merged, ONLINE).link).toEqual(clientOf(before, ONLINE).link);
    expect(clientOf(merged, OFFLINE).link).toEqual({kind: 'unknown', node: null});
  });

  it.each(['off', 'unavailable'] as const)('shows no link when the memory is %s, even with entries', (memory) => {
    const merged = withRememberedLinks(snapshot(), memory, new Map([[OFFLINE, WIFI]]));

    expect(merged.memory).toBe(memory);
    expect(clientOf(merged, OFFLINE).lastLink).toBeNull();
  });

  it('takes a link back when a later answer has none for the client', () => {
    const filled = withRememberedLinks(snapshot(), 'on', new Map([[OFFLINE, WIFI]]));
    const emptied = withRememberedLinks(filled, 'on', new Map());

    expect(clientOf(emptied, OFFLINE).lastLink).toBeNull();
  });

  it('returns the same snapshot when nothing changes, so that watchers are not woken', () => {
    const filled = withRememberedLinks(snapshot(), 'on', new Map([[OFFLINE, WIFI]]));

    expect(withRememberedLinks(filled, 'on', new Map([[OFFLINE, {...WIFI, node: {kind: 'controller'}}]]))).toBe(filled);
    expect(withRememberedLinks(filled, 'on', new Map([[OFFLINE, {...WIFI, seenAt: 2000}]]))).not.toBe(filled);
  });

  it('tells two extenders apart by their cid', () => {
    const at = (cid: string): RememberedLink => ({...WIFI, node: {kind: 'extender', cid}});
    const filled = withRememberedLinks(snapshot(), 'on', new Map([[OFFLINE, at('a')]]));

    expect(withRememberedLinks(filled, 'on', new Map([[OFFLINE, at('b')]]))).not.toBe(filled);
  });
});
