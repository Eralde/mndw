import type {RciQuery} from '@mndw/sdk';

export type HotspotDevices = Record<string, string[]>;

export function hotspotQuery(): RciQuery {
  return {path: 'show.ip.hotspot'};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') {
      return value.trim();
    }
  }

  return null;
}

export function parseHotspotDevices(reply: unknown): HotspotDevices {
  if (!isRecord(reply) || !Array.isArray(reply.host)) {
    return {};
  }

  const devices: HotspotDevices = {};

  for (const host of reply.host) {
    if (!isRecord(host) || host.active !== true) {
      continue;
    }

    const label = firstString(host.port, isRecord(host.mws) ? host.mws.port : null);
    const name = firstString(host.name, host.hostname, host.mac);

    if (label === null || name === null) {
      continue;
    }

    (devices[label] ??= []).push(name);
  }

  return devices;
}
