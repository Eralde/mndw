import {type Mock, beforeEach, describe, expect, it, vi} from 'vitest';
import off from './fixtures/links/client-links-off.json';
import on from './fixtures/links/client-links-on.json';
import unread from './fixtures/links/client-links-unread.json';
import {ClientLinksError, createClientLinksClient, decodeClientLinks} from './client-links-client.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
}

const KITCHEN = '00000000-0000-4000-8000-0000000000a1';
let fetchImpl: Mock<typeof globalThis.fetch>;

beforeEach(() => {
  fetchImpl = vi.fn<typeof globalThis.fetch>();
});

describe('the memory answer of mndwd', () => {
  it('reads the wire golden into links by MAC, with lastSeen as seenAt', () => {
    const reading = decodeClientLinks(on);

    expect(reading.state).toBe('on');
    expect(reading.updatedAt).toBe(Date.parse('2026-12-26T12:00:00Z'));
    expect([...reading.entries.keys()]).toEqual([
      '02:00:00:00:00:04',
      '02:00:00:00:00:03',
      '02:00:00:00:00:02',
      '02:00:00:00:00:01',
    ]);
    expect(reading.entries.get('02:00:00:00:00:04')).toEqual({
      kind: 'wifi',
      node: {kind: 'extender', cid: KITCHEN},
      port: null,
      band: null,
      seenAt: 1798286400000,
    });
    expect(reading.entries.get('02:00:00:00:00:03')).toEqual({
      kind: 'wifi',
      node: {kind: 'controller'},
      port: null,
      band: '5',
      seenAt: 1798282800000,
    });
    expect(reading.entries.get('02:00:00:00:00:02')).toEqual({
      kind: 'wired',
      node: {kind: 'extender', cid: KITCHEN},
      port: '0',
      band: null,
      seenAt: 1798113600000,
    });
    expect(reading.entries.get('02:00:00:00:00:01')).toEqual({
      kind: 'wired',
      node: {kind: 'controller'},
      port: '2',
      band: null,
      seenAt: 1798027200000,
    });
  });

  it('reads the golden of a memory that is off as no entries', () => {
    expect(decodeClientLinks(off)).toEqual({state: 'off', updatedAt: null, entries: new Map()});
  });

  it('reads a memory that was not read from the device yet with no time', () => {
    const reading = decodeClientLinks(unread);

    expect(reading.state).toBe('on');
    expect(reading.updatedAt).toBeNull();
    expect(reading.entries.size).toBe(4);
  });

  it('ignores entries of a memory that says it is off', () => {
    expect(decodeClientLinks({...on, state: 'off'}).entries.size).toBe(0);
  });

  it('leaves out a row it cannot use and keeps the others', () => {
    const [good] = on.entries;
    const reading = decodeClientLinks({
      ...on,
      entries: [
        {...good, mac: '02:00:00:00:00:0A', kind: 'ethernet'},
        {...good, mac: 'not-a-mac'},
        {...good, mac: '02:00:00:00:00:0B', node: {kind: 'extender'}},
        {...good, mac: '02:00:00:00:00:0C', band: '7'},
        {...good, mac: '02:00:00:00:00:0D', lastSeen: 'yesterday'},
        'text',
        good,
      ],
    });

    expect([...reading.entries.keys()]).toEqual([good?.mac]);
  });

  it('keeps the first row of a MAC that is listed twice', () => {
    const [newest, older] = on.entries;
    const reading = decodeClientLinks({...on, entries: [newest, {...older, mac: newest?.mac, kind: 'wired'}]});

    expect(reading.entries.get(newest?.mac ?? '')?.kind).toBe('wifi');
  });

  it.each([
    ['a body that is not an object', []],
    ['an unknown state', {...on, state: 'paused'}],
    ['entries that are not a list', {...on, entries: {}}],
    ['a time that is not a date', {...on, updatedAt: 'soon'}],
  ])('rejects %s as a malformed answer', (_name, body) => {
    expect(() => decodeClientLinks(body)).toThrow(ClientLinksError);
  });
});

describe('the requests to mndwd', () => {
  it('reads with a GET and decodes the answer', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(200, on));

    const reading = await createClientLinksClient(fetchImpl).read();

    expect(reading.entries.size).toBe(4);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('/api/mndw/client-links');
    expect(fetchImpl.mock.calls[0]?.[1]?.method).toBe('GET');
  });

  it('deletes with the CSRF headers and takes the empty 204 answer', async () => {
    fetchImpl.mockResolvedValue(new Response(null, {status: 204}));

    await expect(createClientLinksClient(fetchImpl).forget()).resolves.toBeUndefined();

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    const headers = new Headers(init?.headers);

    expect(url).toBe('/api/mndw/client-links');
    expect(init?.method).toBe('DELETE');
    expect(headers.get('x-mndw-csrf')).toBe('1');
  });

  it('rejects a deletion that mndwd refused with its error code', async () => {
    fetchImpl.mockResolvedValue(jsonResponse(500, {error: {code: 'INTERNAL', message: 'Could not forget.'}}));

    await expect(createClientLinksClient(fetchImpl).forget()).rejects.toMatchObject({
      name: 'ClientLinksError',
      status: 500,
    });
  });

  it('does not tell the session guard about a 401 on the background read', async () => {
    const answered = vi.fn();
    const guard = vi.fn(() => answered);

    fetchImpl.mockResolvedValue(jsonResponse(401, {error: {code: 'UNAUTHORIZED', message: 'Sign in.'}}));

    await expect(createClientLinksClient(fetchImpl, {sessionGuard: guard}).read()).rejects.toMatchObject({status: 401});

    expect(guard).not.toHaveBeenCalled();
    expect(answered).not.toHaveBeenCalled();
  });

  it('keeps the session guard for the deletion, a person asked for it', async () => {
    const answered = vi.fn();
    const guard = vi.fn(() => answered);

    fetchImpl.mockResolvedValue(jsonResponse(401, {error: {code: 'UNAUTHORIZED', message: 'Sign in.'}}));

    await expect(createClientLinksClient(fetchImpl, {sessionGuard: guard}).forget()).rejects.toMatchObject({
      status: 401,
    });

    expect(guard).toHaveBeenCalledTimes(1);
    expect(answered).toHaveBeenCalledTimes(1);
  });

  it('rejects a read with an answer that is not JSON as malformed', async () => {
    fetchImpl.mockResolvedValue(new Response('<html>', {status: 200}));

    await expect(createClientLinksClient(fetchImpl).read()).rejects.toBeInstanceOf(ClientLinksError);
  });
});
