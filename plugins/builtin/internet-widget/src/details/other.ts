import {IP_ROWS} from './ip.js';
import {TRAFFIC_ROWS} from './traffic.js';
import type {DetailRow} from './types.js';

/** A connection of a type the plugin does not know: address and traffic. */
export const OTHER_ROWS: readonly DetailRow[] = [...IP_ROWS, ...TRAFFIC_ROWS];
