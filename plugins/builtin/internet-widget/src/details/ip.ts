import {Ipv4} from '@rci-tools/interfaces';
import {showValue} from '../model/show.js';
import type {DetailRow} from './types.js';
import {textOf} from './text.js';

const isLinkLocal = (address: string): boolean => address.toLowerCase().startsWith('fe80:');

/** Global IPv6 addresses of `show interface`: the link-local one every interface has is not shown. */
const ipv6Addresses = (value: unknown): string[] => {
  if (typeof value !== 'object' || value === null || !('addresses' in value) || !Array.isArray(value.addresses)) {
    return [];
  }

  const addresses: string[] = [];

  for (const entry of value.addresses as unknown[]) {
    const address = typeof entry === 'object' && entry !== null && 'address' in entry ? textOf(entry.address) : null;

    if (address !== null && !isLinkLocal(address)) {
      addresses.push(address);
    }
  }

  return addresses;
};

export const IP_ROWS: readonly DetailRow[] = [
  {
    id: 'ip',
    value: ({conn}) => {
      const ip = conn.root.get(Ipv4);

      return textOf(ip === undefined ? showValue(conn.root, 'address') : ip.getCurrentAddress());
    },
  },
  {
    id: 'mask',
    value: ({conn}) => {
      const ip = conn.root.get(Ipv4);

      return textOf(ip === undefined ? showValue(conn.root, 'mask') : ip.getCurrentMask());
    },
  },
  {
    id: 'gateway',
    value: ({gateway}) => textOf(gateway),
  },
  {
    id: 'dns',
    value: ({dns}) => dns.length === 0 ? null : dns.join(', '),
  },
  {
    id: 'mac',
    value: ({conn}) => textOf(conn.root.getCurrentMac()),
  },
  {
    id: 'ipv6',
    value: ({conn}) => {
      const addresses = ipv6Addresses(showValue(conn.root, 'ipv6'));

      return addresses.length === 0 ? null : addresses.join(', ');
    },
  },
];
