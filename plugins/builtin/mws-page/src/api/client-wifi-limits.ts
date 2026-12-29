import {MwsApiParseError, normalizeMac} from './normalize';

/** Parsers for the reads that name the nodes a client is pinned to: the table marks and the extender removal. */

export interface ClientZoneEntry {
  /** Client MAC, lowercase. */
  mac: string;
  cid: string;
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
