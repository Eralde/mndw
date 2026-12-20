import type {Translator} from '@mndw/sdk/svelte';
import type {DetailRow} from './types.js';

const bytes = (value: number | null | undefined, format: Translator): string | null => {
  return typeof value === 'number' ? format.formatBytes(value) : null;
};

/**
 * Received and sent bytes. The two speed rows (`stat.rxSpeed`, `stat.txSpeed`) join this list once the installed
 * `@rci-tools/interfaces` reads them.
 */
export const TRAFFIC_ROWS: readonly DetailRow[] = [
  {id: 'rx-bytes', value: ({stat, format}) => bytes(stat?.rxBytes, format)},
  {id: 'tx-bytes', value: ({stat, format}) => bytes(stat?.txBytes, format)},
];
