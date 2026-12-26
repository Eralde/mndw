import {MwsApiParseError} from './normalize';
import type {MwsWlanNetwork} from './rci.types';

/**
 * Parser for `show sc mws wlan`.
 *
 * The raw answer holds each mesh network's Wi-Fi password, FT key and RADIUS secret in clear text. This module is the
 * only code that may look at it. It copies out the fields of `MwsWlanNetwork` and nothing else: the password is
 * reduced to a boolean, and no key value or key field name reaches the result or an error message. Callers keep the
 * parsed list and drop the raw object.
 */

export class MwsWlanParseError extends MwsApiParseError {
  public constructor(message: string) {
    super(message);

    this.name = 'MwsWlanParseError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function toNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function toBandIndex(value: unknown): string | null {
  if (typeof value === 'number' && Number.isInteger(value)) {
    return String(value);
  }

  if (typeof value === 'string') {
    return toNonEmptyString(value);
  }

  const entry = asRecord(value);

  return entry === null ? null : toBandIndex(entry.index ?? entry.band);
}

function parseBands(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((band) => toBandIndex(band))
    .filter((band): band is string => band !== null);
}

function parseNetwork(id: string, raw: Record<string, unknown>): MwsWlanNetwork {
  const wpa = asRecord(raw.wpa);
  const sae = asRecord(wpa?.sae);

  return {
    id,
    ssid: toNonEmptyString(asRecord(raw.ssid)?.name),
    enabled: raw.enable === true,
    bands: parseBands(raw.band),
    segment: toNonEmptyString(asRecord(raw.bind)?.interface),
    encryption: typeof raw.encryption === 'string' ? raw.encryption : '',
    hasPsk: toNonEmptyString(wpa?.psk) !== null,
    saeExtKey: asRecord(sae?.['ext-key'])?.enable === true,
    gcmp256: wpa?.gcmp256 === true,
  };
}

/**
 * Turns the raw `show sc mws wlan` answer (a map of network id to network) into the key-free list. An empty object
 * or null is "no networks". Any other shape, or a network entry that is not an object, throws a
 * `MwsWlanParseError` whose message holds no part of the answer.
 */
export function parseMwsWlanNetworks(raw: unknown): MwsWlanNetwork[] {
  if (raw === null || raw === undefined) {
    return [];
  }

  if (!isRecord(raw)) {
    throw new MwsWlanParseError('show.sc.mws.wlan: expected an object of networks');
  }

  const networks: MwsWlanNetwork[] = [];

  Object.entries(raw).forEach(([id, entry], position) => {
    if (!isRecord(entry)) {
      throw new MwsWlanParseError(`show.sc.mws.wlan: network #${position} is not an object`);
    }

    networks.push(parseNetwork(id, entry));
  });

  return networks;
}

/**
 * Reads `show sc interface` (a map of interface name to config) and returns the names of the segments that have
 * RADIUS settings (`wpa-eap.radius`). Only the names are kept; the RADIUS settings, which carry a secret, are
 * checked for presence and never copied.
 */
export function parseRadiusSegments(raw: unknown): ReadonlySet<string> {
  const segments = new Set<string>();

  if (raw === null || raw === undefined) {
    return segments;
  }

  if (!isRecord(raw)) {
    throw new MwsWlanParseError('show.sc.interface: expected an object of interfaces');
  }

  for (const [name, entry] of Object.entries(raw)) {
    const radius = asRecord(asRecord(entry)?.['wpa-eap'])?.radius;

    if (radius !== undefined && radius !== null) {
      segments.add(name);
    }
  }

  return segments;
}
