import {describe, expect, it} from 'vitest';
import {parseHostAccessRows} from './clients-access.js';
import {speedLimitOf} from './clients-limits.js';
import limits from './fixtures/access/show-device-list-limits.json';
import oldFirmware from './fixtures/show-ip-hotspot.KN-4310.sanitized.json';

const rows = parseHostAccessRows(limits);
const mac = (suffix: string): string => `02:7d:4a:91:c3:${suffix}`;

describe('what a client list row says of the priority and the speed limit', () => {
  it.each(
    [
      {why: 'a level', suffix: '01', priority: 4, rate: 1111000},
      {why: 'the default level and no limit', suffix: '02', priority: 6, rate: 0},
      {why: 'two rates: the download rate', suffix: '03', priority: 3, rate: 5000},
      {why: 'no download limit next to an upload limit: no single rate', suffix: '04', priority: 7, rate: null},
      {why: 'no priority and no traffic shape', suffix: '05', priority: null, rate: null},
      {why: 'a priority of 0 and a traffic shape that is not an object', suffix: '06', priority: null, rate: null},
      {why: 'a priority of 8 and a rate with decimals', suffix: '07', priority: null, rate: null},
      {why: 'numbers as text', suffix: '08', priority: null, rate: null},
      {why: 'a traffic shape without the upload rate', suffix: '09', priority: 5, rate: null},
      {why: 'a priority with decimals and negative rates', suffix: '0a', priority: null, rate: null},
      {why: 'a limit that works by a schedule', suffix: '0b', priority: 4, rate: null},
      {why: 'a traffic shape without a mode and a schedule', suffix: '0c', priority: 6, rate: 64},
      {why: 'a schedule that is not text', suffix: '0d', priority: 6, rate: null},
    ] as const,
  )('reads $why', ({suffix, priority, rate}) => {
    const row = rows.get(mac(suffix));

    expect(row?.priority).toBe(priority);
    expect(speedLimitOf(row)).toBe(rate);
  });

  it('reads neither from firmware that has only show ip hotspot, and never as 6 or as no limit', () => {
    const old = parseHostAccessRows(oldFirmware);

    expect(old.size).toBe(3);

    for (const row of old.values()) {
      expect(row.priority).toBeNull();
      expect(speedLimitOf(row)).toBeNull();
    }
  });

  it('reads nothing from a client that is not in the list', () => {
    expect(speedLimitOf(undefined)).toBeNull();
  });
});
