import {describe, expect, it} from 'vitest';
import {
  formatBytesForLocale,
  formatDurationForLocale,
  formatMessage,
  formatNumberForLocale,
  formatSpeedForLocale,
  normalizeFormatterLocale,
} from './i18n-format.js';

describe('i18n formatting', () => {
  it('returns plain messages without invoking ICU formatting', () => {
    expect(formatMessage('Hello', undefined, 'en')).toBe('Hello');
  });

  it('formats interpolation, plural, and select messages', () => {
    expect(formatMessage('Hello, {name}!', {name: 'Ada'}, 'en')).toBe('Hello, Ada!');
    expect(formatMessage('{count, plural, one {# item} other {# items}}', {count: 2}, 'en')).toBe('2 items');
    expect(formatMessage('{kind, select, warning {Warning} other {Info}}', {kind: 'warning'}, 'en')).toBe('Warning');
  });

  it('returns the original message when ICU parsing fails', () => {
    const message = '{count, plural, one {# item}';

    expect(formatMessage(message, {count: 1}, 'en')).toBe(message);
  });

  it('coerces formatter output to a string', () => {
    expect(formatMessage('Value: {value}', {value: 42}, 'en')).toBe('Value: 42');
  });

  it('normalizes pseudo locale for formatter calls', () => {
    expect(normalizeFormatterLocale('en-XA')).toBe('en');
    expect(normalizeFormatterLocale('ru')).toBe('ru');
    expect(formatMessage('Hello, {name}!', {name: 'Ada'}, 'en-XA')).toBe('Hello, Ada!');
  });
});

describe('formatDurationForLocale', () => {
  it.each(
    [
      ['en', 'long', 1, '1 second'],
      ['en', 'long', 0, '0 seconds'],
      ['en', 'long', 1672, '27 minutes, 52 seconds'],
      ['en', 'long', 90_061, '1 day, 1 hour, 1 minute, 1 second'],
      ['en', 'long', 3600, '1 hour'],
      ['en', 'short', 1713, '28m 33s'],
      ['en', 'short', 90_061, '1d 1h 1m 1s'],
      ['en', 'short', 0, '0s'],
      ['ru', 'long', 1, '1 секунда'],
      ['ru', 'long', 2, '2 секунды'],
      ['ru', 'long', 5, '5 секунд'],
      ['ru', 'long', 11, '11 секунд'],
      ['ru', 'long', 21, '21 секунда'],
      ['ru', 'long', 22, '22 секунды'],
      ['ru', 'long', 22 * 60, '22 минуты'],
      ['ru', 'long', 5 * 3600, '5 часов'],
      ['ru', 'long', 21 * 86_400, '21 день'],
      ['ru', 'long', 0, '0 секунд'],
      ['ru', 'long', 1672, '27 минут 52 секунды'],
      ['ru', 'long', 90_061, '1 день 1 час 1 минута 1 секунда'],
      ['ru', 'long', 172_800 + 7200 + 660, '2 дня 2 часа 11 минут'],
      ['ru', 'short', 1713, '28 мин 33 с'],
      ['ru', 'short', 3600, '1 ч'],
    ] as const,
  )('formats %s %s %s as "%s"', (locale, style, seconds, expected) => {
    expect(formatDurationForLocale(locale, seconds, {style})).toBe(expected);
  });

  it('drops the fraction of a second instead of pluralizing it', () => {
    expect(formatDurationForLocale('ru', 61.9, {style: 'long'})).toBe('1 минута 1 секунда');
    expect(formatDurationForLocale('en', 0.9, {style: 'long'})).toBe('0 seconds');
  });

  it('shows zero for negative and non-finite input', () => {
    expect(formatDurationForLocale('en', -5, {style: 'long'})).toBe('0 seconds');
    expect(formatDurationForLocale('en', Number.NaN, {style: 'short'})).toBe('0s');
    expect(formatDurationForLocale('en', Number.POSITIVE_INFINITY, {style: 'long'})).toBe('0 seconds');
  });

  it.each(
    [
      ['en', 'short', 99_015, 2, '1d 3h'],
      ['en', 'short', 88_200, 2, '1d 30m'],
      ['en', 'short', 7200, 2, '2h'],
      ['en', 'short', 1483, 1, '24m'],
      ['en', 'long', 99_015, 2, '1 day, 3 hours'],
      ['ru', 'short', 99_015, 2, '1 д. 3 ч'],
      ['ru', 'long', 90_061, 3, '1 день 1 час 1 минута'],
      ['en', 'short', 90_061, 9, '1d 1h 1m 1s'],
      ['en', 'short', 0, 2, '0s'],
    ] as const,
  )('keeps the first units: %s %s %i s, maxUnits %i -> "%s"', (locale, style, seconds, maxUnits, want) => {
    expect(formatDurationForLocale(locale, seconds, {style, maxUnits})).toBe(want);
  });

  it('treats a maxUnits below one as no limit', () => {
    expect(formatDurationForLocale('en', 90_061, {style: 'short', maxUnits: 0})).toBe('1d 1h 1m 1s');
  });

  it('formats the pseudo locale as English', () => {
    expect(formatDurationForLocale('en-XA', 61, {style: 'long'})).toBe('1 minute, 1 second');
  });
});

describe('formatBytesForLocale', () => {
  it.each(
    [
      ['en', 0, '0 B'],
      ['en', 999, '999 B'],
      ['en', 999.6, '1 kB'],
      ['en', 999_499, '999 kB'],
      ['en', 999_999, '1 MB'],
      ['ru', 999_999, '1 МБ'],
      ['en', 1000, '1 kB'],
      ['en', 1500, '1.5 kB'],
      ['en', 15_400, '15 kB'],
      ['en', 2_500_000, '2.5 MB'],
      ['en', 3_000_000_000, '3 GB'],
      ['en', 4_200_000_000_000, '4.2 TB'],
      ['en', 1.2e15, '1.2 PB'],
      ['en', 1.2e18, '1,200 PB'],
      ['ru', 0, '0 Б'],
      ['ru', 1500, '1,5 кБ'],
      ['ru', 2_500_000, '2,5 МБ'],
      ['ru', 3_000_000_000, '3 ГБ'],
    ] as const,
  )('formats %s %s as "%s"', (locale, bytes, expected) => {
    expect(formatBytesForLocale(locale, bytes)).toBe(expected);
  });

  it('rounds a fractional byte count to whole bytes', () => {
    expect(formatBytesForLocale('en', 12.6)).toBe('13 B');
  });

  it('shows zero for negative and non-finite input', () => {
    expect(formatBytesForLocale('en', -1)).toBe('0 B');
    expect(formatBytesForLocale('en', Number.NaN)).toBe('0 B');
  });
});

describe('formatSpeedForLocale', () => {
  it.each(
    [
      ['en', 0, '0 b/s'],
      ['en', 500, '500 b/s'],
      ['en', 999.4, '999 b/s'],
      ['en', 1500, '1.5 Kb/s'],
      ['en', 2_000_000, '2.0 Mb/s'],
      ['en', 2e9, '2.0 Gb/s'],
      ['en', 1.2e12, '1200.0 Gb/s'],
      ['en', 999_949, '999.9 Kb/s'],
      ['en', 999_950, '1.0 Mb/s'],
      ['en', 999_999, '1.0 Mb/s'],
      ['en', 999.5, '1.0 Kb/s'],
      ['en-XA', 1500, '1.5 Kb/s'],
      ['ru', 0, '0 бит/с'],
      ['ru', 500, '500 бит/с'],
      ['ru', 1500, '1,5 кбит/с'],
      ['ru', 2_000_000, '2,0 Мбит/с'],
      ['ru', 2e9, '2,0 Гбит/с'],
      ['ru', 999_999, '1,0 Мбит/с'],
    ] as const,
  )('formats %s %s as "%s"', (locale, bits, expected) => {
    expect(formatSpeedForLocale(locale, bits)).toBe(expected);
  });

  it('shows zero for negative and non-finite input', () => {
    expect(formatSpeedForLocale('en', -1)).toBe('0 b/s');
    expect(formatSpeedForLocale('en', Number.NaN)).toBe('0 b/s');
    expect(formatSpeedForLocale('ru', Number.POSITIVE_INFINITY)).toBe('0 бит/с');
  });
});

describe('formatNumberForLocale', () => {
  const megabits = {style: 'unit', unit: 'megabit-per-second', unitDisplay: 'short'} as const;

  it('writes the Russian per-second suffix with a Cyrillic с, not the Latin c Intl uses', () => {
    expect(formatNumberForLocale('ru', 100, megabits)).toBe('100 Мбит/с');
    expect(formatNumberForLocale('ru-RU', 1.5, {...megabits, unit: 'gigabit-per-second'})).toBe('1,5 Гбит/с');
  });

  it('changes only the per-second suffix of a Russian unit: the Latin C of Celsius stays', () => {
    expect(formatNumberForLocale('ru', 5, {style: 'unit', unit: 'celsius-per-second', unitDisplay: 'short'})).toBe(
      '5 °C/с',
    );
    expect(formatNumberForLocale('ru', 5, {style: 'unit', unit: 'celsius', unitDisplay: 'short'})).toBe('5 °C');
  });

  it('leaves other locales and plain numbers as Intl formats them', () => {
    expect(formatNumberForLocale('en', 100, megabits)).toBe(new Intl.NumberFormat('en', megabits).format(100));
    expect(formatNumberForLocale('ru', 1234.5)).toBe(new Intl.NumberFormat('ru').format(1234.5));
  });
});
