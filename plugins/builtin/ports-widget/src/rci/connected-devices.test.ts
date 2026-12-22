import type {PluginRciManager} from '@mndw/sdk';
import {describe, expect, it, vi} from 'vitest';
import deviceListCapture from '../fixtures/show-device-list.sanitized.json';
import hotspotCapture from '../fixtures/show-ip-hotspot.extender.sanitized.json';
import probeFound from '../fixtures/probe-show-device-list.json';
import probeMissing from '../fixtures/probe-missing.json';
import {connectedDevicesQuery, isDeviceListAvailable} from './connected-devices.js';
import {parseHotspotDevices} from './hotspot.js';

const probeReply = (capture: {probe: unknown}[]): unknown => capture[0]?.probe;

function fakeRci(query: (request: unknown) => Promise<unknown>): {rci: PluginRciManager; query: typeof query} {
  const spy = vi.fn(query);

  return {rci: {query: spy} as unknown as PluginRciManager, query: spy};
}

describe('isDeviceListAvailable', () => {
  it('needs the command to exist and to be permitted', () => {
    expect(isDeviceListAvailable(probeReply(probeFound))).toBe(true);
    expect(isDeviceListAvailable(probeReply(probeMissing))).toBe(false);
    expect(isDeviceListAvailable({found: true, permitted: false})).toBe(false);
    expect(isDeviceListAvailable({found: true})).toBe(false);
    expect(isDeviceListAvailable(undefined)).toBe(false);
  });
});

describe('connectedDevicesQuery', () => {
  it('uses show device-list when the probe finds it, and asks the probe once per session', async () => {
    const {rci, query} = fakeRci(() => Promise.resolve(probeReply(probeFound)));

    expect(await connectedDevicesQuery(rci)).toEqual({path: 'show.device-list'});
    expect(await connectedDevicesQuery(rci)).toEqual({path: 'show.device-list'});
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith({path: 'probe', data: 'show device-list'});
  });

  it('keeps show ip hotspot when the firmware lacks the command, and does not ask again', async () => {
    const {rci, query} = fakeRci(() => Promise.resolve(probeReply(probeMissing)));

    expect(await connectedDevicesQuery(rci)).toEqual({path: 'show.ip.hotspot'});
    expect(await connectedDevicesQuery(rci)).toEqual({path: 'show.ip.hotspot'});
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('shares one probe between reads that start together', async () => {
    const {rci, query} = fakeRci(() => Promise.resolve(probeReply(probeFound)));

    await Promise.all([connectedDevicesQuery(rci), connectedDevicesQuery(rci)]);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('falls back when the probe fails and asks again on the next read', async () => {
    let fail = true;
    const {rci, query} = fakeRci(() =>
      fail ? Promise.reject(new Error('rci unavailable')) : Promise.resolve(probeReply(probeFound))
    );

    expect(await connectedDevicesQuery(rci)).toEqual({path: 'show.ip.hotspot'});

    fail = false;

    expect(await connectedDevicesQuery(rci)).toEqual({path: 'show.device-list'});
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('keeps the answer apart for each session', async () => {
    const first = fakeRci(() => Promise.resolve(probeReply(probeFound)));
    const second = fakeRci(() => Promise.resolve(probeReply(probeMissing)));

    expect(await connectedDevicesQuery(first.rci)).toEqual({path: 'show.device-list'});
    expect(await connectedDevicesQuery(second.rci)).toEqual({path: 'show.ip.hotspot'});
  });
});

describe('connected devices from the captured replies', () => {
  // The queries return the object under the command's path; the captures keep the raw reply of the device.
  const deviceList = deviceListCapture[0]?.show['device-list'];
  const hotspot = hotspotCapture[0]?.show.ip.hotspot;

  it('names the wired client by its port and the wired Mesh extender by mws.port; Wi-Fi hosts have no port', () => {
    expect(parseHotspotDevices(deviceList)).toEqual({2: ['Device 2'], 0: ['Device 6']});
  });

  it('reads show device-list and show ip hotspot to the same ports and names', () => {
    expect(parseHotspotDevices(deviceList)).toEqual(parseHotspotDevices(hotspot));
  });
});
