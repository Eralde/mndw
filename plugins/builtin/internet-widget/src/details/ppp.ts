import {isTunnel} from '../model/connections.js';
import {typeLabel} from '../model/labels.js';
import {IP_ROWS} from './ip.js';
import {TRAFFIC_ROWS} from './traffic.js';
import {textOf} from './text.js';
import type {DetailRow} from './types.js';

export const PPP_ROWS: readonly DetailRow[] = [
  {
    id: 'protocol',
    value: ({conn, format}) => {
      const last = conn.root.getTypeInfo().parts.at(-1);

      return last === undefined ? null : typeLabel([last], (key) => format.t(key));
    },
  },
  {
    id: 'over',
    value: ({conn}) => {
      if (conn.via === null) {
        return null;
      }

      return textOf(conn.via.description.readConfig()) ?? conn.via.name;
    },
  },
  {
    id: 'server',
    value: ({conn}) => isTunnel(conn.root) ? textOf(conn.root.peer.readConfig()) : null,
  },
  ...IP_ROWS,
  ...TRAFFIC_ROWS,
];
