import type {Translator} from '@mndw/sdk';

export const DASH = '—';

function finite(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

/** The two largest units ("4d 7h"); the widget has no room for more. */
export function formatUptime(
  translator: Pick<Translator, 'formatDuration'>,
  seconds: number | null | undefined,
): string {
  if (!finite(seconds) || seconds < 0) {
    return DASH;
  }

  return translator.formatDuration(seconds, {style: 'short', maxUnits: 2});
}

/**
 * The router reports KiB, so the values stay binary (MiB); `formatBytes` is decimal and would turn a 256 MiB
 * extender into "268 MB". Intl has no mebibyte unit, so the unit comes from the catalog.
 */
export function formatMemory(
  translator: Pick<Translator, 't' | 'formatNumber'>,
  used: number | null | undefined,
  total: number | null | undefined,
): string {
  if (!finite(used) || !finite(total)) {
    return DASH;
  }

  const usedMiB = used / 1024;
  const usedDigits = Math.abs(usedMiB) < 10 ? 1 : 0;

  return translator.t(
    'drawer.memory-value',
    {
      used: translator.formatNumber(usedMiB, {minimumFractionDigits: usedDigits, maximumFractionDigits: usedDigits}),
      total: translator.formatNumber(total / 1024, {maximumFractionDigits: 0}),
    },
  );
}

export function formatCpuLoad(value: number | null | undefined): string {
  if (!finite(value)) {
    return DASH;
  }

  return `${Math.round(Math.min(100, Math.max(0, value)))}%`;
}

export function formatRssi(translator: Pick<Translator, 't'>, value: number | null | undefined): string {
  if (!finite(value)) {
    return DASH;
  }

  const rounded = Math.round(value);
  const prefix = rounded < 0 ? '−' : '';

  return `${prefix}${Math.abs(rounded)} ${translator.t('graph.rssi-unit')}`;
}

export function formatRate(translator: Pick<Translator, 'formatNumber'>, value: number | null | undefined): string {
  if (!finite(value) || value <= 0) {
    return DASH;
  }

  if (Math.round(value) >= 1000) {
    return translator.formatNumber(
      value / 1000,
      {
        style: 'unit',
        unit: 'gigabit-per-second',
        unitDisplay: 'short',
        maximumFractionDigits: 1,
      },
    );
  }

  return translator.formatNumber(
    value,
    {
      style: 'unit',
      unit: 'megabit-per-second',
      unitDisplay: 'short',
      maximumFractionDigits: 0,
    },
  );
}

export function formatSpeed(translator: Pick<Translator, 'formatNumber'>, value: string | null | undefined): string {
  if (value === null || value === undefined) {
    return DASH;
  }

  return formatRate(translator, Number(value.trim()));
}
