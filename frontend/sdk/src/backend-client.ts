import {z} from 'zod';
import {
  BackendBadGateway,
  BackendBlocked,
  type BackendBlocker,
  BackendDisabled,
  BackendError,
  type BackendErrorCode,
  type BackendErrorOptions,
  BackendIncompatible,
  BackendMaintenance,
  BackendNotApproved,
  BackendSocketCloseCode,
  BackendStarting,
  BackendStatusQueryError,
  BackendTransportMismatch,
  BackendUnavailable,
  BackendUnknownId,
  type DaemonBackendErrorCode,
} from './backend-errors.js';
import {persistentRciCapabilitySchema} from './capability-schema.js';

/**
 * Typed backend client handed to plugins as `context.backend`.
 * It resolves HTTP and WebSocket route ids from the daemon's capability snapshot and
 * applies the same approval and enabled checks before issuing a request.
 *
 * Ids resolve locally from a descriptor snapshot taken from `GET /api/mgmt/list`,
 * no per-call lookup. `fetch()`, `call()`, and `status()` reject for author errors,
 * including an undeclared backend, unknown ids, and wrong transports. `socket()` throws
 * those author errors synchronously. A known-unapproved or disabled socket route returns
 * an already-closed WebSocket-like object with an application close code and matching error-code reason.
 * Two error layers:
 *  - HTTP client-side pre-checks from the snapshot reject with typed author errors;
 *  - the daemon is authoritative for responses it marks as platform errors - its structured error envelope codes
 *    `NOT_APPROVED`, `DISABLED`, `ROUTE_NOT_FOUND`, `BACKEND_STARTING`,
 *    `BACKEND_UNAVAILABLE`, `BACKEND_INCOMPATIBLE`, `BACKEND_MAINTENANCE`,
 *    `BACKEND_BLOCKED`, and `BAD_GATEWAY` map onto the same typed errors when
 *    state changed after load.
 *
 * Plugins handle one error family either way. `status()` is separate: it is a
 * live, passive, bound-plugin query and is not a readiness probe.
 */

export type BackendApprovalStatus = 'approved' | 'pending';

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
};

/** @internal Exposed to SDK type tests; not re-exported from the package entry. */
export const backendBlockerSchema = z.object({
  capability: persistentRciCapabilitySchema,
  reason: z.string().min(1),
  prerequisite: z.string().min(1)
    .optional(),
});

const retryAfterSchema = z.number().int()
  .nonnegative()
  .nullable();

const blockedStatusSchema = z.object({
  kind: z.enum(['exec', 'service']),
  state: z.literal('blocked'),
  retryAfterSeconds: retryAfterSchema,
  blockers: z.array(backendBlockerSchema).min(1),
});

const incompatibleStatusSchema = z.object({
  kind: z.enum(['exec', 'service']),
  state: z.literal('incompatible'),
  retryAfterSeconds: retryAfterSchema,
  requiredProtocol: z.number().int(),
  supportedProtocols: z.array(z.number().int()),
});

const plainStatusSchema = z.object({
  kind: z.enum(['exec', 'service']),
  state: z.enum(['ready', 'starting', 'unavailable', 'maintenance', 'disabled', 'not-approved']),
  retryAfterSeconds: retryAfterSchema,
});

const rejectVariantOnlyFields = (value: unknown): unknown => {
  if (!isRecord(value)) {
    return value;
  }

  // Every state forbids all three variant-only fields except the two that own them: `blocked`
  // carries `blockers`, `incompatible` carries the protocol pair.
  const forbiddenByState: Record<string, string[]> = {
    blocked: ['requiredProtocol', 'supportedProtocols'],
    incompatible: ['blockers'],
  };

  const forbidden = forbiddenByState[String(value.state)]
    ?? ['blockers', 'requiredProtocol', 'supportedProtocols'];

  if (forbidden.some((key) => Object.prototype.hasOwnProperty.call(value, key))) {
    throw new Error('backend status contains fields for a different variant');
  }

  return value;
};

/** @internal Exposed to SDK type tests; not re-exported from the package entry. */
export const backendStatusSchema = z.preprocess(
  rejectVariantOnlyFields,
  z.discriminatedUnion('state', [blockedStatusSchema, incompatibleStatusSchema, plainStatusSchema]),
);

export type BackendStatus =
  | {
    kind: 'exec' | 'service';
    state: 'blocked';
    retryAfterSeconds: number | null;
    blockers: BackendBlocker[];
  }
  | {
    kind: 'exec' | 'service';
    state: 'incompatible';
    retryAfterSeconds: number | null;
    requiredProtocol: number;
    supportedProtocols: number[];
  }
  | {
    kind: 'exec' | 'service';
    state: 'ready' | 'starting' | 'unavailable' | 'maintenance' | 'disabled' | 'not-approved';
    retryAfterSeconds: number | null;
  };
export type BackendStatusState = BackendStatus['state'];

export type BackendRouteTransport = 'http' | 'websocket';

export interface BackendRouteDescriptor {
  transport: BackendRouteTransport;
  path: string;
  method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  protocols?: string[];
}

/**
 * Host-assembled input bundle for a plugin's backend client. The route map comes from the
 * daemon descriptor; approval and enabled state come from the management-list entry.
 */
export interface BackendDescriptor {
  /** One command-free route map shared by exec and service backends. */
  routes: Record<string, BackendRouteDescriptor>;
  approval: BackendApprovalStatus;
  enabled: boolean;
}

export interface BackendStatusOptions {
  signal?: AbortSignal;
}

export interface BackendFetchOptions {
  query?: Record<string, string | number | boolean>;
  body?: BodyInit | Record<string, unknown> | unknown[] | null;
  headers?: HeadersInit;
  signal?: AbortSignal;
}

export interface BackendCallOptions extends BackendFetchOptions {
  as?: 'json' | 'text' | 'blob';
}

export interface BackendSocketOptions {
  protocols?: string[];
}

export interface BackendClient {
  /** Resolve and issue the request. Returns plugin responses, including non-OK; rejects for author and platform errors. */
  fetch(id: string, options?: BackendFetchOptions): Promise<Response>;
  /** Fetch and decode a route response; rejects for author errors and plugin-owned or platform response errors. */
  call<T = unknown>(id: string, options: BackendCallOptions & {as: 'json'}): Promise<T>;
  call(id: string, options: BackendCallOptions & {as: 'text'}): Promise<string>;
  call(id: string, options: BackendCallOptions & {as: 'blob'}): Promise<Blob>;
  call<T = unknown>(id: string, options?: BackendCallOptions): Promise<T | string | Blob>;
  /** Open a websocket. Author errors throw synchronously; blocked routes return a closed socket with an error-code
   * reason.
   */
  socket(id: string, options?: BackendSocketOptions): WebSocket;
  /** Query live daemon-owned backend availability; rejects if no backend is declared or the query fails. */
  status(options?: BackendStatusOptions): Promise<BackendStatus>;
}

// ------------------------------------
// Implementation
// ------------------------------------

/** Injectable environment; defaults to browser globals. Tests pass mocks. */
export interface BackendClientDeps {
  fetch?: typeof globalThis.fetch;
  WebSocketCtor?: typeof WebSocket;
  /** Absolute origin (e.g. `https://host:99`) used to derive the ws:// scheme and host. */
  origin?: string;
  /** Host-internal. Called when the daemon answers a request of this client with 401 (the device session is gone). The request still rejects with its normal error. */
  onUnauthorized?: () => void;
}

const parseRetryAfterSeconds = (response: Response): number | null => {
  const raw = response.headers.get('Retry-After');

  if (raw === null || !/^\d+$/.test(raw)) {
    return null;
  }

  const value = Number(raw);

  return Number.isSafeInteger(value) ? value : null;
};

// The daemon's structured error envelope; `detail` is code-specific (e.g. the
// activation blockers carried by `BACKEND_BLOCKED`).
interface DaemonError {
  code?: string;
  message?: string;
  detail?: unknown;
}

// Parse the activation blockers a `BACKEND_BLOCKED` envelope carries in `detail`.
// A malformed or absent detail degrades to an empty list rather than throwing.
const parseBlockers = (detail: unknown): BackendBlocker[] => {
  const parsed = z.array(backendBlockerSchema).safeParse(detail);

  return parsed.success ? parsed.data : [];
};

// Single source of truth for the daemon's structured error codes: each maps to the typed error it
// throws. Membership (`code in ERROR_BY_CODE`) replaces a separate code Set — adding a code here is
// enough to both recognize and handle it.
type ErrorFactory = (id: string, res: Response, error: DaemonError, options: BackendErrorOptions) => BackendError;

const genericErrorFactory = (code: BackendErrorCode, fallback: string): ErrorFactory => {
  return (id, response, error, options) =>
    new BackendError(
      error.message ?? fallback,
      code,
      id,
      {...options, status: response.status},
    );
};

const ERROR_BY_CODE: Record<string, ErrorFactory> = {
  DISABLED: (id, _res, _error, options) => new BackendDisabled(id, options),
  NOT_APPROVED: (id, _res, _error, options) => new BackendNotApproved(id, options),
  ROUTE_NOT_FOUND: (id, _res, _error, options) => new BackendUnknownId(id, {...options, code: 'ROUTE_NOT_FOUND'}),
  BACKEND_STARTING: (id, res, _error, options) => new BackendStarting(id, parseRetryAfterSeconds(res), options),
  BACKEND_UNAVAILABLE: (id, _res, _error, options) => new BackendUnavailable(id, options),
  BACKEND_INCOMPATIBLE: (id, _res, _error, options) => new BackendIncompatible(id, options),
  BACKEND_MAINTENANCE: (id, res, _error, options) => new BackendMaintenance(id, parseRetryAfterSeconds(res), options),
  BACKEND_BLOCKED: (id, res, error, options) =>
    new BackendBlocked(id, parseBlockers(error.detail), parseRetryAfterSeconds(res), options),
  BAD_GATEWAY: (id, _res, _error, options) => new BackendBadGateway(id, options),
  BAD_REQUEST: genericErrorFactory('BAD_REQUEST', 'Backend request was rejected'),
  INTERNAL: genericErrorFactory('INTERNAL', 'Backend request failed'),
  SERVER_BUSY: genericErrorFactory('SERVER_BUSY', 'Backend request intake is busy'),
  REQUEST_TIMEOUT: genericErrorFactory('REQUEST_TIMEOUT', 'Backend request timed out'),
  SCRIPT_FAILED: genericErrorFactory('SCRIPT_FAILED', 'Backend script failed'),
  SCRIPT_TIMEOUT: genericErrorFactory('SCRIPT_TIMEOUT', 'Backend script timed out'),
  BACKEND_BUSY: genericErrorFactory('BACKEND_BUSY', 'Backend is busy'),
  BACKEND_BODY_TOO_LARGE: genericErrorFactory('BACKEND_BODY_TOO_LARGE', 'Backend request body is too large'),
  BACKEND_OUTPUT_TOO_LARGE: genericErrorFactory('BACKEND_OUTPUT_TOO_LARGE', 'Backend output is too large'),
  CSRF_REQUIRED: genericErrorFactory('CSRF_REQUIRED', 'Backend request requires CSRF protection'),
  UNAUTHORIZED: genericErrorFactory('UNAUTHORIZED', 'Backend request is unauthorized'),
} satisfies Record<DaemonBackendErrorCode, ErrorFactory>;

const DAEMON_ERROR_HEADER = 'X-Mndw-Error';
const UNKNOWN_DAEMON_ERROR_CODE: BackendErrorCode = 'INTERNAL';
const UNKNOWN_DAEMON_ERROR_MESSAGE = 'Backend platform request failed';

const getDaemonCode = (value: string): BackendErrorCode | undefined => {
  return Object.prototype.hasOwnProperty.call(ERROR_BY_CODE, value) ? value as BackendErrorCode : undefined;
};

const buildQuery = (query: BackendFetchOptions['query']): string => {
  if (!query) {
    return '';
  }

  const params = new URLSearchParams();

  for (const [key, value] of Object.entries(query)) {
    params.set(key, String(value));
  }

  const serialized = params.toString();

  return serialized ? `?${serialized}` : '';
};

const isPlainBody = (body: unknown): body is Record<string, unknown> | unknown[] => {
  if (body === null || typeof body !== 'object') {
    return false;
  }

  return !(
    body instanceof FormData
    || body instanceof Blob
    || body instanceof ArrayBuffer
    || body instanceof URLSearchParams
    || body instanceof ReadableStream
  );
};

const wsScheme = (origin: string): string => (origin.startsWith('https:') ? 'wss:' : 'ws:');

interface ClientContext {
  pluginName: string;
  descriptor: BackendDescriptor | undefined;
  fetchImpl: typeof globalThis.fetch;
  WebSocketCtor: typeof WebSocket;
  origin: string;
  onUnauthorized?: () => void;
}

// Reject fast for a known-but-blocked binding. Returns the typed error, or null when usable.
const gate = (descriptor: BackendDescriptor, id: string): BackendNotApproved | BackendDisabled | null => {
  if (!descriptor.enabled) {
    return new BackendDisabled(id);
  }

  if (descriptor.approval !== 'approved') {
    return new BackendNotApproved(id);
  }

  return null;
};

// The marker distinguishes daemon errors from plugin responses that may use the same JSON shape.
const mapResponse = async (ctx: ClientContext, id: string, res: Response): Promise<Response> => {
  if (res.ok || res.redirected !== false || !res.headers.has(DAEMON_ERROR_HEADER)) {
    return res;
  }

  if (res.status === 401) {
    ctx.onUnauthorized?.();
  }

  let payload: unknown;

  try {
    payload = await res.clone().json();
  } catch {
    payload = undefined;
  }

  const rawError = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
  const error: DaemonError = {
    code: typeof rawError?.code === 'string' ? rawError.code : undefined,
    message: typeof rawError?.message === 'string' ? rawError.message : undefined,
    detail: rawError?.detail,
  };
  const code = error.code ? getDaemonCode(error.code) : undefined;
  const options: BackendErrorOptions = {status: res.status, details: error.detail};

  if (!code) {
    throw new BackendError(
      error.message ?? UNKNOWN_DAEMON_ERROR_MESSAGE,
      UNKNOWN_DAEMON_ERROR_CODE,
      id,
      options,
    );
  }

  throw ERROR_BY_CODE[code](id, res, error, options);
};

const isAbortError = (error: unknown): boolean => {
  return isRecord(error) && error.name === 'AbortError';
};

const doFetch = async (
  ctx: ClientContext,
  binding: BackendRouteDescriptor,
  id: string,
  options: BackendFetchOptions,
): Promise<Response> => {
  const url = `${ctx.origin}/api/plugins/${ctx.pluginName}/${binding.path}${buildQuery(options.query)}`;
  const headers = new Headers(options.headers);

  if (binding.method !== 'GET' && binding.method !== 'HEAD') {
    headers.set('X-Mndw-Csrf', '1');
  }

  let body: BodyInit | null | undefined;

  if (options.body !== undefined && options.body !== null) {
    if (isPlainBody(options.body)) {
      body = JSON.stringify(options.body);

      if (!headers.has('content-type')) {
        headers.set('content-type', 'application/json');
      }
    } else {
      body = options.body;
    }
  }

  const res = await ctx.fetchImpl(url, {method: binding.method, headers, body, signal: options.signal});

  return mapResponse(ctx, id, res);
};

/** @internal Shared with the `@mndw/sdk/testing` backend fake. */
export const closedBackendSocket = (code: number, reason: string): WebSocket => {
  const target = new EventTarget();
  const socket = Object.assign(
    target,
    {
      binaryType: 'blob' as BinaryType,
      bufferedAmount: 0,
      extensions: '',
      onclose: null as ((this: WebSocket, ev: CloseEvent) => unknown) | null,
      onerror: null as ((this: WebSocket, ev: Event) => unknown) | null,
      onmessage: null as ((this: WebSocket, ev: MessageEvent) => unknown) | null,
      onopen: null as ((this: WebSocket, ev: Event) => unknown) | null,
      protocol: '',
      readyState: 3,
      url: '',
      close: (): void => {},
      send: (_data: string | ArrayBufferLike | Blob | ArrayBufferView): void => {
        throw new DOMException('WebSocket is already in CLOSING or CLOSED state', 'InvalidStateError');
      },
    },
  ) as WebSocket;

  queueMicrotask(() => {
    const event = new Event('close') as CloseEvent;

    Object.defineProperties(
      event,
      {
        code: {value: code, enumerable: true},
        reason: {value: reason, enumerable: true},
        wasClean: {value: true, enumerable: true},
      },
    );
    socket.dispatchEvent(event);
    socket.onclose?.call(socket, event);
  });

  return socket;
};

/** @internal Decodes a `call()` response; shared with the `@mndw/sdk/testing` backend fake. */
export async function decodeCallResponse<T = unknown>(
  id: string,
  response: Response,
  options: BackendCallOptions,
): Promise<T | string | Blob> {
  if (!response.ok) {
    const details = await response.text();

    throw new BackendError(
      `Backend route "${id}" returned HTTP ${response.status}`,
      'HTTP_ERROR',
      id,
      {status: response.status, details},
    );
  }

  const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  const format = options.as
    ?? (mediaType === 'application/json' || mediaType.endsWith('+json')
      ? 'json'
      : mediaType.startsWith('text/')
      ? 'text'
      : 'blob');

  if (format === 'text') {
    return response.text();
  }

  if (format === 'blob') {
    return response.blob();
  }

  const body = await response.text();

  try {
    return JSON.parse(body) as T;
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }

    throw new BackendError(
      `Backend route "${id}" returned invalid JSON`,
      'INVALID_RESPONSE',
      id,
      {status: response.status, details: body},
    );
  }
}

export function createBackendClient(
  pluginName: string,
  descriptor: BackendDescriptor | undefined,
  deps: BackendClientDeps = {},
): BackendClient {
  const ctx: ClientContext = {
    pluginName,
    descriptor,
    fetchImpl: deps.fetch ?? globalThis.fetch.bind(globalThis),
    WebSocketCtor: deps.WebSocketCtor ?? globalThis.WebSocket,
    origin: deps.origin ?? (typeof location !== 'undefined' ? location.origin : 'http://localhost'),
    onUnauthorized: deps.onUnauthorized,
  };

  const notDeclared = (): BackendError =>
    new BackendError(
      `Plugin "${pluginName}" has no backend declared; declare the manifest backend field.`,
      'BACKEND_NOT_DECLARED',
    );

  const fetchRoute = async (id: string, options: BackendFetchOptions = {}): Promise<Response> => {
    if (descriptor === undefined) {
      throw notDeclared();
    }

    const binding = descriptor.routes[id];

    if (!binding) {
      throw new BackendUnknownId(id);
    }

    if (binding.transport !== 'http' || !binding.method) {
      throw new BackendTransportMismatch(id, 'http');
    }

    const blocked = gate(descriptor, id);

    if (blocked) {
      return Promise.reject(blocked);
    }

    return doFetch(ctx, binding, id, options);
  };

  function call<T = unknown>(id: string, options: BackendCallOptions & {as: 'json'}): Promise<T>;
  function call(id: string, options: BackendCallOptions & {as: 'text'}): Promise<string>;
  function call(id: string, options: BackendCallOptions & {as: 'blob'}): Promise<Blob>;
  function call<T = unknown>(id: string, options?: BackendCallOptions): Promise<T | string | Blob>;
  function call<T = unknown>(id: string, options: BackendCallOptions = {}): Promise<T | string | Blob> {
    return fetchRoute(id, options).then((response) => decodeCallResponse<T>(id, response, options));
  }

  return {
    fetch(id: string, options: BackendFetchOptions = {}): Promise<Response> {
      return fetchRoute(id, options);
    },

    call,

    socket(id: string, options: BackendSocketOptions = {}): WebSocket {
      if (descriptor === undefined) {
        throw notDeclared();
      }

      const binding = descriptor.routes[id];

      if (!binding) {
        throw new BackendUnknownId(id);
      }

      if (binding.transport !== 'websocket') {
        throw new BackendTransportMismatch(id, 'websocket');
      }

      const blocked = gate(descriptor, id);

      if (blocked) {
        return closedBackendSocket(
          blocked instanceof BackendDisabled ? BackendSocketCloseCode.disabled : BackendSocketCloseCode.notApproved,
          blocked.code,
        );
      }

      const url = `${wsScheme(ctx.origin)}//${ctx.origin.replace(/^[a-z]+:\/\//, '')}`
        + `/ws/plugins/${ctx.pluginName}/${binding.path}`;
      const protocols = options.protocols ?? binding.protocols;

      return new ctx.WebSocketCtor(url, protocols);
    },

    async status(options: BackendStatusOptions = {}): Promise<BackendStatus> {
      if (descriptor === undefined) {
        throw notDeclared();
      }

      const url = `${ctx.origin}/api/plugins/${ctx.pluginName}/_mndw/status`;

      return ctx.fetchImpl(url, {method: 'GET', signal: options.signal}).then(async (response) => {
        if (!response.ok) {
          if (response.status === 401) {
            ctx.onUnauthorized?.();
          }

          throw new BackendStatusQueryError(
            response.status,
            `Backend status query failed with HTTP ${response.status}`,
          );
        }

        try {
          return backendStatusSchema.parse(await response.json());
        } catch (error) {
          if (options.signal?.aborted) {
            throw error;
          }

          throw new BackendStatusQueryError(response.status, 'Backend status response is invalid');
        }
      });
    },
  };
}
