import type {RciQuery} from '@rci-tools/core';
import type {ClientPriorityLevel, ClientSpeedLimitRange} from '@mndw/sdk';
import {isRecord} from '../policies/policies-utils.js';
import type {HostAccessRow} from './clients-access.js';

const LOWEST_PRIORITY = 7;
const DEFAULT_PRIORITY = 6;

/** The levels in the native order: 1 is the highest, 6 the device's default. */
export const PRIORITIES: readonly ClientPriorityLevel[] = Object.freeze(
  Array.from(
    {length: LOWEST_PRIORITY},
    (_, index) => Object.freeze({value: index + 1, isDefault: index + 1 === DEFAULT_PRIORITY}),
  ),
);

/** The device refuses a `rate` outside this range (whole kbit/s). */
export const SPEED_LIMIT_RANGE: ClientSpeedLimitRange = Object.freeze({minKbps: 64, maxKbps: 2500000});

/** The priority a list row reports: a whole number from 1 to 7. Anything else is not known, never the default. */
export function readPriority(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= LOWEST_PRIORITY
    ? value
    : null;
}

/** One direction of `traffic-shape`: a whole, non-negative number of kbit/s; 0 is "no limit". */
export function readRate(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * The `rx` and `tx` of the `traffic-shape` object of a list row; null for a row without one, and for a limit that
 * works by a schedule (what the list shows outside its hours, and what a write of a rate does to it, is not known).
 */
export function readTrafficShape(host: Record<string, unknown>): Pick<HostAccessRow, 'rx' | 'tx'> {
  const shape = host['traffic-shape'];

  if (!isRecord(shape) || (shape.schedule !== undefined && shape.schedule !== '')) {
    return {rx: null, tx: null};
  }

  return {rx: readRate(shape.rx), tx: readRate(shape.tx)};
}

/**
 * The speed limit a row shows, in kbit/s; 0 for none. One `rate` sets both directions, so the two normally agree.
 * When they differ the download rate is shown, as the native dialog does and a save sets both to it; a download rate
 * of 0 next to a limited upload is no limit for one direction only and cannot be shown as one value.
 */
export function speedLimitOf(row: HostAccessRow | undefined): number | null {
  const rx = row?.rx ?? null;
  const tx = row?.tx ?? null;

  if (rx === null || tx === null) {
    return null;
  }

  return rx === tx || rx > 0 ? rx : null;
}

export function isSpeedLimit(kbps: number): boolean {
  return Number.isInteger(kbps) && kbps >= SPEED_LIMIT_RANGE.minKbps && kbps <= SPEED_LIMIT_RANGE.maxKbps;
}

/** `ip hotspot host`: its own row, so the access, the schedule and the policy are not touched. */
export function buildPriorityQueries(mac: string, priority: number): RciQuery[] {
  return [{path: 'ip.hotspot.host', data: {mac, priority}}];
}

/** `ip traffic-shape host`: one rate for both directions, or 0 for no limit (the device has no rate of 0). */
export function buildSpeedLimitQueries(mac: string, kbps: number): RciQuery[] {
  return [{path: 'ip.traffic-shape.host', data: kbps === 0 ? {mac, no: true} : {mac, rate: kbps}}];
}
