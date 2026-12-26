export interface Ipv4Network {
  readonly address: number;
  readonly prefixLength: number;
}

export function ipv4Number(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }

  const octets = value.split('.');

  if (
    octets.length !== 4
    || !octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
  ) {
    return null;
  }

  return octets.reduce((address, octet) => address * 256 + Number(octet), 0);
}

export function parseIpv4Network(address: unknown, mask: unknown): Ipv4Network | null {
  const addressNumber = ipv4Number(address);
  const maskNumber = ipv4Number(mask);

  if (addressNumber === null || maskNumber === null) {
    return null;
  }

  const maskBits = maskNumber.toString(2).padStart(32, '0');

  if (!/^1*0*$/.test(maskBits)) {
    return null;
  }

  const zeroIndex = maskBits.indexOf('0');

  return {address: addressNumber, prefixLength: zeroIndex === -1 ? 32 : zeroIndex};
}

function blockOf(network: Ipv4Network): {readonly start: number; readonly size: number} {
  const size = 2 ** (32 - network.prefixLength);

  return {start: Math.floor(network.address / size) * size, size};
}

/** `192.168.1.0/24`. */
export function ipv4NetworkLabel(network: Ipv4Network): string {
  const {start} = blockOf(network);
  const octets = [
    Math.floor(start / 16_777_216),
    Math.floor(start / 65_536) % 256,
    Math.floor(start / 256) % 256,
    start % 256,
  ];

  return `${octets.join('.')}/${network.prefixLength}`;
}

/** Parses a label made by `ipv4NetworkLabel`. */
export function parseIpv4NetworkLabel(label: string): Ipv4Network | null {
  const [address, prefix, ...rest] = label.split('/');
  const prefixLength = Number(prefix);
  const addressNumber = ipv4Number(address);

  if (
    rest.length > 0
    || addressNumber === null
    || !/^\d{1,2}$/.test(prefix ?? '')
    || prefixLength > 32
  ) {
    return null;
  }

  return {address: addressNumber, prefixLength};
}

/** In the network and neither its network address, its broadcast address nor the device's own address in it. */
export function isIpv4UsableHost(value: string, network: Ipv4Network, ownAddress: string | null): boolean {
  const address = ipv4Number(value);
  const {start, size} = blockOf(network);

  return address !== null && address > start && address < start + size - 1 && address !== ipv4Number(ownAddress);
}

export function isIpv4InNetwork(value: string, network: Ipv4Network): boolean {
  const address = ipv4Number(value);
  const {start, size} = blockOf(network);

  return address !== null && address >= start && address < start + size;
}
