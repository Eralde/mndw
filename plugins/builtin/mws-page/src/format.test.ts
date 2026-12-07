import {createTestI18n} from '@mndw/sdk/testing';
import {describe, expect, it} from 'vitest';
import enCatalog from '../i18n/en.json';
import ruCatalog from '../i18n/ru.json';
import {formatCpuLoad, formatMemory, formatRate, formatRssi, formatSpeed, formatUptime} from './format';

const en = createTestI18n(enCatalog);
const ru = createTestI18n(ruCatalog, 'ru');

describe('telemetry formatters', () => {
  it('uses a dash for missing and non-finite values', () => {
    expect(formatUptime(en, null)).toBe('—');
    expect(formatCpuLoad(Number.NaN)).toBe('—');
    expect(formatRssi(en, Number.POSITIVE_INFINITY)).toBe('—');
    expect(formatRate(en, undefined)).toBe('—');
  });

  it('formats uptime using two truncated units', () => {
    expect(formatUptime(en, 0)).toBe('0s');
    expect(formatUptime(en, 48)).toBe('48s');
    expect(formatUptime(en, 19 * 3_600 + 12 * 60)).toBe('19h 12m');
    expect(formatUptime(en, 4 * 86_400 + 7 * 3_600 + 12 * 60)).toBe('4d 7h');
    expect(formatUptime(en, -1)).toBe('—');
  });

  it('writes the uptime units in the host language', () => {
    expect(formatUptime(ru, 19 * 3_600 + 12 * 60)).toBe('19 ч 12 мин');
    expect(formatUptime(ru, 48)).toBe('48 с');
  });

  it('converts memory from KiB and clamps CPU load', () => {
    expect(formatMemory(en, 171_412, 262_144)).toBe('167 / 256 MiB');
    expect(formatMemory(en, 5120, 262_144)).toBe('5.0 / 256 MiB');
    expect(formatMemory(en, null, 262_144)).toBe('—');
    expect(formatCpuLoad(-4)).toBe('0%');
    expect(formatCpuLoad(101)).toBe('100%');
    expect(formatCpuLoad(42.5)).toBe('43%');
  });

  it('writes memory with the decimal separator and unit of the host language', () => {
    expect(formatMemory(ru, 5120, 262_144)).toBe('5,0 / 256 МиБ');
  });

  it('formats rates, speeds, and RSSI with documented boundaries', () => {
    expect(formatRssi(en, -61.5)).toBe('−61 dBm');
    expect(formatRate(en, 0)).toBe('—');
    expect(formatRate(en, 1201)).toBe('1.2 Gb/s');
    expect(formatRate(en, 1000)).toBe('1 Gb/s');
    expect(formatRate(en, 866.7)).toBe('867 Mb/s');
    expect(formatRate(en, 999.6)).toBe('1 Gb/s');
    expect(formatRate(en, 999.4)).toBe('999 Mb/s');
    expect(formatSpeed(en, '100')).toBe('100 Mb/s');
    expect(formatSpeed(en, 'not-a-speed')).toBe('—');
    expect(formatSpeed(en, null)).toBe('—');
  });

  it('writes rates and speeds with the units of the host language', () => {
    expect(formatRssi(ru, -61.5)).toBe('−61 дБм');
    // CLDR spells the Russian "per second" with a Latin or a Cyrillic "c" depending on the ICU release.
    expect(formatRate(ru, 1201)).toMatch(/^1,2 Гбит\/[cс]$/);
    expect(formatSpeed(ru, '100')).toMatch(/^100 Мбит\/[cс]$/);
  });
});
