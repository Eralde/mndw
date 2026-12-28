import type {RciQuery} from '@rci-tools/core';
import type {
  ClientIssue,
  ClientPriorityLevel,
  ClientSchedule,
  ClientSpeedLimit,
  ClientSpeedLimitChange,
  ClientSpeedLimitRange,
} from '@mndw/sdk';
import {isRecord} from '../policies/policies-utils.js';
import {canonicalMac} from './clients-mac.js';

const LOWEST_PRIORITY = 7;
/** The level the device gives a client with no priority of its own. */
export const DEFAULT_PRIORITY = 6;

/** The levels in the native order: 1 is the highest, 6 the device's default. */
export const PRIORITIES: readonly ClientPriorityLevel[] = Object.freeze(
  Array.from(
    {length: LOWEST_PRIORITY},
    (_, index) => Object.freeze({value: index + 1, isDefault: index + 1 === DEFAULT_PRIORITY}),
  ),
);

/** The device refuses a `rate` or an `upstream-rate` outside this range (whole kbit/s). */
export const SPEED_LIMIT_RANGE: ClientSpeedLimitRange = Object.freeze({minKbps: 64, maxKbps: 2500000});

/** The running configuration: current right after a write, unlike `show sc` and the client list. */
export const SPEED_LIMIT_QUERY: RciQuery = {path: 'show.rc.ip.traffic-shape'};

/** The priority a list row reports: a whole number from 1 to 7. Anything else is not known, never the default. */
export function readPriority(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= LOWEST_PRIORITY
    ? value
    : null;
}

/** A rate of a configured limit: a whole number of kbit/s. */
function readRate(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

/** The schedule of a row: absent or empty is "always", text is its id, anything else cannot be read (undefined). */
function readSchedule(value: unknown): string | null | undefined {
  if (value === undefined || value === '') {
    return null;
  }

  return typeof value === 'string' ? value : undefined;
}

/**
 * The rows of the reply of `show rc ip traffic-shape`: `host` holds a list of rows, one row, or is missing when no
 * client is limited. Null when the reply is not a section.
 */
export function parseShapeRows(section: unknown): readonly Record<string, unknown>[] | null {
  if (section === null) {
    return [];
  }

  if (!isRecord(section)) {
    return null;
  }

  const host = section.host;
  const rows: unknown[] = host === undefined || host === null ? [] : Array.isArray(host) ? host : [host];

  return rows.every(isRecord) ? rows : null;
}

/** The limit of a row of `host`, `{mac, rate, upstream-rate?, schedule?}`; null when a member is not in a form this host knows. */
export function limitOfShapeRow(row: Record<string, unknown>): ClientSpeedLimit | null {
  const downloadKbps = readRate(row.rate);
  const uploadKbps = row['upstream-rate'] === undefined ? downloadKbps : readRate(row['upstream-rate']);
  const schedule = readSchedule(row.schedule);

  return downloadKbps === null || uploadKbps === null || schedule === undefined
    ? null
    : {kind: 'limited', downloadKbps, uploadKbps, schedule};
}

/** The limit of one client in the rows of `show rc ip traffic-shape`: no row is no limit. */
export function limitOfShapeRows(rows: readonly Record<string, unknown>[], mac: string): ClientSpeedLimit | null {
  const row = rows.find((candidate) => canonicalMac(candidate.mac) === mac);

  return row === undefined ? {kind: 'none'} : limitOfShapeRow(row);
}

function readCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * The limit a client list row shows, for a device that does not answer `show rc`. The list can show the old rates for
 * a moment after a write. `tx` is the download and `rx` the upload. A limit of one direction only, and a scheduled
 * limit whose rates the list does not show, are not known.
 */
export function limitOfListRow(host: Record<string, unknown>): ClientSpeedLimit | null {
  const shape = host['traffic-shape'];

  if (!isRecord(shape)) {
    return null;
  }

  const upload = readCount(shape.rx);
  const download = readCount(shape.tx);
  const schedule = readSchedule(shape.schedule);

  if (upload === null || download === null || schedule === undefined) {
    return null;
  }

  if (upload === 0 && download === 0) {
    return schedule === null ? {kind: 'none'} : null;
  }

  return upload > 0 && download > 0 ? {kind: 'limited', downloadKbps: download, uploadKbps: upload, schedule} : null;
}

/** The limit a change leaves, or null when it names no download rate to write. `current` is what the device holds. */
export function resolveSpeedLimit(
  current: ClientSpeedLimit | null,
  change: ClientSpeedLimitChange,
): ClientSpeedLimit | null {
  if (change.kind === 'none') {
    return {kind: 'none'};
  }

  const kept = current?.kind === 'limited' ? current : null;
  const downloadKbps = change.downloadKbps ?? kept?.downloadKbps;

  if (downloadKbps === undefined) {
    return null;
  }

  return {
    kind: 'limited',
    downloadKbps,
    uploadKbps: change.uploadKbps ?? kept?.uploadKbps ?? downloadKbps,
    schedule: change.schedule === undefined ? kept?.schedule ?? null : change.schedule,
  };
}

export function sameSpeedLimit(left: ClientSpeedLimit, right: ClientSpeedLimit): boolean {
  if (left.kind === 'none' || right.kind === 'none') {
    return left.kind === right.kind;
  }

  return left.downloadKbps === right.downloadKbps && left.uploadKbps === right.uploadKbps
    && left.schedule === right.schedule;
}

function isRate(value: number): boolean {
  return Number.isInteger(value) && value >= SPEED_LIMIT_RANGE.minKbps && value <= SPEED_LIMIT_RANGE.maxKbps;
}

type Found = Pick<ClientIssue, 'code' | 'part'> | null;

/**
 * What is wrong with a speed limit change, for `validate()`. `current` is the limit the caller's settings hold and
 * `schedules` the device's: a member that is left out is kept, so it is resolved against `current`.
 */
export function speedLimitIssue(
  limit: unknown,
  current: ClientSpeedLimit | null,
  schedules: readonly ClientSchedule[],
): Found {
  if (!isRecord(limit) || (limit.kind !== 'none' && limit.kind !== 'limited')) {
    return {code: 'UNKNOWN_CHANGE'};
  }

  if (limit.kind === 'none') {
    return null;
  }

  const {downloadKbps, uploadKbps, schedule} = limit;

  if (
    [downloadKbps, uploadKbps].some((rate) => rate !== undefined && typeof rate !== 'number')
    || (schedule !== undefined && schedule !== null && typeof schedule !== 'string')
  ) {
    return {code: 'UNKNOWN_CHANGE'};
  }

  if (typeof downloadKbps === 'number' && !isRate(downloadKbps)) {
    return {code: 'SPEED_INVALID', part: 'download'};
  }

  if (typeof uploadKbps === 'number' && !isRate(uploadKbps)) {
    return {code: 'SPEED_INVALID', part: 'upload'};
  }

  if (current === null && [downloadKbps, uploadKbps, schedule].includes(undefined)) {
    return {code: 'SPEED_UNREADABLE'};
  }

  if (downloadKbps === undefined && current?.kind !== 'limited') {
    return {code: 'SPEED_INVALID', part: 'download'};
  }

  // The schedule the limit has already is kept as it is, listed or not.
  const own = current?.kind === 'limited' ? current.schedule : null;

  return typeof schedule === 'string' && schedule !== own && !schedules.some(({id}) => id === schedule)
    ? {code: 'UNKNOWN_SCHEDULE'}
    : null;
}

/** `ip hotspot host`: its own row, so the access, the schedule and the policy are not touched. */
export function buildPriorityQueries(mac: string, priority: number): RciQuery[] {
  return [{path: 'ip.hotspot.host', data: {mac, priority}}];
}

/**
 * `ip traffic-shape host`: always the whole limit, because the device drops an upload rate or a schedule that the
 * body leaves out. `asymmetric` must be `true`: a number there is ignored without a word.
 */
export function buildSpeedLimitQueries(mac: string, limit: ClientSpeedLimit): RciQuery[] {
  if (limit.kind === 'none') {
    return [{path: 'ip.traffic-shape.host', data: {mac, no: true}}];
  }

  const data: Record<string, unknown> = {mac, rate: limit.downloadKbps};

  if (limit.uploadKbps !== limit.downloadKbps) {
    data.asymmetric = true;
    data['upstream-rate'] = limit.uploadKbps;
  }

  if (limit.schedule !== null) {
    data.schedule = limit.schedule;
  }

  return [{path: 'ip.traffic-shape.host', data}];
}
