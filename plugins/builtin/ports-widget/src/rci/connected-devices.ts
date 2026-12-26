import type {PluginRciManager, RciQuery} from '@mndw/sdk';
import {hotspotQuery} from './hotspot.js';

export function deviceListQuery(): RciQuery {
  return {path: 'show.device-list'};
}

export function deviceListProbeQuery(): RciQuery {
  return {path: 'probe', data: 'show device-list'};
}

/** True when the firmware has the command and this account may run it. */
export function isDeviceListAvailable(reply: unknown): boolean {
  if (typeof reply !== 'object' || reply === null) {
    return false;
  }

  const {found, permitted} = reply as {found?: unknown; permitted?: unknown};

  return found === true && permitted === true;
}

// The probe is asked once per device session. The rci manager is what a session owns (every instance of the
// widget gets the same one), so the answer is kept against it and dies with it; no module-wide flag survives a
// switch to another device.
const probes = new WeakMap<PluginRciManager, Promise<boolean>>();

function probeDeviceList(rci: PluginRciManager): Promise<boolean> {
  let probe = probes.get(rci);

  if (probe === undefined) {
    const pending: Promise<boolean> = rci.query(deviceListProbeQuery())
      .then((reply: unknown) => isDeviceListAvailable(reply))
      .catch(() => {
        // A failed probe says nothing about the firmware: use the fallback now and ask again on the next read.
        if (probes.get(rci) === pending) {
          probes.delete(rci);
        }

        return false;
      });

    probe = pending;

    probes.set(rci, probe);
  }

  return probe;
}

/**
 * The query that lists the connected devices: `show device-list` when the firmware has it, else `show ip hotspot`.
 * Both replies are `{host: [...]}` with the same host fields, so `parseHotspotDevices` reads either.
 */
export async function connectedDevicesQuery(rci: PluginRciManager): Promise<RciQuery> {
  return await probeDeviceList(rci) ? deviceListQuery() : hotspotQuery();
}
