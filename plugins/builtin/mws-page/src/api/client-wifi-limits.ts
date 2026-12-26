import {MwsApiParseError, normalizeMac} from './normalize';
import type {MwsWlanNetwork} from './rci.types';

/**
 * Parsers for the reads behind a client's Wi-Fi limits (allowed nodes and allowed band).
 *
 * `show sc interface` also holds RADIUS secrets, so `parseMacBandRestrictions` copies out only the `mac.band` list
 * and its errors never quote the answer.
 */

export const BAND_2_4 = '0';
export const BAND_5 = '1';

/** What a client may use in one segment. `other` is a restriction to a band this page cannot write (6 GHz). */
export type ClientBandChoice = 'both' | typeof BAND_2_4 | typeof BAND_5 | 'other';

/** The choices the page can write. */
export type WritableClientBandChoice = Exclude<ClientBandChoice, 'other'>;

export interface ClientZoneEntry {
  /** Client MAC, lowercase. */
  mac: string;
  cid: string;
}

export interface MacBandRestriction {
  segment: string;
  /** Client MAC, lowercase. */
  mac: string;
  /** Native band index: "0" = 2.4 GHz, "1" = 5 GHz, "2" = 6 GHz. */
  band: string;
}

export class ClientWifiLimitsParseError extends MwsApiParseError {
  public constructor(message: string) {
    super(message);

    this.name = 'ClientWifiLimitsParseError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function toBandIndex(value: unknown): string | null {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return String(value);
  }

  return toNonEmptyString(value);
}

/** The native API turns a single object into a one-item list; the device answers either way. */
function toList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

function lowerMac(value: string): string | null {
  try {
    return normalizeMac(value);
  } catch {
    return null;
  }
}

/**
 * Reads `show sc mws zone`: an array of `{mac, cid}`, or a single object. Null, undefined, `[]` and `{}` are "no
 * entries". An entry without a valid MAC or a cid throws: a half-read list would show "all nodes" for a client that
 * is pinned, and a save would then overwrite the pin.
 */
export function parseZoneEntries(raw: unknown): ClientZoneEntry[] {
  if (raw === null || raw === undefined) {
    return [];
  }

  if (isRecord(raw) && Object.keys(raw).length === 0) {
    return [];
  }

  if (!Array.isArray(raw) && !isRecord(raw)) {
    throw new ClientWifiLimitsParseError('show.sc.mws.zone: expected an array or an object');
  }

  return toList(raw).map((entry, index) => {
    const mac = isRecord(entry) && typeof entry.mac === 'string' ? lowerMac(entry.mac) : null;
    const cid = isRecord(entry) ? toNonEmptyString(entry.cid) : null;

    if (mac === null || cid === null) {
      throw new ClientWifiLimitsParseError(`show.sc.mws.zone: entry #${index} needs a MAC and a cid`);
    }

    return {mac, cid};
  });
}

/** The cids a client is pinned to, in the stored order. Empty means the client may use every node. */
export function zoneCidsForMac(entries: readonly ClientZoneEntry[], mac: string): string[] {
  const wanted = normalizeMac(mac);

  return entries.filter((entry) => entry.mac === wanted).map((entry) => entry.cid);
}

/**
 * Reads `show sc interface` (a map of interface name to config) and returns every `mac.band` entry, with the
 * segment it belongs to. `mac.band` is an object or a list. An interface without it contributes nothing.
 */
export function parseMacBandRestrictions(raw: unknown): MacBandRestriction[] {
  if (raw === null || raw === undefined) {
    return [];
  }

  if (!isRecord(raw)) {
    throw new ClientWifiLimitsParseError('show.sc.interface: expected an object of interfaces');
  }

  const restrictions: MacBandRestriction[] = [];

  for (const [segment, entry] of Object.entries(raw)) {
    const bands = isRecord(entry) && isRecord(entry.mac) ? entry.mac.band : undefined;

    if (bands === undefined || bands === null) {
      continue;
    }

    toList(bands).forEach((item, index) => {
      const mac = isRecord(item) && typeof item.mac === 'string' ? lowerMac(item.mac) : null;
      const band = isRecord(item) ? toBandIndex(item.band) : null;

      if (mac === null || band === null) {
        throw new ClientWifiLimitsParseError(`show.sc.interface: mac.band entry #${index} needs a MAC and a band`);
      }

      restrictions.push({segment, mac, band});
    });
  }

  return restrictions;
}

/**
 * What the client may use in `segment`. No entry means both bands. When the list holds several entries for the
 * MAC, the last one counts, as in the native UI.
 */
export function clientBandChoice(
  restrictions: readonly MacBandRestriction[],
  segment: string,
  mac: string,
): ClientBandChoice {
  const wanted = normalizeMac(mac);
  const entry = restrictions.filter((item) => item.segment === segment && item.mac === wanted).at(-1);

  if (entry === undefined) {
    return 'both';
  }

  if (entry.band === BAND_2_4 || entry.band === BAND_5) {
    return entry.band;
  }

  return 'other';
}

/** Reads `show identification` and returns the controller's cid, or null when the answer has none. */
export function parseControllerCid(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  if (!isRecord(raw)) {
    throw new ClientWifiLimitsParseError('show.identification: expected an object');
  }

  return toNonEmptyString(raw.cid);
}

/** Band indexes of the networks bound to `segment`, in any state (native `getSegmentWlanBands`). */
export function segmentWlanBands(networks: readonly MwsWlanNetwork[], segment: string): string[] {
  return networks
    .filter((network) => network.segment === segment)
    .flatMap((network) => network.bands);
}

/** Segments that have a 2.4 GHz and a 5 GHz network: the only ones where a band choice means something. */
export function dualBandSegments(networks: readonly MwsWlanNetwork[]): string[] {
  const segments = new Set<string>();

  for (const network of networks) {
    if (network.segment !== null) {
      segments.add(network.segment);
    }
  }

  return [...segments].filter((segment) => {
    const bands = segmentWlanBands(networks, segment);

    return bands.includes(BAND_2_4) && bands.includes(BAND_5);
  });
}
