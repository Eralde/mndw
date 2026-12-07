export type Probe = {address: string; rttMs: number} | {timeout: true};

export interface Hop {
  ttl: number;
  probes: Probe[];
}

export type DoneStatus = 'completed' | 'stopped' | 'timeout' | 'failed';
export type ErrorCode = 'INVALID_INPUT' | 'BUSY' | 'MISSING_TOOL';

export type ServerMessage =
  | {type: 'started'; host: string; maxHops: number}
  | {type: 'hop'; ttl: number; probes: Probe[]}
  | {type: 'tick'; elapsedMs: number}
  | {type: 'done'; status: DoneStatus; hops: number; durationMs: number; message?: string}
  | {type: 'error'; code: ErrorCode; message: string};

export interface LastResult {
  host: string;
  status: DoneStatus;
  durationMs: number;
  hops: Hop[];
  message?: string;
}

const DONE_STATUSES: readonly DoneStatus[] = ['completed', 'stopped', 'timeout', 'failed'];
const ERROR_CODES: readonly ErrorCode[] = ['INVALID_INPUT', 'BUSY', 'MISSING_TOOL'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isDoneStatus(value: unknown): value is DoneStatus {
  return typeof value === 'string' && DONE_STATUSES.includes(value as DoneStatus);
}

function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && ERROR_CODES.includes(value as ErrorCode);
}

function parseProbe(value: unknown): Probe | null {
  if (!isRecord(value)) {
    return null;
  }

  if (value.timeout === true) {
    return {timeout: true};
  }

  if (typeof value.address === 'string' && isFiniteNumber(value.rttMs)) {
    return {address: value.address, rttMs: value.rttMs};
  }

  return null;
}

function parseHop(value: unknown): Hop | null {
  if (!isRecord(value) || !Number.isInteger(value.ttl) || (value.ttl as number) < 1 || !Array.isArray(value.probes)) {
    return null;
  }

  const probes: Probe[] = [];

  for (const rawProbe of value.probes) {
    const probe = parseProbe(rawProbe);

    if (probe === null) {
      return null;
    }

    probes.push(probe);
  }

  return {ttl: value.ttl as number, probes};
}

function parseHops(value: unknown): Hop[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  const hops: Hop[] = [];

  for (const item of value) {
    const hop = parseHop(item);

    if (hop === null) {
      return null;
    }

    hops.push(hop);
  }

  return hops;
}

export function parseServerMessage(value: unknown): ServerMessage | null {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return null;
  }

  switch (value.type) {
    case 'started':
      if (
        typeof value.host === 'string'
        && Number.isInteger(value.maxHops)
        && (value.maxHops as number) >= 1
      ) {
        return {type: 'started', host: value.host, maxHops: value.maxHops as number};
      }

      return null;
    case 'hop': {
      const hop = parseHop(value);

      return hop === null ? null : {type: 'hop', ...hop};
    }
    case 'tick':
      return isFiniteNumber(value.elapsedMs) && value.elapsedMs >= 0
        ? {type: 'tick', elapsedMs: value.elapsedMs}
        : null;
    case 'done':
      if (
        !isDoneStatus(value.status)
        || !Number.isInteger(value.hops)
        || (value.hops as number) < 0
        || !isFiniteNumber(value.durationMs)
        || value.durationMs < 0
        || (value.message !== undefined && typeof value.message !== 'string')
      ) {
        return null;
      }

      return value.message === undefined
        ? {
          type: 'done',
          status: value.status,
          hops: value.hops as number,
          durationMs: value.durationMs,
        }
        : {
          type: 'done',
          status: value.status,
          hops: value.hops as number,
          durationMs: value.durationMs,
          message: value.message,
        };
    case 'error':
      return isErrorCode(value.code) && typeof value.message === 'string'
        ? {type: 'error', code: value.code, message: value.message}
        : null;
    default:
      return null;
  }
}

function parseLastResultValue(value: unknown): LastResult | null {
  if (
    !isRecord(value)
    || typeof value.host !== 'string'
    || !isDoneStatus(value.status)
    || !isFiniteNumber(value.durationMs)
    || value.durationMs < 0
    || (value.message !== undefined && typeof value.message !== 'string')
  ) {
    return null;
  }

  const hops = parseHops(value.hops);

  if (hops === null) {
    return null;
  }

  return value.message === undefined
    ? {host: value.host, status: value.status, durationMs: value.durationMs, hops}
    : {host: value.host, status: value.status, durationMs: value.durationMs, hops, message: value.message};
}

export function parseLastResult(statePayload: unknown): LastResult | null {
  if (!isRecord(statePayload) || statePayload.last === null) {
    return null;
  }

  return parseLastResultValue(statePayload.last);
}
