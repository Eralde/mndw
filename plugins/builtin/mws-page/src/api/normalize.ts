import type {BridgeInterfaceRecord, RawBridgeInterface, RawShowVersion, ShowVersionRecord} from './rci.types';

export class MwsApiParseError extends Error {
  public constructor(message: string) {
    super(message);

    this.name = 'MwsApiParseError';
  }
}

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

function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function toFiniteNumber(value: unknown): number | null {
  const candidate = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;

  return typeof candidate === 'number' && Number.isFinite(candidate) ? candidate : null;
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
