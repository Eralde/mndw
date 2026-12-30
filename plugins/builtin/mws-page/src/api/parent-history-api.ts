import {type BackendClient, BackendError} from '@mndw/sdk';
import {MwsApiParseError, normalizeMac} from './normalize';

/** How long one `history` request may take before it is given up. */
export const PARENT_HISTORY_REQUEST_TIMEOUT_MS = 10_000;

export type ParentHistoryState = 'ok' | 'starting' | 'unavailable';
/**
 * `reboot` is a reboot that mndw sent to the extender. It is not one of the controller's own observations: `mwsd` keeps
 * it in a list of its own (`reboots`), and the decoder merges it into `events` by time.
 */
export type ParentEventKind = 'parent' | 'offline' | 'online' | 'reconnect' | 'reboot';
export type ParentLinkType = 'wired' | 'wireless';

/** The link right after an event; every number is `null` when the controller did not report it. */
export interface ParentLink {
  readonly type: ParentLinkType | null;
  readonly rssi: number | null;
  readonly txrate: number | null;
  readonly speed: number | null;
  readonly cost: number | null;
}

export interface ParentEvent {
  /** Unix seconds. */
  readonly t: number;
  readonly mac: string;
  readonly kind: ParentEventKind;
  readonly from: string | null;
  readonly to: string | null;
  readonly link: ParentLink;
  /** The router clock was wrong when it happened; `t` is the time of the first valid poll after it. */
  readonly late: boolean;
}

/** One parent an extender has used within the retention period. */
export interface ParentUsage {
  readonly mac: string;
  readonly minutes: number;
  /** Median over the last 60 samples taken while this parent was in use. */
  readonly rssiMedian: number | null;
  readonly txrateMedian: number | null;
  /** Unix seconds; 0 while the router clock was wrong. */
  readonly lastUsedAt: number;
}

export interface ParentNodeHistory {
  /** The current parent's MAC; `null` while the extender is offline. */
  readonly parent: string | null;
  readonly linkType: ParentLinkType | null;
  /** Unix seconds since the current parent was in use; 0 when unknown (offline, or the router clock was wrong). */
  readonly since: number;
  /** Median over the last 10 samples (10 minutes) of the current link. */
  readonly recent: {
    readonly rssiMedian: number | null;
    readonly txrateMedian: number | null;
    readonly samples: number;
  };
  readonly parents: readonly ParentUsage[];
}

export interface ParentHistory {
  readonly state: ParentHistoryState;
  /** Unix seconds; `null` until a poll with a valid router clock was recorded. */
  readonly since: number | null;
  readonly events: readonly ParentEvent[];
  /** By the extender's normalized MAC. */
  readonly nodes: ReadonlyMap<string, ParentNodeHistory>;
}

/**
 * `extra-features-off`: there is no usable `mwsd` backend (not declared, not approved, disabled, blocked or
 * incompatible), so there is no history and nothing is recorded. `error`: the route failed or answered something that is
 * not a history.
 */
export type ParentHistoryResult =
  | {readonly kind: 'loaded'; readonly history: ParentHistory}
  | {readonly kind: 'extra-features-off'}
  | {readonly kind: 'error'};

const EXTRA_FEATURES_OFF_CODES: ReadonlySet<string> = new Set([
  'DISABLED',
  'NOT_APPROVED',
  'BACKEND_INCOMPATIBLE',
  'BACKEND_BLOCKED',
]);
const STARTING_CODES: ReadonlySet<string> = new Set(['BACKEND_STARTING', 'BACKEND_MAINTENANCE']);
const STATES: ReadonlySet<string> = new Set<ParentHistoryState>(['ok', 'starting', 'unavailable']);
/** The kinds `events` may carry. A `reboot` there would be a contract break, so it stays an error. */
const EVENT_KINDS: ReadonlySet<string> = new Set<ParentEventKind>(['parent', 'offline', 'online', 'reconnect']);
const LINK_TYPES: ReadonlySet<string> = new Set<ParentLinkType>(['wired', 'wireless']);

const fail = (what: string): never => {
  throw new MwsApiParseError(`invalid parent history: ${what}`);
};

const asRecord = (value: unknown, what: string): Record<string, unknown> => {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : fail(what);
};

const asArray = (value: unknown, what: string): unknown[] => {
  return Array.isArray(value) ? value : fail(what);
};

const asNumber = (value: unknown, what: string): number => {
  return typeof value === 'number' && Number.isFinite(value) ? value : fail(what);
};

const asOptionalNumber = (value: unknown, what: string): number | null => {
  return value === undefined || value === null ? null : asNumber(value, what);
};

const asCount = (value: unknown, what: string): number => {
  const count = asNumber(value, what);

  return Number.isInteger(count) && count >= 0 ? count : fail(what);
};

const asSeconds = asCount;

const asMac = (value: unknown, what: string): string => {
  if (typeof value !== 'string') {
    return fail(what);
  }

  try {
    return normalizeMac(value);
  } catch {
    return fail(what);
  }
};

const asOptionalMac = (value: unknown, what: string): string | null => {
  return value === undefined || value === null || value === '' ? null : asMac(value, what);
};

const asLinkType = (value: unknown, what: string): ParentLinkType | null => {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  return typeof value === 'string' && LINK_TYPES.has(value) ? value as ParentLinkType : fail(what);
};

const decodeLink = (value: unknown, what: string): ParentLink => {
  const link = asRecord(value ?? {}, what);

  return {
    type: asLinkType(link.type, `${what}.type`),
    rssi: asOptionalNumber(link.rssi, `${what}.rssi`),
    txrate: asOptionalNumber(link.txrate, `${what}.txrate`),
    speed: asOptionalNumber(link.speed, `${what}.speed`),
    cost: asOptionalNumber(link.cost, `${what}.cost`),
  };
};

const decodeEvent = (value: unknown, index: number): ParentEvent => {
  const what = `events[${index}]`;
  const event = asRecord(value, what);
  const kind = event.kind;

  if (typeof kind !== 'string' || !EVENT_KINDS.has(kind)) {
    return fail(`${what}.kind`);
  }

  if (event.late !== undefined && typeof event.late !== 'boolean') {
    return fail(`${what}.late`);
  }

  return {
    t: asSeconds(event.t, `${what}.t`),
    mac: asMac(event.mac, `${what}.mac`),
    kind: kind as ParentEventKind,
    from: asOptionalMac(event.from, `${what}.from`),
    to: asOptionalMac(event.to, `${what}.to`),
    link: decodeLink(event.link, `${what}.link`),
    late: event.late === true,
  };
};

const decodeReboot = (value: unknown, index: number): ParentEvent => {
  const what = `reboots[${index}]`;
  const reboot = asRecord(value, what);

  if (reboot.late !== undefined && typeof reboot.late !== 'boolean') {
    return fail(`${what}.late`);
  }

  return {
    t: asSeconds(reboot.t, `${what}.t`),
    mac: asMac(reboot.mac, `${what}.mac`),
    kind: 'reboot',
    from: null,
    to: null,
    link: decodeLink(undefined, `${what}.link`),
    late: reboot.late === true,
  };
};

/**
 * The events in time order, the reboots among them. A reboot comes before an event of the same second: the
 * `offline` that follows it is its consequence.
 */
const mergeByTime = (events: readonly ParentEvent[], reboots: readonly ParentEvent[]): ParentEvent[] => {
  return [...reboots, ...events].sort((left, right) => left.t - right.t);
};

const decodeUsage = (value: unknown, what: string): ParentUsage => {
  const usage = asRecord(value, what);
  const minutes = asNumber(usage.minutes, `${what}.minutes`);

  if (minutes < 0) {
    return fail(`${what}.minutes`);
  }

  return {
    mac: asMac(usage.mac, `${what}.mac`),
    minutes,
    rssiMedian: asOptionalNumber(usage.rssiMedian, `${what}.rssiMedian`),
    txrateMedian: asOptionalNumber(usage.txrateMedian, `${what}.txrateMedian`),
    lastUsedAt: asSeconds(usage.lastUsedAt, `${what}.lastUsedAt`),
  };
};

const decodeNode = (value: unknown, what: string): ParentNodeHistory => {
  const node = asRecord(value, what);
  const recent = asRecord(node.recent, `${what}.recent`);

  return {
    parent: asOptionalMac(node.parent, `${what}.parent`),
    linkType: asLinkType(node.linkType, `${what}.linkType`),
    since: asSeconds(node.since, `${what}.since`),
    recent: {
      rssiMedian: asOptionalNumber(recent.rssiMedian, `${what}.recent.rssiMedian`),
      txrateMedian: asOptionalNumber(recent.txrateMedian, `${what}.recent.txrateMedian`),
      samples: asCount(recent.samples, `${what}.recent.samples`),
    },
    parents: asArray(node.parents, `${what}.parents`).map((usage, index) =>
      decodeUsage(usage, `${what}.parents[${index}]`)
    ),
  };
};

/** An answer for a backend that is still starting: no history yet, and no error. */
export const startingParentHistory = (): ParentHistory => {
  return {state: 'starting', since: null, events: [], nodes: new Map()};
};

/** Strict decoder for the `history` route's JSON. Throws `MwsApiParseError` on anything that is not that shape. */
export function decodeParentHistory(value: unknown): ParentHistory {
  const body = asRecord(value, 'answer');
  const state = body.state;

  if (typeof state !== 'string' || !STATES.has(state)) {
    return fail('state');
  }

  const nodes = new Map<string, ParentNodeHistory>();

  for (const [key, node] of Object.entries(asRecord(body.nodes, 'nodes'))) {
    nodes.set(asMac(key, 'nodes key'), decodeNode(node, `nodes[${key}]`));
  }

  // An older `mwsd` sends no `reboots`.
  const reboots = body.reboots === undefined || body.reboots === null
    ? []
    : asArray(body.reboots, 'reboots').map(decodeReboot);

  return {
    state: state as ParentHistoryState,
    since: body.since === null || body.since === undefined ? null : asSeconds(body.since, 'since'),
    events: mergeByTime(asArray(body.events, 'events').map(decodeEvent), reboots),
    nodes,
  };
}

const backendCode = (error: unknown): string | null => {
  return error instanceof BackendError ? error.code : null;
};

/**
 * Reads `GET history` from `mwsd`. It never rejects: a missing backend and the backend errors that mean "extra
 * features are off" give `extra-features-off`; a starting backend gives a `starting` history; every other failure,
 * including a malformed answer, a timeout and an abort, gives `error`.
 */
export async function fetchParentHistory(
  backend: BackendClient | null,
  options: {readonly signal?: AbortSignal; readonly timeoutMs?: number} = {},
): Promise<ParentHistoryResult> {
  if (backend === null) {
    return {kind: 'extra-features-off'};
  }

  const controller = new AbortController();
  const abort = (): void => controller.abort(options.signal?.reason);
  const timer = setTimeout(
    () => controller.abort(new Error('parent history request timed out')),
    options.timeoutMs ?? PARENT_HISTORY_REQUEST_TIMEOUT_MS,
  );

  if (options.signal?.aborted === true) {
    abort();
  }

  options.signal?.addEventListener('abort', abort, {once: true});

  try {
    const value = await backend.call<unknown>('history', {as: 'json', signal: controller.signal});

    return {kind: 'loaded', history: decodeParentHistory(value)};
  } catch (error) {
    const code = backendCode(error);

    if (code !== null && EXTRA_FEATURES_OFF_CODES.has(code)) {
      return {kind: 'extra-features-off'};
    }

    if (code !== null && STARTING_CODES.has(code)) {
      return {kind: 'loaded', history: startingParentHistory()};
    }

    return {kind: 'error'};
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}
