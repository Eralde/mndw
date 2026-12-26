import type {
  BridgeInterfaceRecord,
  ClientConnection,
  DeviceHostRecord,
  FwUpdateSandbox,
  MwsMemberBackhaul,
  MwsMemberPort,
  MwsMemberRecord,
  MwsMemberSystem,
  RawBridgeInterface,
  RawDeviceHost,
  RawMwsMember,
  RawMwsMemberBackhaul,
  RawMwsMemberPort,
  RawShowVersion,
  ShowVersionRecord,
} from './rci.types';

export class MwsApiParseError extends Error {
  public constructor(message: string) {
    super(message);

    this.name = 'MwsApiParseError';
  }
}

const MAC_SUFFIX_RE = /((?:[0-9a-f]{2}:){5}[0-9a-f]{2})$/;
const HEX_PAIR_RE = /^[0-9a-f]{2}$/i;
const HEX_QUAD_RE = /^[0-9a-f]{4}$/i;

// parseMacAddress applies the shared MAC rule from
// contracts/mws-member/mac-addresses.json: six bytes, canonical lowercase
// colon form. It accepts the same forms as net.ParseMAC: colon- or
// hyphen-separated byte pairs and four-hex-digit dot groups
// (aabb.ccdd.eeff). It trims nothing, so padded input is invalid.
function parseMacAddress(value: string): string | null {
  const colon = value.split(':');

  if (colon.length === 6 && colon.every((part) => HEX_PAIR_RE.test(part))) {
    return colon.join(':').toLowerCase();
  }

  const hyphen = value.split('-');

  if (hyphen.length === 6 && hyphen.every((part) => HEX_PAIR_RE.test(part))) {
    return hyphen.join(':').toLowerCase();
  }

  const dots = value.split('.');

  if (dots.length === 3 && dots.every((part) => HEX_QUAD_RE.test(part))) {
    return dots.map((part) => `${part.slice(0, 2)}:${part.slice(2)}`).join(':')
      .toLowerCase();
  }

  return null;
}

export function normalizeMac(value: string): string {
  const address = parseMacAddress(value);

  if (address === null) {
    throw new MwsApiParseError(`invalid MAC: ${value}`);
  }

  return address;
}

export function parentMacFromBridge(bridge: string): string | null {
  const match = MAC_SUFFIX_RE.exec(bridge.trim().toLowerCase());

  return match ? match[1] : null;
}

function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function toFiniteNumber(value: unknown): number | null {
  const candidate = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;

  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : null;
}

function normalizeSystem(raw: RawMwsMember['system']): MwsMemberSystem | null {
  if (raw === undefined || raw === null) {
    return null;
  }

  const memoryMatch = /^(\d+)\/(\d+)$/.exec(raw.memory ?? '');

  return {
    cpuload: toFiniteNumber(raw.cpuload),
    memoryUsed: memoryMatch ? Number(memoryMatch[1]) : null,
    memoryTotal: memoryMatch ? Number(memoryMatch[2]) : null,
    uptime: toFiniteNumber(raw.uptime),
  };
}

function normalizeBackhaul(raw: RawMwsMemberBackhaul | undefined): MwsMemberBackhaul | null {
  if (raw === undefined || raw === null) {
    return null;
  }

  const bridge = toNonEmptyString(raw.bridge);
  const duplex = typeof raw.duplex === 'boolean' ? (raw.duplex ? 'full' : 'half') : toNonEmptyString(raw.duplex);

  return {
    uplink: toNonEmptyString(raw.uplink),
    bridge,
    parentMac: bridge === null ? null : parentMacFromBridge(bridge),
    ap: toNonEmptyString(raw.ap),
    rssi: toFiniteNumber(raw.rssi),
    txrate: toFiniteNumber(raw.txrate),
    mode: toNonEmptyString(raw.mode),
    security: toNonEmptyString(raw.security),
    cost: toFiniteNumber(raw.cost),
    speed: toNonEmptyString(raw.speed),
    duplex,
    portLabel: toNonEmptyString(raw['port-label']),
  };
}

function normalizePorts(raw: RawMwsMemberPort[] | undefined): MwsMemberPort[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  return raw.map((port, index) => {
    const duplex = typeof port.duplex === 'boolean'
      ? (port.duplex ? 'full' : 'half')
      : toNonEmptyString(port.duplex);

    return {
      index,
      label: toNonEmptyString(port.label) ?? `Port ${index}`,
      appearance: toNonEmptyString(port.appearance),
      link: toNonEmptyString(port.link),
      speed: toNonEmptyString(port.speed),
      duplex,
    };
  });
}

function normalizeSandboxes(raw: RawMwsMember['fw-update-sandboxes']): FwUpdateSandbox[] {
  if (!Array.isArray(raw)) {
    return [];
  }

  return raw
    .filter((entry): entry is {version: string; name: string} =>
      typeof entry?.version === 'string' && typeof entry?.name === 'string'
    )
    .map((entry) => ({version: entry.version, name: entry.name}));
}

const RCI_WALK_MAX_DEPTH = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function walkRciErrors(value: unknown, depth: number, found: string[]): void {
  if (depth > RCI_WALK_MAX_DEPTH || typeof value !== 'object' || value === null) {
    return;
  }

  if (isRecord(value) && value.status === 'error') {
    found.push(toNonEmptyString(value.message) ?? '');

    return;
  }

  for (const child of Object.values(value)) {
    walkRciErrors(child, depth + 1, found);
  }
}

/**
 * Collects the message of every object under a member's `rci` that has `status: "error"`, in answer order, text
 * unchanged (device language). The numeric `rci.errors` counter alone raises nothing. An error object without a
 * message contributes `''`, which the UI shows as a generic text.
 */
export function collectRciErrors(rci: unknown): string[] {
  const found: string[] = [];

  walkRciErrors(rci, 0, found);

  return found;
}

function normalizeCapabilities(raw: RawMwsMember['capabilities']): Readonly<Record<string, boolean>> {
  if (!isRecord(raw)) {
    return {};
  }

  const entries = Object.entries(raw).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean');

  return Object.fromEntries(entries);
}

export function normalizeMembers(raw: unknown): MwsMemberRecord[] {
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && Object.keys(raw).length === 0) {
    return [];
  }

  if (!Array.isArray(raw)) {
    throw new MwsApiParseError('show.mws.member: expected an array');
  }

  const members: MwsMemberRecord[] = [];

  for (const entry of raw as RawMwsMember[]) {
    const cid = toNonEmptyString(entry?.cid);
    const macValue = toNonEmptyString(entry?.mac);
    // One bad node must not hide the rest of the list: skip it, matching the daemon.
    const mac = macValue === null ? null : parseMacAddress(macValue);

    if (cid === null || mac === null) {
      continue;
    }

    const capabilities = normalizeCapabilities(entry.capabilities);

    members.push({
      cid,
      mac,
      model: toNonEmptyString(entry.model),
      knownHost: toNonEmptyString(entry['known-host']),
      ip: toNonEmptyString(entry.ip),
      fw: toNonEmptyString(entry.fw),
      fwAvailable: toNonEmptyString(entry['fw-available']),
      system: normalizeSystem(entry.system),
      backhaul: normalizeBackhaul(entry.backhaul),
      dualBand: entry.capabilities?.['dual-band'] === true,
      hwId: toNonEmptyString(entry['hw-id'] ?? entry.hw_id),
      mode: toNonEmptyString(entry.mode),
      region: toNonEmptyString(entry.region),
      ports: normalizePorts(entry.port),
      fwUpdateAvailable: entry['fw-update-available'] === true,
      fwUpdateSandboxes: normalizeSandboxes(entry['fw-update-sandboxes']),
      wirelessBands: Array.isArray(entry.wireless?.band)
        ? entry.wireless.band
          .map((band) => typeof band === 'string' ? band : toNonEmptyString(band.index))
          .filter((band): band is string => band !== null)
        : [],
      deviceErrors: collectRciErrors(entry.rci),
      deleted: entry.deleted === true,
      capabilities,
      hasModem: capabilities['embedded-modem'] === true,
    });
  }

  return members;
}

function toNonEmptyPort(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }

  return toNonEmptyString(value);
}

function isReported(value: unknown): boolean {
  return typeof value === 'string' ? value.trim() !== '' : value !== undefined && value !== null && value !== false;
}

/**
 * The one rule for how a host is connected. A port (own or behind `mws`) means a cable, an access point (`ap`,
 * `mws.ap`) or `mld` means Wi-Fi, and a host with none of them stays `unknown`.
 */
export function classifyConnection(host: RawDeviceHost): ClientConnection {
  if (toNonEmptyPort(host.port) !== null || toNonEmptyPort(host.mws?.port) !== null) {
    return 'wired';
  }

  if (isReported(host.ap) || isReported(host.mws?.ap) || isReported(host.mld)) {
    return 'wifi';
  }

  return 'unknown';
}

export function normalizeDeviceHosts(raw: unknown): DeviceHostRecord[] {
  const hosts = (raw as {host?: unknown} | null)?.host;

  if (!Array.isArray(hosts)) {
    throw new MwsApiParseError('show.device-list: expected a host array');
  }

  const kept = hosts.filter((host: RawDeviceHost) =>
    host?.['system-mode'] !== 'extender' && host?.['mws-backhaul'] !== true && host?.active === true
  );

  return kept.map((host: RawDeviceHost, index) => {
    const mac = toNonEmptyString(host.mac);

    if (mac === null) {
      throw new MwsApiParseError(`show.device-list host[${index}]: mac is required`);
    }

    const normalizedMac = normalizeMac(mac);
    const connection = classifyConnection(host);
    // A host cabled to an extender reports its port and speed under `mws`, not at the top level.
    const ownPort = toNonEmptyPort(host.port);

    return {
      mac: normalizedMac,
      name: toNonEmptyString(host.name) ?? toNonEmptyString(host.hostname) ?? normalizedMac,
      registered: host.registered === true,
      ip: toNonEmptyString(host.ip),
      uptime: toFiniteNumber(host.uptime),
      lastSeen: toFiniteNumber(host['last-seen']),
      connection,
      port: connection === 'wired' ? ownPort ?? toNonEmptyPort(host.mws?.port) : null,
      speed: connection === 'wired' ? toFiniteNumber(ownPort === null ? host.mws?.speed : host.speed) : null,
      active: host.active === true,
      mwsCid: toNonEmptyString(host.mws?.cid),
    };
  });
}

export function normalizeBridge(raw: unknown): BridgeInterfaceRecord {
  const bridge = raw as RawBridgeInterface | null;
  const mac = toNonEmptyString(bridge?.mac);

  if (mac === null) {
    throw new MwsApiParseError('show.interface Bridge0: mac is required');
  }

  return {
    mac: normalizeMac(mac),
    address: toNonEmptyString(bridge?.address),
    uptime: toFiniteNumber(bridge?.uptime),
    isOnline: bridge?.state === 'up' || bridge?.link === 'up' || bridge?.connected === 'yes',
  };
}

export function normalizeVersion(raw: unknown): ShowVersionRecord {
  const version = raw as RawShowVersion | null;

  return {
    model: toNonEmptyString(version?.model) ?? toNonEmptyString(version?.description),
    firmware: toNonEmptyString(version?.title) ?? toNonEmptyString(version?.release),
  };
}

export function normalizeControllerDescription(raw: unknown): string | null {
  const value = typeof raw === 'string'
    ? raw
    : (raw as {data?: unknown; description?: unknown} | null)?.data
      ?? (raw as {data?: unknown; description?: unknown} | null)?.description;

  const description = toNonEmptyString(value);

  return description === null ? null : description.trim();
}
