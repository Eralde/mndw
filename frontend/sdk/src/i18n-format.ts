import IntlMessageFormat from 'intl-messageformat';
import type {DurationFormatOptions} from './translator.js';

export function normalizeFormatterLocale(locale: string): string {
  return locale === 'en-XA' ? 'en' : locale;
}

export function formatMessage(
  message: string,
  values: Record<string, unknown> | undefined,
  locale: string,
): string {
  if (values === undefined) {
    return message;
  }

  try {
    const result = new IntlMessageFormat(message, normalizeFormatterLocale(locale)).format(values);

    return typeof result === 'string' ? result : String(result);
  } catch {
    return message;
  }
}

const DURATION_UNITS = [
  {unit: 'day', seconds: 86_400},
  {unit: 'hour', seconds: 3600},
  {unit: 'minute', seconds: 60},
  {unit: 'second', seconds: 1},
] as const;

const BYTE_UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte'] as const;

/** Intl has no `short` form for `byte` ("999 byte"); `narrow` gives "B" in both locales. */
const INTL_UNIT_DISPLAY: Record<DurationFormatOptions['style'], Intl.NumberFormatOptions['unitDisplay']> = {
  long: 'long',
  short: 'narrow',
};

/**
 * Whole days, hours, minutes and seconds, skipping the zero parts ("27 minutes, 52 seconds"). The fraction of a
 * second is dropped, so a plural form never has to follow a fraction. Negative and non-finite input shows zero.
 * `maxUnits` keeps only the first non-zero units.
 */
export function formatDurationForLocale(locale: string, seconds: number, options: DurationFormatOptions): string {
  const {style, maxUnits} = options;
  const intlLocale = normalizeFormatterLocale(locale);
  let remaining = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  const parts: string[] = [];

  for (const {unit, seconds: unitSeconds} of DURATION_UNITS) {
    const count = Math.floor(remaining / unitSeconds);

    remaining -= count * unitSeconds;

    if (maxUnits !== undefined && maxUnits >= 1 && parts.length >= maxUnits) {
      break;
    }

    if (count > 0 || (unit === 'second' && parts.length === 0)) {
      parts.push(
        new Intl.NumberFormat(intlLocale, {style: 'unit', unit, unitDisplay: INTL_UNIT_DISPLAY[style]}).format(count),
      );
    }
  }

  return new Intl.ListFormat(intlLocale, {type: 'unit', style: style === 'long' ? 'long' : 'narrow'}).format(parts);
}

/**
 * Decimal steps (1 kB = 1000 B), the convention for network counters. One decimal below 10 and none above, so the
 * value stays short enough for a table cell. Negative and non-finite input shows zero.
 */
export function formatBytesForLocale(locale: string, bytes: number): string {
  const intlLocale = normalizeFormatterLocale(locale);
  let value = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  let index = 0;

  // Compare the shown (rounded) value, so 999 999 B is "1 MB" and not "1,000 kB".
  while (Math.round(value) >= 1000 && index < BYTE_UNITS.length - 1) {
    value /= 1000;
    index += 1;
  }

  const rounded = index === 0 ? Math.round(value) : value;
  const parts = new Intl.NumberFormat(intlLocale, {
    style: 'unit',
    unit: BYTE_UNITS[index],
    unitDisplay: 'narrow',
    maximumFractionDigits: index === 0 || rounded >= 10 ? 0 : 1,
  }).formatToParts(rounded);

  // English narrow glues the unit to the number ("1.5kB"); other locales already carry a separator.
  return parts
    .flatMap((part, position) =>
      part.type === 'unit' && parts[position - 1]?.type !== 'literal' ? [' ', part.value] : [part.value]
    )
    .join('');
}
