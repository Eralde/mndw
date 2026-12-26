import IntlMessageFormat from 'intl-messageformat';
import type {DurationFormatOptions} from './translator.js';

export function normalizeFormatterLocale(locale: string): string {
  return locale === 'en-XA' ? 'en' : locale;
}

function languageOf(locale: string): string {
  return normalizeFormatterLocale(locale).split(/[-_]/)[0]?.toLowerCase() ?? '';
}

/**
 * `Intl.NumberFormat(...).format(value)` for the host locale. CLDR writes the Russian "per second" suffix with a
 * Latin `c` ("Мбит/c"), which looks like a typo next to Cyrillic text, so it is replaced by the Cyrillic `с`.
 */
export function formatNumberForLocale(locale: string, value: number, options?: Intl.NumberFormatOptions): string {
  const formatter = new Intl.NumberFormat(normalizeFormatterLocale(locale), options);

  if (languageOf(locale) !== 'ru') {
    return formatter.format(value);
  }

  return formatter
    .formatToParts(value)
    .map((part) => part.type === 'unit' ? part.value.replace(/\/c$/, '/с') : part.value)
    .join('');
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

const SPEED_UNITS = [
  {unit: 'bit-per-second', englishLabel: 'b/s'},
  {unit: 'kilobit-per-second', englishLabel: 'Kb/s'},
  {unit: 'megabit-per-second', englishLabel: 'Mb/s'},
  {unit: 'gigabit-per-second', englishLabel: 'Gb/s'},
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
  const parts = new Intl.NumberFormat(
    intlLocale,
    {
      style: 'unit',
      unit: BYTE_UNITS[index],
      unitDisplay: 'narrow',
      maximumFractionDigits: index === 0 || rounded >= 10 ? 0 : 1,
    },
  ).formatToParts(rounded);

  // English narrow glues the unit to the number ("1.5kB"); other locales already carry a separator.
  return parts
    .flatMap((part, position) =>
      part.type === 'unit' && parts[position - 1]?.type !== 'literal' ? [' ', part.value] : [part.value]
    )
    .join('');
}

/**
 * A bit rate scaled in decimal steps (1 Kb/s = 1000 b/s). Whole bits below 1 Kb/s and one decimal above, also for
 * a round value ("2.0 Mb/s"), so a chart axis keeps one label width. English keeps the abbreviations the charts
 * always showed (`b/s`, `Kb/s`, `Mb/s`, `Gb/s`); other locales get the `Intl` short unit. The scale ends at Gb/s.
 * Negative and non-finite input shows zero.
 */
export function formatSpeedForLocale(locale: string, bitsPerSecond: number): string {
  let value = Number.isFinite(bitsPerSecond) ? Math.max(0, bitsPerSecond) : 0;
  let index = 0;

  // Compare the shown (rounded) value, so 999 999 b/s is "1.0 Mb/s" and not "1000.0 Kb/s".
  while (
    index < SPEED_UNITS.length - 1 && (index === 0 ? Math.round(value) : Math.round(value * 10) / 10) >= 1000
  ) {
    value /= 1000;
    index += 1;
  }

  const fractionDigits = index === 0 ? 0 : 1;
  const {unit, englishLabel} = SPEED_UNITS[index] ?? SPEED_UNITS[0];
  const options: Intl.NumberFormatOptions = {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
    useGrouping: false,
  };

  if (languageOf(locale) === 'en') {
    return `${formatNumberForLocale(locale, value, options)} ${englishLabel}`;
  }

  return formatNumberForLocale(locale, value, {...options, style: 'unit', unit, unitDisplay: 'short'});
}
