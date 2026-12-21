import {describe, expect, it} from 'vitest';
import {ipv4NetworkLabel, isIpv4InNetwork, isIpv4UsableHost, isValidIpv4, parseIpv4Network} from './ipv4';

describe('IPv4 validation', () => {
  it('accepts valid IPv4 addresses and checks membership in the device network', () => {
    const network = parseIpv4Network('192.168.1.1', '255.255.255.0');

    expect(isValidIpv4('192.168.1.100')).toBe(true);
    expect(isValidIpv4('999.168.1.100')).toBe(false);
    expect(network).not.toBeNull();
    expect(network === null ? false : isIpv4InNetwork('192.168.1.100', network)).toBe(true);
    expect(network === null ? true : isIpv4InNetwork('192.168.2.100', network)).toBe(false);
    expect(network === null ? '' : ipv4NetworkLabel(network)).toBe('192.168.1.0/24');
  });

  it('refuses network, broadcast, and device interface addresses', () => {
    const network = parseIpv4Network('192.168.1.1', '255.255.255.0');

    expect(network === null ? true : isIpv4UsableHost('192.168.1.0', network)).toBe(false);
    expect(network === null ? true : isIpv4UsableHost('192.168.1.255', network)).toBe(false);
    expect(network === null ? true : isIpv4UsableHost('192.168.1.1', network)).toBe(false);
    expect(network === null ? false : isIpv4UsableHost('192.168.1.20', network)).toBe(true);
  });
});
