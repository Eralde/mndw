import {entityTypeLabel, statusKey} from '../model/labels.js';
import type {DetailRow} from './types.js';
import {textOf} from './text.js';

/** An IPv4-over-IPv6 tunnel (DS-Lite, MAP-T, CLAT) under the connection; nothing without one. */
export const IP46_ROWS: readonly DetailRow[] = [
  {
    id: 'ip46-type',
    value: ({conn, format}) => conn.ip46 === null ? null : entityTypeLabel(conn.ip46, (key) => format.t(key)),
  },
  {
    id: 'ip46-remote',
    value: ({conn}) => conn.ip46 === null ? null : textOf(conn.ip46.getCurrentDestination()),
  },
  {
    id: 'ip46-status',
    value: ({conn, format}) => conn.ip46 === null ? null : format.t(statusKey(conn.ip46.getStatus().status)),
  },
];
