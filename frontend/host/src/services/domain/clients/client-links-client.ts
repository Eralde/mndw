import type {ClientNode, RememberedLink} from '@mndw/sdk';
import {CLIENT_LINKS_URL} from '../../../constants.js';
import {isNonEmptyString, isRecord} from '../../json.js';
import {HostApiError, type RestClientOptions, createRestClient, malformedApiResponse} from '../../rest.js';

const MAC_PATTERN = /^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/;

/** What `mndwd` kept, as the host uses it: the state of the memory and the links by MAC. */
export interface ClientLinksReading {
  /** `off`: the extra features are off, so `entries` is empty whatever the file holds. */
  readonly state: 'on' | 'off';
  /** Epoch ms of the last read of the device list; null before the first one. */
  readonly updatedAt: number | null;
  readonly entries: ReadonlyMap<string, RememberedLink>;
}

export interface ClientLinksClient {
  read(signal?: AbortSignal): Promise<ClientLinksReading>;
  /** Empties the memory and its file, also while the extra features are off. */
  forget(signal?: AbortSignal): Promise<void>;
}

export class ClientLinksError extends HostApiError {
  constructor(message: string, code: string, detail?: unknown, status?: number) {
    super(message, code, detail, status);

    this.name = 'ClientLinksError';
  }
}

const makeClientLinksError = (message: string, code: string, detail?: unknown, status?: number): ClientLinksError => {
  return new ClientLinksError(message, code, detail, status);
};

function nodeOf(value: unknown): ClientNode | null {
  if (!isRecord(value)) {
    return null;
  }

  if (value.kind === 'controller') {
    return {kind: 'controller'};
  }

  return value.kind === 'extender' && isNonEmptyString(value.cid) ? {kind: 'extender', cid: value.cid} : null;
}

function bandOf(value: unknown): RememberedLink['band'] | undefined {
  if (value === undefined) {
    return null;
  }

  return value === '2.4' || value === '5' || value === '6' ? value : undefined;
}

/** One entry, or null for a row the host cannot use: it is left out and the other rows stay. */
function entryOf(value: unknown): [string, RememberedLink] | null {
  if (!isRecord(value) || typeof value.mac !== 'string' || !MAC_PATTERN.test(value.mac)) {
    return null;
  }

  const node = nodeOf(value.node);
  const band = bandOf(value.band);

  if (
    (value.kind !== 'wired' && value.kind !== 'wifi') || node === null || band === undefined
    || typeof value.lastSeen !== 'number' || !Number.isFinite(value.lastSeen)
  ) {
    return null;
  }

  return [value.mac, {
    kind: value.kind,
    node,
    port: isNonEmptyString(value.port) ? value.port : null,
    band,
    seenAt: value.lastSeen,
  }];
}

function updatedAtOf(value: unknown): number | null | undefined {
  if (value === null) {
    return null;
  }

  const time = typeof value === 'string' ? Date.parse(value) : Number.NaN;

  return Number.isNaN(time) ? undefined : time;
}

/** Throws the client's malformed-answer error when the body is not `{state, updatedAt, entries}`. */
export function decodeClientLinks(body: unknown): ClientLinksReading {
  if (!isRecord(body) || (body.state !== 'on' && body.state !== 'off') || !Array.isArray(body.entries)) {
    throw malformedApiResponse(makeClientLinksError);
  }

  const updatedAt = updatedAtOf(body.updatedAt);

  if (updatedAt === undefined) {
    throw malformedApiResponse(makeClientLinksError);
  }

  const entries = new Map<string, RememberedLink>();

  for (const value of body.entries) {
    const entry = entryOf(value);

    // The daemon lists the newest first and keeps one entry per MAC; the first one wins if a second shows up.
    if (entry !== null && !entries.has(entry[0])) {
      entries.set(entry[0], entry[1]);
    }
  }

  return {state: body.state, updatedAt, entries: body.state === 'off' ? new Map() : entries};
}

export function createClientLinksClient(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  restOptions: RestClientOptions = {},
): ClientLinksClient {
  // The background read has no session guard: `mndwd` also answers 401 when the device did not answer its own check,
  // and one failed read of a memory must not end the login. A login that really ended shows in the RCI reads.
  const backgroundRest = createRestClient(fetchImpl, makeClientLinksError);
  const rest = createRestClient(fetchImpl, makeClientLinksError, restOptions);

  return {
    async read(signal?: AbortSignal): Promise<ClientLinksReading> {
      return decodeClientLinks(await backgroundRest.request(CLIENT_LINKS_URL, {method: 'GET', signal}));
    },

    async forget(signal?: AbortSignal): Promise<void> {
      await rest.request(CLIENT_LINKS_URL, {method: 'DELETE', signal, response: 'raw'});
    },
  };
}
