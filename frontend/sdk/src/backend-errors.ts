import type {PersistentRciCapability} from './capabilities.js';
import type {DaemonErrorCode} from './daemon-error-code.generated.js';
import {ERROR_BRAND, isBrandedInstance} from './error-brand.js';

// Plugin-facing values of the backend client. Kept free of Zod so a plugin bundle that imports an error class
// does not pull in the schemas of `backend-client.ts`, which only the host reaches.

export interface BackendBlocker {
  capability: PersistentRciCapability;
  reason: string;
  prerequisite?: string;
}

/** Returns true for an intentional daemon maintenance close; callers must show
 * an explicit reconnect affordance and never silently recreate the socket. */
export const isBackendMaintenanceClose = (event: Pick<CloseEvent, 'code' | 'reason'>): boolean => {
  return event.code === 1012 && event.reason.toLowerCase() === 'mndw updating';
};

/** Application close codes reserved for mndw when a declared WebSocket route cannot open. */
export const BackendSocketCloseCode = Object.freeze(
  {
    notApproved: 4001,
    disabled: 4002,
    backendStarting: 4003,
    backendUnavailable: 4004,
    backendIncompatible: 4005,
    backendMaintenance: 4006,
    backendBlocked: 4007,
    badGateway: 4008,
    // Reserved; mndw does not send this close code yet.
    backendBusy: 4009,
  } as const,
);

// ------------------------------------
// Typed errors
// ------------------------------------

type CheckedDaemonErrorCode<T extends DaemonErrorCode> = T;

/** Daemon errors the backend client recognizes and can expose to plugins. */
export type DaemonBackendErrorCode = CheckedDaemonErrorCode<
  | 'DISABLED'
  | 'NOT_APPROVED'
  | 'ROUTE_NOT_FOUND'
  | 'BACKEND_STARTING'
  | 'BACKEND_UNAVAILABLE'
  | 'BACKEND_INCOMPATIBLE'
  | 'BACKEND_MAINTENANCE'
  | 'BACKEND_BLOCKED'
  | 'BAD_GATEWAY'
  | 'BAD_REQUEST'
  | 'INTERNAL'
  | 'SERVER_BUSY'
  | 'REQUEST_TIMEOUT'
  | 'SCRIPT_FAILED'
  | 'SCRIPT_TIMEOUT'
  | 'BACKEND_BUSY'
  | 'BACKEND_BODY_TOO_LARGE'
  | 'BACKEND_OUTPUT_TOO_LARGE'
  | 'CSRF_REQUIRED'
  | 'UNAUTHORIZED'
>;

export type BackendErrorCode =
  | DaemonBackendErrorCode
  | 'UNKNOWN_ID'
  | 'BACKEND_NOT_DECLARED'
  | 'TRANSPORT_MISMATCH'
  | 'STATUS_QUERY_FAILED'
  | 'HTTP_ERROR'
  | 'INVALID_RESPONSE';

/** @internal Constructor options of the backend errors; not re-exported from the package entry. */
export interface BackendErrorOptions {
  status?: number;
  retryable?: boolean;
  details?: unknown;
}

const RETRYABLE_CODES = new Set<BackendErrorCode>([
  'BACKEND_BUSY',
  'BACKEND_STARTING',
  'BACKEND_UNAVAILABLE',
  'BACKEND_MAINTENANCE',
  'BAD_GATEWAY',
  'SERVER_BUSY',
  'REQUEST_TIMEOUT',
  'SCRIPT_TIMEOUT',
  'STATUS_QUERY_FAILED',
]);

const isRetryable = (code: BackendErrorCode, status?: number): boolean => {
  if (code === 'HTTP_ERROR') {
    return status === 408 || status === 425 || status === 429 || (status !== undefined && status >= 500);
  }

  return RETRYABLE_CODES.has(code);
};

export class BackendError extends Error {
  /** @internal */
  public static readonly [ERROR_BRAND]: string = 'BackendError';

  /** @internal */
  public static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  public readonly id: string | undefined;
  public readonly code: BackendErrorCode;
  public readonly status: number | undefined;
  public readonly retryable: boolean;
  public readonly details: unknown;

  constructor(message: string, code: BackendErrorCode, id?: string, options: BackendErrorOptions = {}) {
    super(message);

    this.name = 'BackendError';
    this.code = code;
    this.id = id;
    this.status = options.status;
    this.retryable = options.retryable ?? isRetryable(code, options.status);
    this.details = options.details;
  }
}

export class BackendUnknownId extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendUnknownId';

  public override readonly code: 'UNKNOWN_ID' | 'ROUTE_NOT_FOUND';

  constructor(id: string, options: BackendErrorOptions & {code?: 'UNKNOWN_ID' | 'ROUTE_NOT_FOUND'} = {}) {
    const code = options.code ?? 'UNKNOWN_ID';

    super(`Unknown backend binding id: "${id}"`, code, id, options);

    this.code = code;
    this.name = 'BackendUnknownId';
  }
}

export class BackendNotApproved extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendNotApproved';

  public override readonly code = 'NOT_APPROVED';

  constructor(id: string, options: BackendErrorOptions = {}) {
    super(`Backend "${id}" is not approved`, 'NOT_APPROVED', id, options);

    this.name = 'BackendNotApproved';
  }
}

export class BackendDisabled extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendDisabled';

  public override readonly code = 'DISABLED';

  constructor(id: string, options: BackendErrorOptions = {}) {
    super(`Backend "${id}" is disabled`, 'DISABLED', id, options);

    this.name = 'BackendDisabled';
  }
}

export class BackendTransportMismatch extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendTransportMismatch';

  public override readonly code = 'TRANSPORT_MISMATCH';

  constructor(id: string, public readonly expected: 'http' | 'websocket', options: BackendErrorOptions = {}) {
    super(`Backend route "${id}" is not an ${expected} route`, 'TRANSPORT_MISMATCH', id, options);

    this.name = 'BackendTransportMismatch';
  }
}

export class BackendStarting extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendStarting';

  public override readonly code = 'BACKEND_STARTING';

  constructor(
    id: string,
    public readonly retryAfterSeconds: number | null,
    options: BackendErrorOptions = {},
  ) {
    super(`Backend "${id}" is starting`, 'BACKEND_STARTING', id, options);

    this.name = 'BackendStarting';
  }
}

export class BackendUnavailable extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendUnavailable';

  public override readonly code = 'BACKEND_UNAVAILABLE';

  constructor(id: string, options: BackendErrorOptions = {}) {
    super(`Backend "${id}" is unavailable`, 'BACKEND_UNAVAILABLE', id, options);

    this.name = 'BackendUnavailable';
  }
}

export class BackendIncompatible extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendIncompatible';

  public override readonly code = 'BACKEND_INCOMPATIBLE';

  constructor(id: string, options: BackendErrorOptions = {}) {
    super(`Backend "${id}" is incompatible`, 'BACKEND_INCOMPATIBLE', id, options);

    this.name = 'BackendIncompatible';
  }
}

export class BackendMaintenance extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendMaintenance';

  public override readonly code = 'BACKEND_MAINTENANCE';

  constructor(
    id: string,
    public readonly retryAfterSeconds: number | null,
    options: BackendErrorOptions = {},
  ) {
    super(`Backend "${id}" is under maintenance`, 'BACKEND_MAINTENANCE', id, options);

    this.name = 'BackendMaintenance';
  }
}

export class BackendBlocked extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendBlocked';

  public override readonly code = 'BACKEND_BLOCKED';

  constructor(
    id: string,
    public readonly blockers: BackendBlocker[],
    public readonly retryAfterSeconds: number | null,
    options: BackendErrorOptions = {},
  ) {
    super(`Backend "${id}" is blocked on an unmet activation prerequisite`, 'BACKEND_BLOCKED', id, options);

    this.name = 'BackendBlocked';
  }
}

export class BackendBadGateway extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendBadGateway';

  public override readonly code = 'BAD_GATEWAY';

  constructor(id: string, options: BackendErrorOptions = {}) {
    super(`Backend "${id}" returned a bad gateway response`, 'BAD_GATEWAY', id, options);

    this.name = 'BackendBadGateway';
  }
}

export class BackendStatusQueryError extends BackendError {
  /** @internal */
  public static override readonly [ERROR_BRAND]: string = 'BackendStatusQueryError';

  public override readonly code = 'STATUS_QUERY_FAILED';

  constructor(public readonly httpStatus: number | null, message: string) {
    super(message, 'STATUS_QUERY_FAILED', undefined, {status: httpStatus ?? undefined});

    this.name = 'BackendStatusQueryError';
  }
}

/** Converts a daemon WebSocket failure close into the matching typed `fetch()` error, or returns `undefined`
 * for other closes.
 */
export const backendSocketCloseError = (
  event: Pick<CloseEvent, 'code' | 'reason'>,
  id: string,
): BackendError | undefined => {
  switch (event.code) {
    case BackendSocketCloseCode.notApproved:
      return event.reason === 'NOT_APPROVED' ? new BackendNotApproved(id, {status: 403}) : undefined;
    case BackendSocketCloseCode.disabled:
      return event.reason === 'DISABLED' ? new BackendDisabled(id, {status: 403}) : undefined;
    case BackendSocketCloseCode.backendStarting:
      return event.reason === 'BACKEND_STARTING' ? new BackendStarting(id, null, {status: 503}) : undefined;
    case BackendSocketCloseCode.backendUnavailable:
      return event.reason === 'BACKEND_UNAVAILABLE' ? new BackendUnavailable(id, {status: 503}) : undefined;
    case BackendSocketCloseCode.backendIncompatible:
      return event.reason === 'BACKEND_INCOMPATIBLE' ? new BackendIncompatible(id, {status: 503}) : undefined;
    case BackendSocketCloseCode.backendMaintenance:
      return event.reason === 'BACKEND_MAINTENANCE' ? new BackendMaintenance(id, null, {status: 503}) : undefined;
    case BackendSocketCloseCode.backendBlocked:
      return event.reason === 'BACKEND_BLOCKED' ? new BackendBlocked(id, [], null, {status: 503}) : undefined;
    case BackendSocketCloseCode.badGateway:
      return event.reason === 'BAD_GATEWAY' ? new BackendBadGateway(id, {status: 502}) : undefined;
    case BackendSocketCloseCode.backendBusy:
      return event.reason === 'BACKEND_BUSY'
        ? new BackendError('Backend is busy', 'BACKEND_BUSY', id, {status: 429})
        : undefined;
    default:
      return undefined;
  }
};
