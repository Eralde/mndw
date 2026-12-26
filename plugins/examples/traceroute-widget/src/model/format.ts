import type {Hop} from './trace.js';

export interface HopRow {
  ttl: number | null;
  address: string | null;
  values: string[];
}

export function hopRows(hop: Hop): HopRow[] {
  const rows: HopRow[] = [];
  let currentRow: HopRow | null = null;
  let pendingTimeouts = 0;

  for (const probe of hop.probes) {
    if ('timeout' in probe) {
      if (currentRow === null) {
        pendingTimeouts += 1;
      } else {
        currentRow.values.push('*');
      }

      continue;
    }

    if (currentRow !== null && currentRow.address === probe.address) {
      currentRow.values.push(probe.rttMs.toFixed(1));
      continue;
    }

    const values = Array.from({length: pendingTimeouts}, () => '*');

    values.push(probe.rttMs.toFixed(1));

    currentRow = {
      ttl: rows.length === 0 ? hop.ttl : null,
      address: probe.address,
      values,
    };

    rows.push(currentRow);

    pendingTimeouts = 0;
  }

  return rows.length === 0 ? [{ttl: hop.ttl, address: null, values: []}] : rows;
}

export function formatSeconds(ms: number): string {
  return (ms / 1_000).toFixed(1);
}
