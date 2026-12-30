import {readFileSync} from 'node:fs';
import {describe, expect, it, vi} from 'vitest';

import {
  HistoryError,
  type HistoryEventsOptions,
  type HistoryQueryOptions,
  createHistoryClient,
  decodeHistoryEvents,
  decodeHistoryQuery,
  decodeHistoryStatus,
} from './history-client.js';

const golden = (name: string): Record<string, unknown> => {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/history/history-${name}.json`, import.meta.url), 'utf8'),
  ) as Record<
    string,
    unknown
  >;
};

const jsonResponse = (body: unknown, status = 200): Response => {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
};

const range = {from: 1_800_000_000_000, to: 1_800_000_600_000};

describe('history decoder', () => {
  it('decodes the gauge golden and turns empty buckets into NaN', () => {
    const result = decodeHistoryQuery(golden('query'));

    expect(result.kind).toBe('gauge');
    expect(result.times).toEqual([1_800_000_600_000, 1_800_000_660_000]);

    const rtt = result.keys['']?.rtt;

    expect(rtt).toMatchObject({avg: [12.5, Number.NaN], count: [1, 0], last: [12.5, Number.NaN]});
  });

  it('decodes the counter golden and keeps empty sums null', () => {
    const result = decodeHistoryQuery(golden('counter-query'));

    expect(result.kind).toBe('counter');
    expect(result.keys.router?.rx).toEqual({sum: [40, null], count: [3, 0], reset: [true, false]});
  });

  it('decodes the events golden', () => {
    expect(decodeHistoryEvents(golden('events'))).toEqual({
      series: 'outages',
      fromMs: 1_800_000_540_000,
      toMs: 1_800_000_660_000,
      events: [
        {timeMs: 1_800_000_600_000, type: 'down'},
        {timeMs: 1_800_000_570_000, type: 'up', key: 'wan0', value: 12.5},
      ],
      clock: {anchored: true},
    });
  });

  it('decodes the status golden', () => {
    expect(decodeHistoryStatus(golden('status'))).toEqual({
      enabled: true,
      clock: {anchored: true},
      mainArea: {usedBytes: 0, limitBytes: 16_777_216},
      dropped: {samples: 0, keys: 0, events: 0, unplaced: 0},
    });
  });

  it('reports the clock of the status as `clock`, and refuses a status with no clock flag', () => {
    expect(decodeHistoryStatus({...golden('status'), anchored: false})).toMatchObject({clock: {anchored: false}});
    expect(() => decodeHistoryStatus({...golden('status'), anchored: undefined})).toThrow(HistoryError);
  });

  it('refuses a status that omits the main-area limit', () => {
    const body = golden('status') as {mainArea: Record<string, unknown>};

    delete body.mainArea.limitBytes;

    expect(() => decodeHistoryStatus(body)).toThrow(expect.objectContaining({code: 'SHAPE'}) as Error);
  });

  it.each([
    ['an unknown step', (body: Record<string, unknown>) => ({...body, step: '2m'})],
    ['a time that is not a whole number', (body: Record<string, unknown>) => ({...body, times: [1.5, 2]})],
    ['an array of the wrong length', (body: Record<string, unknown>) => ({...body, times: [1_800_000_600_000]})],
    ['a value that is not a number', (body: Record<string, unknown>) => ({...body, keys: {'': {up: {}, rtt: {}}}})],
    ['a missing clock', (body: Record<string, unknown>) => ({...body, clock: undefined})],
  ])('refuses a gauge answer with %s', (_name, change) => {
    expect(() => decodeHistoryQuery(change(golden('query')))).toThrow(
      expect.objectContaining({code: 'SHAPE'}) as Error,
    );
  });

  it('refuses a kind that is neither gauge nor counter, whatever its data looks like', () => {
    expect(() => decodeHistoryQuery({...golden('counter-query'), kind: 'histogram'})).toThrow(HistoryError);
    expect(() => decodeHistoryQuery({...golden('query'), kind: 'event'})).toThrow(HistoryError);
  });

  it('keeps a key called __proto__ as a key', () => {
    const body = JSON.parse(
      JSON.stringify(golden('counter-query')).replace('"router":', '"__proto__":'),
    ) as unknown;
    const result = decodeHistoryQuery(body);

    expect(Object.keys(result.keys)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(result.keys)).toBe(Object.prototype);
  });

  it('refuses a number that came as text in a gauge bucket', () => {
    const body = golden('query') as {keys: {''?: {up?: {avg: unknown[]}}}};
    const up = body.keys['']?.up;

    expect(up).toBeDefined();

    if (up !== undefined) {
      up.avg = ['1', null];
    }

    expect(() => decodeHistoryQuery(body)).toThrow(HistoryError);
  });

  it('refuses a counter field that the answer does not list', () => {
    const body = golden('counter-query') as {fields: string[]};

    body.fields = ['rx'];

    expect(() => decodeHistoryQuery(body)).toThrow(HistoryError);
  });

  it('refuses events and status that are malformed', () => {
    expect(() => decodeHistoryEvents({...golden('events'), events: [{timeMs: 'now', type: 'down'}]})).toThrow(
      HistoryError,
    );
    expect(() => decodeHistoryStatus({...golden('status'), enabled: 'yes'})).toThrow(HistoryError);
    expect(() => decodeHistoryStatus(null)).toThrow(HistoryError);
  });
});

describe('history client', () => {
  const clientWith = (answer: () => Response | Promise<Response>) => {
    const fetchImpl = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) => Promise.resolve(answer()));

    return {fetchImpl, client: createHistoryClient(fetchImpl as unknown as typeof fetch)};
  };

  it('asks for the plugin id in the path and sends the options as the daemon reads them', async () => {
    const {fetchImpl, client} = clientWith(() => jsonResponse(golden('counter-query')));

    await client.query('my plugin', 'traffic', {...range, step: '5m', keys: ['a', 'b'], fields: ['rx']});

    const [url, init] = fetchImpl.mock.calls[0] ?? [];

    expect(url).toBe(
      `/api/mndw/history/my%20plugin/series/traffic?from=${range.from}&to=${range.to}&step=5m&keys=a%2Cb&fields=rx`,
    );
    expect(init).toMatchObject({method: 'GET', cache: 'no-store'});
  });

  it('asks for events and for the status on their own routes', async () => {
    const events = clientWith(() => jsonResponse(golden('events')));
    const status = clientWith(() => jsonResponse(golden('status')));

    await events.client.events('p', 'outages', {...range, types: ['down'], limit: 5});
    await status.client.status('p');

    expect(events.fetchImpl.mock.calls[0]?.[0]).toBe(
      `/api/mndw/history/p/series/outages/events?from=${range.from}&to=${range.to}&types=down&limit=5`,
    );
    expect(status.fetchImpl.mock.calls[0]?.[0]).toBe('/api/mndw/history/p/status');
  });

  it.each<[string, HistoryQueryOptions]>([
    ['a time that is not whole', {from: 1_800_000_000_000.5, to: 1_800_000_000_001}],
    ['a range that ends before it starts', {from: range.to, to: range.to}],
    ['a start in seconds', {from: 1_800_000_000, to: 1_800_000_600}],
    ['an empty key', {...range, keys: ['']}],
    ['an empty list of keys', {...range, keys: []}],
    ['an empty list of fields', {...range, fields: []}],
    ['a key with a comma', {...range, keys: ['a,b']}],
    ['a field with a comma', {...range, fields: ['a,b']}],
    ['an unknown step', {...range, step: '2m' as never}],
  ])('rejects %s before sending', async (_name, options) => {
    const {fetchImpl, client} = clientWith(() => jsonResponse(golden('query')));

    await expect(client.query('p', 'wan', options)).rejects.toMatchObject({code: 'INVALID'});
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each<[string, HistoryEventsOptions]>([
    ['an empty list of types', {...range, types: []}],
    ['a type with a comma', {...range, types: ['a,b']}],
    ['a limit of 0', {...range, limit: 0}],
    ['a limit of 1001', {...range, limit: 1001}],
  ])('rejects %s before sending', async (_name, options) => {
    const {fetchImpl, client} = clientWith(() => jsonResponse(golden('events')));

    await expect(client.events('p', 'outages', options)).rejects.toMatchObject({code: 'INVALID'});
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(['', '.', '..', 'Wan', 'wan/events', '-wan', 'wan\uD800', 'a'.repeat(33)])(
    'rejects the series id %j before sending',
    async (series) => {
      const {fetchImpl, client} = clientWith(() => jsonResponse(golden('query')));

      await expect(client.query('p', series, range)).rejects.toMatchObject({code: 'INVALID'});
      await expect(client.events('p', series, range)).rejects.toMatchObject({code: 'INVALID'});
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it('accepts a series called status, which has an address of its own', async () => {
    const {fetchImpl, client} = clientWith(() => jsonResponse(golden('query')));

    await client.query('p', 'status', range);

    expect(fetchImpl.mock.calls[0]?.[0]).toEqual(
      expect.stringContaining('/api/mndw/history/p/series/status?'),
    );
  });

  it.each([
    [400, 'REFUSED'],
    [401, 'SESSION_ENDED'],
    [404, 'NOT_FOUND'],
    [503, 'UNAVAILABLE'],
    [507, 'UNAVAILABLE'],
  ])('maps the HTTP status %i to %s and keeps the daemon message', async (status, code) => {
    const {client} = clientWith(() => jsonResponse({error: {code: 'x', message: 'series is not declared'}}, status));
    const error = await client.status('p').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HistoryError);
    expect(error).toMatchObject({code, status});

    if (status === 400) {
      expect(error).toHaveProperty('message', 'series is not declared');
    }
  });

  it('maps the daemon code for a range that is too large to TOO_LARGE, and no other 400', async () => {
    const large = clientWith(() => jsonResponse({error: {code: 'HISTORY_RANGE_TOO_LARGE', message: 'too big'}}, 400));
    const other = clientWith(() =>
      jsonResponse({error: {code: 'BAD_REQUEST', message: 'query range is too large'}}, 400)
    );

    await expect(large.client.query('p', 'wan', range)).rejects.toMatchObject({code: 'TOO_LARGE', status: 400});
    await expect(other.client.query('p', 'wan', range)).rejects.toMatchObject({code: 'REFUSED'});
  });

  it('maps a failed fetch to UNAVAILABLE and an answer that is not JSON to SHAPE', async () => {
    const down = createHistoryClient((() => Promise.reject(new TypeError('network'))) as unknown as typeof fetch);
    const html = clientWith(() => new Response('<html>', {status: 200}));

    await expect(down.status('p')).rejects.toMatchObject({code: 'UNAVAILABLE'});
    await expect(html.client.status('p')).rejects.toMatchObject({code: 'SHAPE'});
  });

  describe('an abort', () => {
    // Every way a signal can be aborted, with and without a reason: all of them end as one AbortError.
    const reasons: [string, () => unknown][] = [
      ['no reason', () => undefined],
      ['an Error', () => new Error('stop')],
      ['a text', () => 'stop'],
    ];
    const rejectOnAbort = (signal: AbortSignal | null | undefined, reject: (reason: unknown) => void): void => {
      signal?.addEventListener('abort', () => reject(signal.reason));
    };

    it.each(reasons)('in flight, with %s, is an AbortError', async (_name, reason) => {
      const controller = new AbortController();
      const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => rejectOnAbort(init?.signal, reject));
      });
      const client = createHistoryClient(fetchImpl as unknown as typeof fetch);
      const pending = client.status('p', {signal: controller.signal});

      controller.abort(reason());

      await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    });

    it.each(reasons)('while the body is read, with %s, is an AbortError and not SHAPE', async (_name, reason) => {
      const controller = new AbortController();
      const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const body = new Promise<unknown>((_resolve, reject) => rejectOnAbort(init?.signal, reject));

        return Promise.resolve({ok: true, status: 200, json: () => body} as unknown as Response);
      });
      const client = createHistoryClient(fetchImpl as unknown as typeof fetch);
      const pending = client.status('p', {signal: controller.signal});

      await Promise.resolve();
      controller.abort(reason());

      await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    });

    it('before the call, with a reason that is not an Error, is an AbortError', async () => {
      const controller = new AbortController();
      const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        return init?.signal?.aborted === true
          ? Promise.reject(init.signal.reason as Error)
          : Promise.resolve(jsonResponse({}));
      });
      const client = createHistoryClient(fetchImpl as unknown as typeof fetch);

      controller.abort('stop');

      await expect(client.status('p', {signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
    });
  });

  it('takes only a real HistoryError for one', () => {
    expect({name: 'HistoryError'}).not.toBeInstanceOf(HistoryError);
    expect(new HistoryError('INVALID', 'x')).toBeInstanceOf(HistoryError);
  });
});
