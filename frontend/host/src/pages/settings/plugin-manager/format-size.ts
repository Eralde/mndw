import {normalizeFormatterLocale} from '@mndw/sdk-internal/i18n-format';

const KIB = 1024;
const MIB = KIB * 1024;

/** A size in the interface language: kilobytes below one megabyte, megabytes above; nothing is 0, not 1 kilobyte. */
export function formatSize(bytes: number, locale: string): string {
  const useMegabytes = bytes >= MIB;

  return new Intl.NumberFormat(
    normalizeFormatterLocale(locale),
    {
      style: 'unit',
      unit: useMegabytes ? 'megabyte' : 'kilobyte',
      maximumFractionDigits: useMegabytes ? 1 : 0,
    },
  ).format(useMegabytes ? bytes / MIB : bytes === 0 ? 0 : Math.max(1, Math.round(bytes / KIB)));
}
