import type {ClientSpeedLimit, ClientSpeedLimitChange} from '@mndw/sdk';
import {describe, expect, it} from 'vitest';
import {parseHostAccessRows} from './clients-access.js';
import {
  buildSpeedLimitQueries,
  limitOfShapeRows,
  parseShapeRows,
  resolveSpeedLimit,
} from './clients-limits.js';
import limits from './fixtures/access/show-device-list-limits.json';
import shapeRows from './fixtures/access/show-rc-ip-traffic-shape-host.json';
import oldFirmware from './fixtures/show-ip-hotspot.KN-4310.sanitized.json';

const mac = (suffix: string): string => `02:7d:4a:91:c3:${suffix}`;
const limited = (
  downloadKbps: number,
  uploadKbps: number = downloadKbps,
  schedule: string | null = null,
): ClientSpeedLimit => ({kind: 'limited', downloadKbps, uploadKbps, schedule});
const NONE: ClientSpeedLimit = {kind: 'none'};

describe('what show rc ip traffic-shape says of a limit', () => {
  const rows = parseShapeRows({host: shapeRows}) ?? [];

  it.each(
    [
      {why: 'a plain limit', suffix: '01', limit: limited(10000)},
      {why: 'two rates', suffix: '02', limit: limited(10000, 5000)},
      {why: 'a plain limit by a schedule', suffix: '03', limit: limited(10000, 10000, 'schedule0')},
      {why: 'two rates by a schedule', suffix: '04', limit: limited(10000, 5000, 'schedule0')},
      {why: 'an upload rate above the download rate', suffix: '05', limit: limited(7000, 9000)},
      {why: 'no row', suffix: 'ff', limit: NONE},
      {why: 'a rate as text', suffix: '06', limit: null},
      {why: 'an upload rate of 0', suffix: '07', limit: null},
      {why: 'a schedule that is not text', suffix: '08', limit: null},
      {why: 'a rate with decimals', suffix: '09', limit: null},
    ] as const,
  )('reads $why', ({suffix, limit}) => {
    expect(limitOfShapeRows(rows, mac(suffix))).toEqual(limit);
  });

  it.each(
    [
      {why: 'a list', reply: {host: [{mac: mac('01'), rate: 64}]}, rows: 1},
      {why: 'one row', reply: {host: {mac: mac('01'), rate: 64}}, rows: 1},
      {why: 'an empty list', reply: {host: []}, rows: 0},
      {why: 'a section with no host', reply: {}, rows: 0},
      {why: 'null', reply: null, rows: 0},
      {why: 'text', reply: 'text', rows: null},
      {why: 'a list of text', reply: {host: ['text']}, rows: null},
    ] as const,
  )('takes $why as the reply', ({reply, rows: count}) => {
    expect(parseShapeRows(reply)?.length ?? null).toBe(count);
  });
});

describe('what a client list row says of the priority and the limit, where show rc is not read', () => {
  const rows = parseHostAccessRows(limits);

  it.each(
    [
      {why: 'a level and a plain limit', suffix: '01', priority: 4, limit: limited(1111000)},
      {why: 'the default level and no limit', suffix: '02', priority: 6, limit: NONE},
      {why: 'two rates: tx is the download, rx the upload', suffix: '03', priority: 3, limit: limited(7000, 5000)},
      {why: 'a download limit with no upload limit', suffix: '04', priority: 7, limit: null},
      {why: 'no priority and no traffic shape', suffix: '05', priority: null, limit: null},
      {why: 'a priority of 0 and a traffic shape that is not an object', suffix: '06', priority: null, limit: null},
      {why: 'a priority of 8 and rates with decimals', suffix: '07', priority: null, limit: null},
      {why: 'a limit by a schedule', suffix: '0b', priority: 4, limit: limited(5000, 5000, 'schedule0')},
      {why: 'a traffic shape without a mode and a schedule', suffix: '0c', priority: 6, limit: limited(64)},
      {why: 'a schedule with no rates shown', suffix: '0e', priority: 6, limit: null},
    ] as const,
  )('reads $why', ({suffix, priority, limit}) => {
    const row = rows.get(mac(suffix));

    expect(row?.priority).toBe(priority);
    expect(row?.speedLimit).toEqual(limit);
  });

  it('reads neither from firmware that has only show ip hotspot, and never as 6 or as no limit', () => {
    const old = parseHostAccessRows(oldFirmware);

    expect(old.size).toBe(3);

    for (const row of old.values()) {
      expect(row.priority).toBeNull();
      expect(row.speedLimit).toBeNull();
    }
  });
});

describe('the limit a change leaves', () => {
  const resolve = (current: ClientSpeedLimit | null, change: ClientSpeedLimitChange): ClientSpeedLimit | null =>
    resolveSpeedLimit(current, change);

  it.each(
    [
      {
        why: 'a member left out stays as the device holds it',
        current: limited(10000, 5000, 'schedule0'),
        change: {kind: 'limited', downloadKbps: 8000},
        limit: limited(8000, 5000, 'schedule0'),
      },
      {
        why: 'only the schedule changes',
        current: limited(10000, 5000, 'schedule0'),
        change: {kind: 'limited', schedule: 'schedule1'},
        limit: limited(10000, 5000, 'schedule1'),
      },
      {
        why: 'null removes the schedule',
        current: limited(10000, 5000, 'schedule0'),
        change: {kind: 'limited', schedule: null},
        limit: limited(10000, 5000),
      },
      {
        why: 'with no limit there is nothing to keep: the upload follows the download, no schedule',
        current: NONE,
        change: {kind: 'limited', downloadKbps: 8000},
        limit: limited(8000),
      },
      {
        why: 'every member given',
        current: NONE,
        change: {kind: 'limited', downloadKbps: 8000, uploadKbps: 4000, schedule: 'schedule1'},
        limit: limited(8000, 4000, 'schedule1'),
      },
      {
        why: 'the limit is removed',
        current: limited(10000),
        change: {kind: 'none'},
        limit: NONE,
      },
      {
        why: 'no download rate is left to write',
        current: NONE,
        change: {kind: 'limited', schedule: 'schedule1'},
        limit: null,
      },
    ] as const,
  )('$why', ({current, change, limit}) => {
    expect(resolve(current, change)).toEqual(limit);
  });
});

describe('the write body of a limit', () => {
  const body = (limit: ClientSpeedLimit): unknown[] => buildSpeedLimitQueries(mac('01'), limit);

  it.each(
    [
      {
        why: 'a plain limit: the rate alone',
        limit: limited(8000),
        data: {rate: 8000},
      },
      {
        why: 'two rates: asymmetric is true, never a number',
        limit: limited(10000, 5000),
        data: {'rate': 10000, 'asymmetric': true, 'upstream-rate': 5000},
      },
      {
        why: 'a schedule rides in the body',
        limit: limited(8000, 8000, 'schedule0'),
        data: {rate: 8000, schedule: 'schedule0'},
      },
      {
        why: 'two rates and a schedule',
        limit: limited(10000, 5000, 'schedule0'),
        data: {'rate': 10000, 'asymmetric': true, 'upstream-rate': 5000, 'schedule': 'schedule0'},
      },
      {
        why: 'no limit',
        limit: NONE,
        data: {no: true},
      },
    ] as const,
  )('is whole: $why', ({limit, data}) => {
    expect(body(limit)).toEqual([{path: 'ip.traffic-shape.host', data: {mac: mac('01'), ...data}}]);
  });
});
