import {describe, expect, it} from 'vitest';
import {BackendDisabled, BackendError, BackendStarting, BackendTransportMismatch} from '../backend-errors.js';
import {createTestBackend, testBackendErrors} from './backend.js';
import {TestUnexpectedRequestError} from './unexpected-request.js';

describe('createTestBackend', () => {
  it('answers call() with json, text and Response replies and logs the calls', async () => {
    const backend = createTestBackend({
      stats: {hosts: [1, 2]},
      note: 'plain',
      file: new Response('raw', {headers: {'content-type': 'application/octet-stream'}}),
    });

    await expect(backend.call('stats', {as: 'json'})).resolves.toEqual({hosts: [1, 2]});
    await expect(backend.call('note', {as: 'text'})).resolves.toBe('plain');
    await expect(backend.call('note')).resolves.toBe('plain');
    await expect(backend.call('file', {as: 'text'})).resolves.toBe('raw');
    await expect(backend.call('file', {as: 'text'})).resolves.toBe('raw');
    expect(backend.calls.map((call) => `${call.kind}:${call.id}`)).toEqual([
      'call:stats',
      'call:note',
      'call:note',
      'call:file',
      'call:file',
    ]);
  });

  it('gives fetch() a Response and keeps the request options in the log', async () => {
    const backend = createTestBackend({save: {ok: true}});
    const response = await backend.fetch('save', {query: {a: 1}, body: {n: 1}});

    expect(await response.json()).toEqual({ok: true});
    expect(backend.calls[0]).toMatchObject({kind: 'fetch', id: 'save', options: {query: {a: 1}, body: {n: 1}}});
    expect(backend.callsOf('fetch')[0]?.options.body).toEqual({n: 1});
    expect(backend.callsOf('socket')).toEqual([]);
  });

  it('runs a route function with the call and awaits it', async () => {
    const backend = createTestBackend({
      echo: (call) => Promise.resolve({kind: call.kind, query: call.options.query}),
    });

    await expect(backend.call('echo', {as: 'json', query: {n: 2}})).resolves.toEqual({kind: 'call', query: {n: 2}});
  });

  it('rejects call() with HTTP_ERROR for a non-OK Response, like the real client', async () => {
    const backend = createTestBackend({fail: new Response('nope', {status: 500})});

    await expect(backend.call('fail')).rejects.toMatchObject({code: 'HTTP_ERROR', status: 500, details: 'nope'});
  });

  it('answers an empty route with 204', async () => {
    const backend = createTestBackend({empty: (() => undefined) as unknown as () => object});

    expect((await backend.fetch('empty')).status).toBe(204);
  });

  it('rejects a bad JSON body with INVALID_RESPONSE', async () => {
    const backend = createTestBackend({text: 'not json'});

    await expect(backend.call('text', {as: 'json'})).rejects.toMatchObject({code: 'INVALID_RESPONSE'});
  });

  it('fails on a route that is not described, records it, and assertNoUnexpected throws', async () => {
    const backend = createTestBackend({known: {}});
    const failure = backend.call('missing', {as: 'json'});

    await expect(failure).rejects.toBeInstanceOf(TestUnexpectedRequestError);
    await expect(failure).rejects.toThrow(/unexpected call\("missing"\).*"known"/);
    expect(backend.unexpected).toHaveLength(1);
    expect(backend.calls).toHaveLength(1);
    expect(() => backend.assertNoUnexpected()).toThrow(/1 unexpected request/);
  });

  it('does not treat Object.prototype names as routes', async () => {
    const backend = createTestBackend({});

    await expect(backend.call('toString')).rejects.toBeInstanceOf(TestUnexpectedRequestError);
  });

  it('assertNoUnexpected passes when every request was described', async () => {
    const backend = createTestBackend({known: {}});

    await backend.call('known');

    expect(() => backend.assertNoUnexpected()).not.toThrow();
  });

  it('rejects with the ready errors a route returns, for fetch and call', async () => {
    const backend = createTestBackend({
      starting: testBackendErrors.starting('starting', 3),
      off: () => testBackendErrors.disabled('off'),
    });

    await expect(backend.call('starting')).rejects.toBeInstanceOf(BackendStarting);
    await expect(backend.fetch('starting')).rejects.toMatchObject({code: 'BACKEND_STARTING', retryAfterSeconds: 3});
    await expect(backend.call('off')).rejects.toBeInstanceOf(BackendDisabled);
  });

  it('builds every ready error with the real class and code', () => {
    const codes = [
      testBackendErrors.starting('x'),
      testBackendErrors.unavailable('x'),
      testBackendErrors.incompatible('x'),
      testBackendErrors.maintenance('x', 5),
      testBackendErrors.blocked('x', [{capability: 'persistent-rci-session:write', reason: 'not-granted'}], 1),
      testBackendErrors.badGateway('x'),
      testBackendErrors.disabled('x'),
      testBackendErrors.notApproved('x'),
      testBackendErrors.unknownId('x'),
    ].map((error) => {
      expect(error).toBeInstanceOf(BackendError);

      return error.code;
    });

    expect(codes).toEqual([
      'BACKEND_STARTING',
      'BACKEND_UNAVAILABLE',
      'BACKEND_INCOMPATIBLE',
      'BACKEND_MAINTENANCE',
      'BACKEND_BLOCKED',
      'BAD_GATEWAY',
      'DISABLED',
      'NOT_APPROVED',
      'ROUTE_NOT_FOUND',
    ]);
    expect(testBackendErrors.starting('x').retryable).toBe(true);
  });

  it('rejects an already aborted request with the signal reason', async () => {
    const backend = createTestBackend({known: {}});
    const controller = new AbortController();

    controller.abort();

    await expect(backend.call('known', {signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
  });

  it('serves socket routes and rejects http calls to them', () => {
    const socket = {} as WebSocket;
    const backend = createTestBackend({}, {sockets: {live: () => socket}});

    expect(backend.socket('live', {protocols: ['v1']})).toBe(socket);
    expect(backend.calls[0]).toMatchObject({kind: 'socket', id: 'live', options: {protocols: ['v1']}});
  });

  it('reports a transport mismatch like the real client', async () => {
    const backend = createTestBackend({http: {}}, {sockets: {live: {} as WebSocket}});

    await expect(backend.call('live')).rejects.toBeInstanceOf(BackendTransportMismatch);
    expect(() => backend.socket('http')).toThrow(BackendTransportMismatch);
  });

  it('throws an unexpected-request error for an undescribed socket', () => {
    const backend = createTestBackend({});

    expect(() => backend.socket('live')).toThrow(TestUnexpectedRequestError);
    expect(backend.unexpected).toHaveLength(1);
  });

  it('gives a closed socket with the application close code for a disabled socket route', async () => {
    const backend = createTestBackend({}, {sockets: {live: testBackendErrors.disabled('live')}});
    const socket = backend.socket('live');
    const event = await new Promise<CloseEvent>((resolve) => socket.addEventListener('close', resolve));

    expect(event.code).toBe(4002);
    expect(event.reason).toBe('DISABLED');
    expect(socket.readyState).toBe(3);
  });

  it('throws other errors returned by a socket route', () => {
    const backend = createTestBackend({}, {sockets: {live: testBackendErrors.starting('live')}});

    expect(() => backend.socket('live')).toThrow(BackendStarting);
  });

  it('answers status() from the option, or fails when there is none', async () => {
    const ready = createTestBackend({}, {status: {kind: 'exec', state: 'ready', retryAfterSeconds: null}});
    const down = createTestBackend({}, {status: () => Promise.resolve(testBackendErrors.unavailable('x'))});
    const none = createTestBackend({});

    await expect(ready.status()).resolves.toMatchObject({state: 'ready'});
    await expect(down.status()).rejects.toMatchObject({code: 'BACKEND_UNAVAILABLE'});
    await expect(none.status()).rejects.toThrow('unexpected status()');
    expect(none.unexpected).toHaveLength(1);
  });

  describe('abort', () => {
    const gate = (): {promise: Promise<void>; open: () => void} => {
      let open = (): void => {};
      const promise = new Promise<void>((resolve) => {
        open = resolve;
      });

      return {promise, open};
    };

    it('rejects a running fetch() with the signal reason when it aborts', async () => {
      const slow = gate();
      const backend = createTestBackend({slow: () => slow.promise.then(() => ({ok: true}))});
      const controller = new AbortController();
      const pending = backend.fetch('slow', {signal: controller.signal});

      controller.abort();
      slow.open();

      await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    });

    it('rejects a running call() with a custom abort reason', async () => {
      const slow = gate();
      const backend = createTestBackend({slow: () => slow.promise.then(() => ({ok: true}))});
      const controller = new AbortController();
      const reason = new Error('teardown');
      const unaffected = backend.call('slow', {as: 'json'});
      const aborted = backend.call('slow', {signal: controller.signal, as: 'json'});

      controller.abort(reason);
      slow.open();

      await expect(aborted).rejects.toBe(reason);
      await expect(unaffected).resolves.toEqual({ok: true});
    });

    it('does not run the route for an already aborted request', async () => {
      let ran = 0;
      const backend = createTestBackend({known: () => ++ran});
      const controller = new AbortController();

      controller.abort();

      await expect(backend.fetch('known', {signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
      expect(ran).toBe(0);
    });

    it('still records an aborted request to an undescribed id as unexpected', async () => {
      const backend = createTestBackend({});
      const controller = new AbortController();

      controller.abort();

      await expect(backend.fetch('missing', {signal: controller.signal})).rejects.toBeInstanceOf(
        TestUnexpectedRequestError,
      );
      expect(backend.unexpected).toHaveLength(1);
    });

    it('honours the signal in status()', async () => {
      const slow = gate();
      const backend = createTestBackend(
        {},
        {
          status: () => slow.promise.then(() => ({kind: 'exec', state: 'ready', retryAfterSeconds: null} as const)),
        },
      );
      const controller = new AbortController();
      const pending = backend.status({signal: controller.signal});

      controller.abort();
      slow.open();

      await expect(pending).rejects.toMatchObject({name: 'AbortError'});

      await expect(backend.status({signal: controller.signal})).rejects.toMatchObject({name: 'AbortError'});
    });

    it('records status() without an option as unexpected even when aborted', async () => {
      const backend = createTestBackend({});
      const controller = new AbortController();

      controller.abort();

      await expect(backend.status({signal: controller.signal})).rejects.toBeInstanceOf(TestUnexpectedRequestError);
    });
  });

  it('awaits a thenable given as a static route answer', async () => {
    const backend = createTestBackend({
      stats: Promise.resolve({hosts: [1]}),
      failing: Promise.reject(new Error('router offline')),
    });

    await expect(backend.call('stats', {as: 'json'})).resolves.toEqual({hosts: [1]});
    await expect(backend.call('failing')).rejects.toThrow('router offline');
  });

  it('returns a BackendError that a static promise resolves to as a rejection', async () => {
    const backend = createTestBackend({down: Promise.resolve(testBackendErrors.unavailable('down'))});

    await expect(backend.call('down')).rejects.toMatchObject({code: 'BACKEND_UNAVAILABLE'});
  });
});
