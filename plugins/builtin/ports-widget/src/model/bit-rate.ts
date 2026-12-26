import type {Translator} from '@mndw/sdk/svelte';

const BIT_UNITS = ['bit', 'kilobit', 'megabit', 'gigabit', 'terabit'] as const;

/** Bit rates use the same decimal steps as the link speed. */
export function formatBitRate(bitsPerSecond: number, translator: Pick<Translator, 'formatNumber'>): string {
  let value = Math.max(bitsPerSecond, 0);
  let index = 0;

  while (Math.round(value) >= 1000 && index < BIT_UNITS.length - 1) {
    value /= 1000;
    index += 1;
  }

  return translator.formatNumber(
    value,
    {
      style: 'unit',
      unit: `${BIT_UNITS[index]}-per-second`,
      unitDisplay: 'short',
      maximumFractionDigits: value < 10 ? 1 : 0,
    },
  );
}
