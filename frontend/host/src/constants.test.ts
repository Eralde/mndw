import {describe, expect, it} from 'vitest';
import {FALLBACK_DEVICE_INFO} from './constants.js';

describe('FALLBACK_DEVICE_INFO', () => {
  it('pins the frozen unknown-device shape handed to plugin contexts', () => {
    expect(FALLBACK_DEVICE_INFO).toStrictEqual({
      deviceName: 'Unknown',
      vendor: 'Unknown',
      manufacturer: 'Unknown',
      model: 'Unknown',
      series: 'Unknown',
      region: 'Unknown',
      hwId: 'Unknown',
      hwVersion: 'Unknown',
      firmwareVersion: 'Unknown',
      firmwareRelease: 'Unknown',
      features: [],
      components: [],
      switchports: {list: [], layout: [], hasPortStats: false},
      usb: {ports: []},
    });
    expect(Object.isFrozen(FALLBACK_DEVICE_INFO)).toBe(true);
    expect(Object.isFrozen(FALLBACK_DEVICE_INFO.features)).toBe(true);
    expect(Object.isFrozen(FALLBACK_DEVICE_INFO.components)).toBe(true);
    expect(Object.isFrozen(FALLBACK_DEVICE_INFO.switchports.list)).toBe(true);
    expect(Object.isFrozen(FALLBACK_DEVICE_INFO.switchports.layout)).toBe(true);
    expect(Object.isFrozen(FALLBACK_DEVICE_INFO.usb.ports)).toBe(true);
  });
});
