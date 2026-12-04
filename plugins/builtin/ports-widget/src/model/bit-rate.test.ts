import {expect, it} from 'vitest';
import {createTestI18n} from '@mndw/sdk/testing';
import {formatBitRate} from './bit-rate.js';

const en = createTestI18n({});
const ru = createTestI18n({}, 'ru');

it('scales rates in decimal bits, like the link speed', () => {
  expect(formatBitRate(0, en)).toBe('0 bit/s');
  expect(formatBitRate(999, en)).toBe('999 bit/s');
  expect(formatBitRate(12_000, en)).toBe('12 kb/s');
  expect(formatBitRate(1_500_000, en)).toBe('1.5 Mb/s');
  expect(formatBitRate(2_000_000_000, en)).toBe('2 Gb/s');
});

it('shows one decimal below ten and none above', () => {
  expect(formatBitRate(9_960_000, en)).toBe('10 Mb/s');
  expect(formatBitRate(15_400_000, en)).toBe('15 Mb/s');
});

it('steps to the next unit when the shown value would round to 1000', () => {
  expect(formatBitRate(999_600, en)).toBe('1 Mb/s');
  expect(formatBitRate(999_400, en)).toBe('999 kb/s');
});

it('writes the unit in the widget language', () => {
  // CLDR spells the Russian "per second" with a Latin or a Cyrillic "c" depending on the ICU release.
  expect(formatBitRate(12_000, ru)).toMatch(/^12 кбит\/[cс]$/);
  expect(formatBitRate(1_500_000, ru)).toMatch(/^1,5 Мбит\/[cс]$/);
});
