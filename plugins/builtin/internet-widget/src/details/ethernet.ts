import {IpoeEntity} from '@rci-tools/interfaces';
import {IP46_ROWS} from './ip46.js';
import {IP_ROWS} from './ip.js';
import {TRAFFIC_ROWS} from './traffic.js';
import {textOf} from './text.js';
import type {DetailRow} from './types.js';

const DUPLEX = new Set(['full', 'half']);

export const ETHERNET_ROWS: readonly DetailRow[] = [
  {
    id: 'port',
    value: ({conn}) => conn.port === null ? null : textOf(conn.port.label),
  },
  {
    id: 'link',
    value: ({conn, format}) => {
      const speed = conn.port?.getCurrentLink().speedMbps ?? null;

      if (speed === null) {
        return null;
      }

      const duplex = conn.port?.getCurrentLink().duplex?.toLowerCase() ?? '';

      const speedText = format.t('unit.mbps', {value: speed});

      return DUPLEX.has(duplex)
        ? format.t('detail.link.value', {speed: speedText, duplex: format.t(`detail.link.${duplex}`)})
        : speedText;
    },
  },
  {
    id: 'vlan',
    value: ({conn}) => {
      if (!(conn.root instanceof IpoeEntity)) {
        return null;
      }

      const {vlans} = conn.root.ipoe.readConfig().inet;

      return vlans.length === 0 ? null : vlans.join(', ');
    },
  },
  ...IP_ROWS,
  ...IP46_ROWS,
  ...TRAFFIC_ROWS,
];
