import {WifiStationEntity} from '@rci-tools/interfaces';
import {showValue} from '../model/show.js';
import {IP_ROWS} from './ip.js';
import {TRAFFIC_ROWS} from './traffic.js';
import {numberOf, textOf} from './text.js';
import type {DetailRow} from './types.js';

export const WIFI_ROWS: readonly DetailRow[] = [
  {
    id: 'network',
    value: ({conn}) => conn.root instanceof WifiStationEntity ? textOf(conn.root.getCurrentSsid()) : null,
  },
  {
    id: 'access-point',
    value: ({conn}) => textOf(showValue(conn.root, 'ap')),
  },
  {
    id: 'channel',
    value: ({conn}) => textOf(showValue(conn.root, 'channel')),
  },
  {
    id: 'width',
    value: ({conn, format}) => {
      const width = numberOf(showValue(conn.root, 'bw'));

      return width === null ? null : format.t('unit.mhz', {value: width});
    },
  },
  {
    id: 'rate',
    value: ({conn, format}) => {
      const rate = numberOf(showValue(conn.root, 'rate'));

      return rate === null ? null : format.t('unit.mbps', {value: rate});
    },
  },
  {
    id: 'standard',
    value: ({conn}) => textOf(showValue(conn.root, 'mode')),
  },
  {
    id: 'signal',
    value: ({conn, format}) => {
      const rssi = numberOf(showValue(conn.root, 'rssi'));

      return rssi === null ? null : format.t('unit.dbm', {value: rssi});
    },
  },
  ...IP_ROWS,
  ...TRAFFIC_ROWS,
];
