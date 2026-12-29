import type {MwsNodeLink, MwsSnapshot} from '@mndw/sdk';
import type {MwsMemberBackhaul, MwsMemberRecord} from './rci.types';

function memberCapabilities(
  capabilities: Readonly<Partial<Record<string, boolean>>>,
): Readonly<Record<string, boolean>> {
  const result: Record<string, boolean> = {};

  for (const [name, value] of Object.entries(capabilities)) {
    if (typeof value === 'boolean') {
      result[name] = value;
    }
  }

  return result;
}

function memberBackhaul(link: MwsNodeLink | null): MwsMemberBackhaul | null {
  if (link === null) {
    return null;
  }

  if (link.kind === 'wifi') {
    return {
      parentMac: link.parentMac,
      ap: link.accessPoint ?? '',
      rssi: link.rssi,
      txrate: link.txRateMbps,
      mode: link.standard,
      security: link.security,
      speed: null,
      duplex: null,
      portLabel: null,
    };
  }

  if (link.kind === 'wired') {
    return {
      parentMac: link.parentMac,
      ap: null,
      rssi: null,
      txrate: null,
      mode: null,
      security: null,
      speed: link.speedMbps === null ? null : String(link.speedMbps),
      duplex: link.duplex,
      portLabel: link.port,
    };
  }

  return {
    parentMac: link.parentMac,
    ap: null,
    rssi: null,
    txrate: null,
    mode: null,
    security: null,
    speed: null,
    duplex: null,
    portLabel: null,
  };
}

/** Restores the page record shape from the shared host snapshot. */
export function mwsNodes(snapshot: MwsSnapshot): MwsMemberRecord[] {
  return snapshot.extenders.map((node) => {
    const capabilities = memberCapabilities(node.capabilities);

    return {
      cid: node.cid,
      mac: node.mac,
      model: node.model,
      knownHost: node.name,
      ip: node.ipv4,
      fw: node.firmware.version,
      fwAvailable: node.firmware.available,
      system: node.load === null
        ? null
        : {
          cpuload: node.load.cpuPercent,
          memoryUsed: node.load.memoryUsedKb,
          memoryTotal: node.load.memoryTotalKb,
          uptime: node.load.uptimeSec,
        },
      backhaul: memberBackhaul(node.link),
      dualBand: capabilities['dual-band'] === true,
      hwId: node.hardwareId,
      ports: node.ports.map((port) => ({
        index: port.index,
        label: port.label ?? `Port ${port.index}`,
        appearance: port.appearance,
        link: port.link,
        speed: port.speedMbps === null ? null : String(port.speedMbps),
        duplex: port.duplex,
      })),
      fwUpdateAvailable: node.firmware.updateAvailable,
      fwUpdateSandboxes: node.firmware.channels.map((channel) => ({version: channel.version, name: channel.name})),
      wirelessBands: node.bands.map((band) => band === '2.4' ? '0' : band === '5' ? '1' : '2'),
      deviceErrors: [...node.deviceErrors],
      deleted: node.removing,
      capabilities,
      hasModem: capabilities['embedded-modem'] === true,
    };
  });
}
