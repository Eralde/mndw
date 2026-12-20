import type {Translator} from '@mndw/sdk/svelte';
import type {DetailRow} from './types.js';

const bytes = (value: number | null | undefined, format: Translator): string | null => {
  return typeof value === 'number' ? format.formatBytes(value) : null;
};

const speed = (value: number | null | undefined, format: Translator): string | null => {
  return typeof value === 'number' ? format.formatSpeed(value) : null;
};

/** Received and sent bytes, then the current speeds in bits per second. */
export const TRAFFIC_ROWS: readonly DetailRow[] = [
  {id: 'rx-bytes', value: ({stat, format}) => bytes(stat?.rxBytes, format)},
  {id: 'tx-bytes', value: ({stat, format}) => bytes(stat?.txBytes, format)},
  {id: 'rx-speed', value: ({stat, format}) => speed(stat?.rxSpeed, format)},
  {id: 'tx-speed', value: ({stat, format}) => speed(stat?.txSpeed, format)},
];
