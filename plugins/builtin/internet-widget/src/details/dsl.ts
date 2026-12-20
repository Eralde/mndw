import {IP_ROWS} from './ip.js';
import {TRAFFIC_ROWS} from './traffic.js';
import type {DetailRow} from './types.js';

/** Address and traffic only, until there are replies from a DSL device. */
export const DSL_ROWS: readonly DetailRow[] = [...IP_ROWS, ...TRAFFIC_ROWS];
