export interface Ipv4Network {
  address: number;
  prefixLength: number;
}

export function ipv4Number(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }

  const octets = value.split('.');

  if (
    octets.length !== 4
    || !octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) >= 0 && Number(octet) <= 255)
  ) {
    return null;
  }

  return octets.reduce((address, octet) => address * 256 + Number(octet), 0);
}

export function isValidIpv4(value: string): boolean {
  return ipv4Number(value) !== null;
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

export function isIpv4InNetwork(value: string, network: Ipv4Network): boolean {
  const address = ipv4Number(value);
  const blockSize = 2 ** (32 - network.prefixLength);

  return address !== null && Math.floor(address / blockSize) === Math.floor(network.address / blockSize);
}

export function isIpv4UsableHost(value: string, network: Ipv4Network): boolean {
  const address = ipv4Number(value);

  if (address === null || !isIpv4InNetwork(value, network)) {
    return false;
  }

  const blockSize = 2 ** (32 - network.prefixLength);
  const networkAddress = Math.floor(network.address / blockSize) * blockSize;
  const broadcastAddress = networkAddress + blockSize - 1;

  return address !== networkAddress && address !== broadcastAddress && address !== network.address;
}

export function ipv4NetworkLabel(network: Ipv4Network): string {
  const blockSize = 2 ** (32 - network.prefixLength);
  const networkAddress = Math.floor(network.address / blockSize) * blockSize;
  const octets = [
    Math.floor(networkAddress / 16_777_216),
    Math.floor(networkAddress / 65_536) % 256,
    Math.floor(networkAddress / 256) % 256,
    networkAddress % 256,
  ];

  return `${octets.join('.')}/${network.prefixLength}`;
}
