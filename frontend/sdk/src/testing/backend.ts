import {
  type BackendCallOptions,
  type BackendClient,
  type BackendFetchOptions,
  type BackendSocketOptions,
  type BackendStatus,
  type BackendStatusOptions,
  closedBackendSocket,
  decodeCallResponse,
} from '../backend-client.js';
import {
  BackendBadGateway,
  BackendBlocked,
  type BackendBlocker,
  BackendDisabled,
  BackendError,
  BackendIncompatible,
  BackendMaintenance,
  BackendNotApproved,
  BackendSocketCloseCode,
  BackendStarting,
  BackendTransportMismatch,
  BackendUnavailable,
  BackendUnknownId,
} from '../backend-errors.js';
import {TestUnexpectedRequestError, assertNoUnexpectedRequests} from './unexpected-request.js';

/** One request the plugin made to the test backend, in the order it was made. */
export type TestBackendCall =
  | {readonly kind: 'fetch'; readonly id: string; readonly options: BackendFetchOptions}
  | {readonly kind: 'call'; readonly id: string; readonly options: BackendCallOptions}
  | {readonly kind: 'socket'; readonly id: string; readonly options: BackendSocketOptions}
  | {readonly kind: 'status'; readonly id: '_mndw/status'; readonly options: BackendStatusOptions};

export type TestBackendHttpCall = Extract<TestBackendCall, {kind: 'fetch' | 'call'}>;
export type TestBackendSocketCall = Extract<TestBackendCall, {kind: 'socket'}>;

/**
 * What an HTTP route answers.
 * - a `Response`: cloned for every request, so one object can serve many calls;
 * - a `BackendError` (see {@link testBackendErrors}): the request rejects with it;
 * - a string: a `text/plain` 200 response;
 * - anything else: a `application/json` 200 response with the value as the body.
 *
 * `call()` decodes the answer exactly like the real client, so a non-OK `Response` rejects with `HTTP_ERROR`.
 * A function or a promise (also given directly) is awaited. If the request's `signal` aborts first the request rejects
 * with the signal's reason, as `fetch` does.
 */
export type TestBackendReply = Response | BackendError | string | number | boolean | null | object;

export type TestBackendRoute =
  | TestBackendReply
  | ((call: TestBackendHttpCall) => TestBackendReply | Promise<TestBackendReply>);

/**
 * What a WebSocket route answers: the socket the plugin receives, or a `BackendError`. Like the real client,
 * `BackendDisabled` and `BackendNotApproved` give an already-closed socket with the application close code, and every
 * other error is thrown from `socket()`.
 */
export type TestBackendSocketReply = WebSocket | BackendError;

export type TestBackendSocketRoute =
  | TestBackendSocketReply
  | ((call: TestBackendSocketCall) => TestBackendSocketReply);

export type TestBackendStatusCall = Extract<TestBackendCall, {kind: 'status'}>;

export type TestBackendStatusReply = BackendStatus | BackendError;

export type TestBackendStatusRoute =
  | TestBackendStatusReply
  | ((call: TestBackendStatusCall) => TestBackendStatusReply | Promise<TestBackendStatusReply>);

export interface TestBackendOptions {
  /** WebSocket routes by id. An id in `routes` and here is an author error. */
  sockets?: Record<string, TestBackendSocketRoute>;
  /** The answer of `status()`. Without it `status()` is an unexpected request. */
  status?: TestBackendStatusRoute;
}

export interface TestBackend extends BackendClient {
  /** Every request in order, including unexpected ones. */
  readonly calls: readonly TestBackendCall[];
  /** The logged calls of one kind, narrowed so `options` has the matching type. */
  callsOf<Kind extends TestBackendCall['kind']>(kind: Kind): Array<Extract<TestBackendCall, {kind: Kind}>>;
  /** Requests for an id (or a `status()`) the test did not describe. */
  readonly unexpected: readonly TestUnexpectedRequestError[];
  /** Fails the test when a request was unexpected, even if the plugin caught the error. */
  assertNoUnexpected(): void;
}

/** Ready-made errors to return from a route; they are the real SDK error classes. */
export const testBackendErrors = {
  starting: (id: string, retryAfterSeconds: number | null = null): BackendStarting => {
    return new BackendStarting(id, retryAfterSeconds, {status: 503});
  },
  unavailable: (id: string): BackendUnavailable => new BackendUnavailable(id, {status: 503}),
  incompatible: (id: string): BackendIncompatible => new BackendIncompatible(id, {status: 503}),
  maintenance: (id: string, retryAfterSeconds: number | null = null): BackendMaintenance => {
    return new BackendMaintenance(id, retryAfterSeconds, {status: 503});
  },
  blocked: (id: string, blockers: BackendBlocker[] = [], retryAfterSeconds: number | null = null): BackendBlocked => {
    return new BackendBlocked(id, blockers, retryAfterSeconds, {status: 503});
  },
  badGateway: (id: string): BackendBadGateway => new BackendBadGateway(id, {status: 502}),
  disabled: (id: string): BackendDisabled => new BackendDisabled(id, {status: 403}),
  notApproved: (id: string): BackendNotApproved => new BackendNotApproved(id, {status: 403}),
  unknownId: (id: string): BackendUnknownId => new BackendUnknownId(id, {code: 'ROUTE_NOT_FOUND', status: 404}),
} as const;

type TestBackendRouteFunction = Extract<TestBackendRoute, (call: TestBackendHttpCall) => unknown>;

function isRouteFunction(route: TestBackendRoute): route is TestBackendRouteFunction {
  return typeof route === 'function';
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason === undefined ? new DOMException('The operation was aborted.', 'AbortError') : signal.reason;
}

/**
 * Runs `run` unless the signal is already aborted, and rejects with the signal's reason as soon as it aborts, like
 * `fetch` does. A static thenable answer is awaited too.
 */
function withAbort<T>(signal: AbortSignal | undefined, run: () => T | PromiseLike<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    // The reason is whatever the signal carries, like the real client; `reject` takes it as is.
    const rejectWithReason = reject as (reason: unknown) => void;

    if (signal?.aborted === true) {
      rejectWithReason(abortReason(signal));

      return;
    }

    const onAbort = (): void => rejectWithReason(abortReason(signal as AbortSignal));

    signal?.addEventListener('abort', onAbort, {once: true});
    // A synchronous throw of `run` rejects, like a failing request.
    new Promise<T>((settle) => settle(run()))
      .then(resolve, reject)
      .finally(() => signal?.removeEventListener('abort', onAbort));
  });
}

function toResponse(reply: Exclude<TestBackendReply, BackendError>): Response {
  // Not in the type, but a plain `vi.fn()` route returns it.
  if ((reply as unknown) === undefined) {
    return new Response(null, {status: 204});
  }

  if (reply instanceof Response) {
    return reply.clone();
  }

  if (typeof reply === 'string') {
    return new Response(reply, {status: 200, headers: {'content-type': 'text/plain'}});
  }

  return new Response(JSON.stringify(reply), {status: 200, headers: {'content-type': 'application/json'}});
}

/**
 * Typed `BackendClient` for plugin tests. `routes` maps an HTTP route id to its answer (see {@link TestBackendReply}),
 * or to a function of the request. A request for an id that is not described rejects with
 * `TestUnexpectedRequestError` and is recorded; see {@link TestBackend.assertNoUnexpected}.
 *
 * ```ts
 * const backend = createTestBackend({
 *   stats: {hosts: []},
 *   save: (call) => call.options.body === undefined ? testBackendErrors.badGateway('save') : {ok: true},
 *   start: testBackendErrors.starting('start', 2),
 * });
 * ```
 */
export function createTestBackend(
  routes: Readonly<Record<string, TestBackendRoute>>,
  options: TestBackendOptions = {},
): TestBackend {
  const calls: TestBackendCall[] = [];
  const unexpected: TestUnexpectedRequestError[] = [];
  const sockets = options.sockets ?? {};

  const findRoute = <Route>(table: Readonly<Record<string, Route>>, id: string): Route | undefined => {
    return Object.hasOwn(table, id) ? table[id] : undefined;
  };
  const unexpectedRequest = (call: TestBackendCall): TestUnexpectedRequestError => {
    const known = [...Object.keys(routes), ...Object.keys(sockets)].map((id) => `"${id}"`).join(', ');
    const what = call.kind === 'status' ? 'status()' : `${call.kind}("${call.id}")`;
    const error = new TestUnexpectedRequestError(
      'backend',
      call.id,
      `test backend: unexpected ${what}; described routes: ${known === '' ? 'none' : known}`,
    );

    unexpected.push(error);

    return error;
  };

  const answer = async (call: TestBackendHttpCall): Promise<Response> => {
    const {id} = call;

    if (findRoute(sockets, id) !== undefined) {
      throw new BackendTransportMismatch(id, 'http');
    }

    if (!Object.hasOwn(routes, id)) {
      throw unexpectedRequest(call);
    }

    const route = routes[id];
    const reply = await withAbort<TestBackendReply>(
      call.options.signal,
      () => {
        return isRouteFunction(route) ? route(call) : route;
      },
    );

    if (reply instanceof BackendError) {
      throw reply;
    }

    return toResponse(reply);
  };

  const fetchRoute = (id: string, fetchOptions: BackendFetchOptions = {}): Promise<Response> => {
    const call: TestBackendHttpCall = {kind: 'fetch', id, options: fetchOptions};

    calls.push(call);

    return answer(call);
  };

  function callRoute<T = unknown>(id: string, callOptions: BackendCallOptions = {}): Promise<T | string | Blob> {
    const call: TestBackendHttpCall = {kind: 'call', id, options: callOptions};

    calls.push(call);

    return answer(call).then((response) => decodeCallResponse<T>(id, response, callOptions));
  }

  const backend: TestBackend = {
    fetch: fetchRoute,
    call: callRoute as BackendClient['call'],
    socket: (id, socketOptions = {}): WebSocket => {
      const call: TestBackendSocketCall = {kind: 'socket', id, options: socketOptions};

      calls.push(call);

      if (Object.hasOwn(routes, id)) {
        throw new BackendTransportMismatch(id, 'websocket');
      }

      const route = findRoute(sockets, id);

      if (route === undefined) {
        throw unexpectedRequest(call);
      }

      const reply = typeof route === 'function' ? route(call) : route;

      if (reply instanceof BackendDisabled) {
        return closedBackendSocket(BackendSocketCloseCode.disabled, reply.code);
      }

      if (reply instanceof BackendNotApproved) {
        return closedBackendSocket(BackendSocketCloseCode.notApproved, reply.code);
      }

      if (reply instanceof BackendError) {
        throw reply;
      }

      return reply;
    },
    status: async (statusOptions = {}): Promise<BackendStatus> => {
      const call: TestBackendStatusCall = {kind: 'status', id: '_mndw/status', options: statusOptions};

      calls.push(call);

      if (options.status === undefined) {
        throw unexpectedRequest(call);
      }

      const status = options.status;
      const reply = await withAbort(
        statusOptions.signal,
        async () => typeof status === 'function' ? status(call) : status,
      );

      if (reply instanceof BackendError) {
        throw reply;
      }

      return reply;
    },
    calls,
    callsOf: <Kind extends TestBackendCall['kind']>(kind: Kind): Array<Extract<TestBackendCall, {kind: Kind}>> => {
      return calls.filter((call): call is Extract<TestBackendCall, {kind: Kind}> => call.kind === kind);
    },
    unexpected,
    assertNoUnexpected: (): void => assertNoUnexpectedRequests('test backend', unexpected),
  };

  return backend;
}
