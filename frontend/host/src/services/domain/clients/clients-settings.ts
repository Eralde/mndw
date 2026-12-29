import {type RciQuery, RciResponseHelper} from '@rci-tools/core';
import {
  type ClientAccess,
  type ClientBandChoice,
  type ClientChange,
  type ClientLanNetwork,
  type ClientSchedule,
  type ClientSettings,
  type ClientSpeedLimit,
  type ClientWifiNode,
  ClientsReadError,
} from '@mndw/sdk';
import {isRecord} from '../policies/policies-utils.js';
import {
  AccessParseError,
  type HostAccessRow,
  NO_SAVED_ROW,
  type SavedHost,
  parseHostAccessRows,
  parsePolicyIds,
  parseSavedHost,
  parseSchedules,
  readAccess,
} from './clients-access.js';
import {ipv4NetworkLabel, isIpv4InNetwork, parseIpv4Network} from './clients-ipv4.js';
import {
  DEFAULT_PRIORITY,
  SPEED_LIMIT_QUERY,
  limitOfShapeRows,
  parseShapeRows,
  resolveSpeedLimit,
} from './clients-limits.js';
import {canonicalMac} from './clients-mac.js';

/**
 * Parsers for the reads behind a client's settings, and the state they make.
 *
 * `show sc interface` also holds RADIUS secrets and `show sc mws wlan` the Wi-Fi passwords, so the parsers copy out
 * only the fields they need and their errors never quote a reply.
 */

/**
 * The replies, in this order, then the client list reply (the access fields of the client: `show device-list` is
 * current, `show sc` can lag). The speed limit comes from the running configuration, the last core reply.
 */
export const SETTINGS_CORE_QUERIES: readonly RciQuery[] = [
  {path: 'show.sc.known.host'},
  {path: 'show.sc.ip.dhcp.host'},
  {path: 'show.interface'},
  {path: 'show.sc.ip.hotspot.host'},
  {path: 'show.sc.schedule'},
  {path: 'show.sc.ip.policy'},
  SPEED_LIMIT_QUERY,
];

export const SETTINGS_WIFI_QUERIES: readonly RciQuery[] = [
  {path: 'show.sc.mws.zone'},
  {path: 'show.sc.interface'},
  {path: 'show.identification'},
  {path: 'show.sc.mws.wlan'},
];

/** Native band indexes: "0" is 2.4 GHz, "1" is 5 GHz, "2" is 6 GHz. */
export const BAND_INDEX = {2.4: '0', 5: '1'} as const;

export class ClientSettingsParseError extends Error {
  constructor(message: string) {
    super(message);

    this.name = 'ClientSettingsParseError';
  }
}

export interface ClientZoneEntry {
  readonly mac: string;
  readonly cid: string;
}

export interface MacBandRestriction {
  readonly segment: string;
  readonly mac: string;
  readonly band: string;
}

/** What `settings()` reads on an MWS controller, whether or not the client is registered. */
export interface StoredWifi {
  /** The cids the client is pinned to, in the stored order; empty means every node. */
  readonly nodes: readonly string[];
  readonly availableNodes: readonly ClientWifiNode[];
  readonly bands: readonly {readonly segment: string; readonly choice: ClientBandChoice}[];
}

export interface SettingsState {
  readonly mac: string;
  readonly name: string | null;
  readonly fixedIp: string | null;
  readonly lanNetworks: readonly ClientLanNetwork[];
  readonly wifi: StoredWifi | null;
  /** The client's row in the client list; undefined when the list has none or could not be read. */
  readonly hostRow: HostAccessRow | undefined;
  /**
   * The client's row in `show sc ip hotspot host` (the write memory laid over it): `conform` and the saved access
   * come only from there. Null when that section was refused or unusable.
   */
  readonly saved: SavedHost | null;
  readonly access: ClientAccess | null;
  readonly storedSchedule: string | null;
  /** From the client list row (null when it does not report one). */
  readonly priority: number | null;
  /** From `show rc` (the client list row when that is refused); null when it is not in a form this host knows. */
  readonly speedLimit: ClientSpeedLimit | null;
  readonly schedules: readonly ClientSchedule[];
  readonly policyIds: readonly string[];
  readonly readAt: number;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function bandIndex(value: unknown): string | null {
  return typeof value === 'number' && Number.isInteger(value) ? String(value) : text(value);
}

/** The device turns a single object into a one-item list; it answers either way. */
function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

/** `show sc known host`: a map of name to `{mac}`. Null when the client is not registered. */
export function parseKnownHostName(raw: unknown, mac: string): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  if (!isRecord(raw)) {
    throw new ClientSettingsParseError('show.sc.known.host: expected an object of hosts');
  }

  for (const [name, entry] of Object.entries(raw)) {
    if (isRecord(entry) && canonicalMac(entry.mac) === mac) {
      return name;
    }
  }

  return null;
}

/** `show sc ip dhcp host`: the fixed address of the client, whichever way the device nests the rows. */
export function parseFixedIp(raw: unknown, mac: string): string | null {
  const hosts = isRecord(raw) ? raw.host : undefined;
  const hostRecord = isRecord(hosts) ? hosts : {};
  const entries: unknown[] = Array.isArray(raw)
    ? raw
    : Array.isArray(hosts)
    ? hosts
    : typeof hostRecord.mac === 'string'
    ? [hostRecord]
    : Object.values(hostRecord);
  const match = entries.find((entry) => isRecord(entry) && canonicalMac(entry.mac) === mac);
  const ip = isRecord(match) ? match.ip : undefined;

  return typeof ip === 'string' && ip.trim() !== '' ? ip : null;
}

/**
 * `show sc mws zone`: an array of `{mac, cid}`, or a single object. Null, `[]` and `{}` are "no entries". An entry
 * without a valid MAC and a cid throws: a half-read list would show "all nodes" for a pinned client, and a save would
 * then overwrite the pin.
 */
export function parseZoneEntries(raw: unknown): ClientZoneEntry[] {
  if (raw === null || raw === undefined || (isRecord(raw) && Object.keys(raw).length === 0)) {
    return [];
  }

  if (!Array.isArray(raw) && !isRecord(raw)) {
    throw new ClientSettingsParseError('show.sc.mws.zone: expected an array or an object');
  }

  return listOf(raw).map((entry, index) => {
    const mac = isRecord(entry) ? canonicalMac(entry.mac) : null;
    const cid = isRecord(entry) ? text(entry.cid) : null;

    if (mac === null || cid === null) {
      throw new ClientSettingsParseError(`show.sc.mws.zone: entry #${index} needs a MAC and a cid`);
    }

    return {mac, cid};
  });
}

export function zoneCidsForMac(entries: readonly ClientZoneEntry[], mac: string): string[] {
  return entries.filter((entry) => entry.mac === mac).map((entry) => entry.cid);
}

/**
 * `show sc interface`: every `mac.band` entry with the segment it belongs to. Nothing else of the reply is copied.
 * `mac.band` is an object or a list.
 */
export function parseMacBandRestrictions(raw: unknown): MacBandRestriction[] {
  if (raw === null || raw === undefined) {
    return [];
  }

  if (!isRecord(raw)) {
    throw new ClientSettingsParseError('show.sc.interface: expected an object of interfaces');
  }

  const restrictions: MacBandRestriction[] = [];

  for (const [segment, entry] of Object.entries(raw)) {
    const bands = isRecord(entry) && isRecord(entry.mac) ? entry.mac.band : undefined;

    if (bands === undefined || bands === null) {
      continue;
    }

    listOf(bands).forEach((item, index) => {
      const mac = isRecord(item) ? canonicalMac(item.mac) : null;
      const band = isRecord(item) ? bandIndex(item.band) : null;

      if (mac === null || band === null) {
        throw new ClientSettingsParseError(`show.sc.interface: mac.band entry #${index} needs a MAC and a band`);
      }

      restrictions.push({segment, mac, band});
    });
  }

  return restrictions;
}

/** What the client may use in `segment`. No entry means both bands; with several entries the last counts. */
export function bandChoiceOf(
  restrictions: readonly MacBandRestriction[],
  segment: string,
  mac: string,
): ClientBandChoice {
  const entry = restrictions.filter((item) => item.segment === segment && item.mac === mac).at(-1);

  if (entry === undefined) {
    return 'both';
  }

  if (entry.band === BAND_INDEX['2.4']) {
    return '2.4';
  }

  return entry.band === BAND_INDEX['5'] ? '5' : 'other';
}

/** `show identification`: the controller's cid and MAC. Null when the reply has no cid. */
export function parseIdentification(raw: unknown): {readonly cid: string; readonly mac: string | null} | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  if (!isRecord(raw)) {
    throw new ClientSettingsParseError('show.identification: expected an object');
  }

  const cid = text(raw.cid);

  return cid === null ? null : {cid, mac: canonicalMac(raw.mac)};
}

/**
 * `show sc mws wlan` (a map of network id to network): the segments that have a 2.4 GHz and a 5 GHz network, the
 * only ones where a band choice means something. Only `bind.interface` and `band` are read.
 */
export function parseDualBandSegments(raw: unknown): string[] {
  if (raw === null || raw === undefined) {
    return [];
  }

  if (!isRecord(raw)) {
    throw new ClientSettingsParseError('show.sc.mws.wlan: expected an object of networks');
  }

  const bandsOf = new Map<string, Set<string>>();

  Object.values(raw).forEach((network, index) => {
    if (!isRecord(network)) {
      throw new ClientSettingsParseError(`show.sc.mws.wlan: network #${index} is not an object`);
    }

    const segment = isRecord(network.bind) ? text(network.bind.interface) : null;

    if (segment === null || !Array.isArray(network.band)) {
      return;
    }

    const bands = bandsOf.get(segment) ?? new Set<string>();

    for (const band of network.band) {
      const value = bandIndex(isRecord(band) ? band.index ?? band.band : band);

      if (value !== null) {
        bands.add(value);
      }
    }

    bandsOf.set(segment, bands);
  });

  return [...bandsOf]
    .filter(([, bands]) => bands.has(BAND_INDEX['2.4']) && bands.has(BAND_INDEX['5']))
    .map(([segment]) => segment);
}

/**
 * `show interface`: the bridges with a valid IPv4 network. With the client's current address, only the network it is
 * in (all of them when it is in none).
 */
export function parseLanNetworks(raw: unknown, clientIp: string | null): ClientLanNetwork[] {
  if (!isRecord(raw) && !Array.isArray(raw)) {
    throw new ClientSettingsParseError('show.interface: expected an object of interfaces');
  }

  const entries = Array.isArray(raw)
    ? raw.map((entry): [string, unknown] => [isRecord(entry) ? text(entry.id) ?? '' : '', entry])
    : Object.entries(raw);
  const bridges = entries.flatMap(([key, entry]) => {
    if (!isRecord(entry) || entry.type !== 'Bridge' || typeof entry.address !== 'string') {
      return [];
    }

    const segment = text(entry.id) ?? key;
    const network = parseIpv4Network(entry.address, entry.mask);

    return segment === '' || network === null
      ? []
      : [{segment, network, address: entry.address, description: text(entry.description)?.trim() ?? null}];
  });
  const current = clientIp === null ? [] : bridges.filter(({network}) => isIpv4InNetwork(clientIp, network));

  return (current.length === 0 ? bridges : current).map(({network, ...bridge}) => ({
    ...bridge,
    network: ipv4NetworkLabel(network),
  }));
}

function hasError(reply: unknown): boolean {
  return isRecord(reply) ? RciResponseHelper.hasErrors(reply) : reply === undefined;
}

function parseWifi(
  mac: string,
  replies: readonly unknown[],
  memberNodes: readonly ClientWifiNode[],
): StoredWifi | null {
  const [zone, interfaces, identification, wlan] = replies;

  if ([zone, interfaces, identification, wlan].some(hasError)) {
    return null;
  }

  try {
    const controller = parseIdentification(identification);

    if (controller === null) {
      return null;
    }

    const restrictions = parseMacBandRestrictions(interfaces);
    const seen = new Set([controller.cid]);
    const availableNodes: ClientWifiNode[] = [{cid: controller.cid, mac: controller.mac}];

    for (const node of memberNodes) {
      if (!seen.has(node.cid)) {
        seen.add(node.cid);
        availableNodes.push(node);
      }
    }

    return {
      nodes: zoneCidsForMac(parseZoneEntries(zone), mac),
      availableNodes,
      bands: parseDualBandSegments(wlan).map((segment) => ({segment,
        choice: bandChoiceOf(restrictions, segment, mac)})
      ),
    };
  } catch (error) {
    if (error instanceof ClientSettingsParseError) {
      return null;
    }

    throw error;
  }
}

/**
 * The limit of a client in a `show rc ip traffic-shape` reply: no row is no limit, a row this host cannot read is
 * null. Undefined when the reply was refused (at any level of the path) or unusable, so the client list has to say.
 */
export function readSpeedLimit(reply: unknown, mac: string): ClientSpeedLimit | null | undefined {
  const rows = hasError(reply) ? null : parseShapeRows(reply);

  return rows === null ? undefined : limitOfShapeRows(rows, mac);
}

/**
 * The state behind `settings()` from the replies of `SETTINGS_CORE_QUERIES`, the client list reply, then (when read)
 * those of `SETTINGS_WIFI_QUERIES` and a fresh MWS member snapshot. A refused or unusable core reply rejects; a Wi-Fi
 * group that cannot be read is `null`; a schedule, policy or client list read that cannot be used leaves its part
 * empty, and a client list that does not show the client leaves its access unknown.
 */
export function parseSettingsState(
  mac: string,
  coreReplies: readonly unknown[],
  wifiReplies: readonly unknown[] | null,
  readAt: number,
  clientIp: string | null,
  memberNodes: readonly ClientWifiNode[] = [],
  hostListReply: unknown = undefined,
): SettingsState {
  const [known, dhcp, interfaces, hotspotHost, schedules, policies, shape] = coreReplies;

  if (coreReplies.length !== SETTINGS_CORE_QUERIES.length || [known, dhcp, interfaces].some(hasError)) {
    throw new ClientsReadError('UNAVAILABLE', 'The device did not provide the client settings.');
  }

  try {
    const hostRow = hasError(hostListReply) ? undefined : parseHostAccessRows(hostListReply).get(mac);
    const saved = savedHostOf(hotspotHost, mac);
    const name = parseKnownHostName(known, mac);
    const reading = readAccess(hostRow, saved, name !== null);
    const rcLimit = readSpeedLimit(shape, mac);

    return {
      mac,
      name,
      fixedIp: parseFixedIp(dhcp, mac),
      lanNetworks: parseLanNetworks(interfaces, clientIp),
      wifi: wifiReplies === null ? null : parseWifi(mac, wifiReplies, memberNodes),
      hostRow,
      saved,
      access: reading.access,
      storedSchedule: reading.storedSchedule,
      priority: hostRow?.priority ?? null,
      speedLimit: rcLimit === undefined ? hostRow?.speedLimit ?? null : rcLimit,
      schedules: withOwnSchedule(
        hasError(schedules) ? [] : parseSchedules(schedules),
        hostRow?.schedule ?? saved?.schedule,
      ),
      policyIds: withOwnPolicy(hasError(policies) ? [] : parsePolicyIds(policies), hostRow?.policy ?? saved?.policy),
      readAt,
    };
  } catch (error) {
    if (error instanceof ClientSettingsParseError || error instanceof AccessParseError) {
      throw new ClientsReadError('SHAPE', error.message, {cause: error});
    }

    throw error;
  }
}

/** A section the device refused or answered in an unusable form leaves the saved row unknown, not the read failed. */
function savedHostOf(reply: unknown, mac: string): SavedHost | null {
  if (hasError(reply)) {
    return null;
  }

  try {
    return parseSavedHost(reply, mac);
  } catch (error) {
    if (error instanceof AccessParseError) {
      return null;
    }

    throw error;
  }
}

/**
 * The client's own schedule or policy is added when `show sc` does not list it yet (it lags) or could not be read: the
 * client list is the newer source. Without it the choices would offer another schedule than the client has.
 */
function withOwnSchedule(known: readonly ClientSchedule[], own: string | null | undefined): ClientSchedule[] {
  return own === undefined || own === null || own === '' || known.some(({id}) => id === own)
    ? [...known]
    : [...known, {id: own, label: null}];
}

function withOwnPolicy(known: readonly string[], own: string | null | undefined): string[] {
  return own === undefined || own === null || own === '' || known.includes(own) ? [...known] : [...known, own];
}

/** The state with the saved row replaced, and the access read again with it. */
export function withSaved(state: SettingsState, saved: SavedHost | null): SettingsState {
  const reading = readAccess(state.hostRow, saved, state.name !== null);

  return {...state, saved, access: reading.access, storedSchedule: reading.storedSchedule};
}

/** The settings a caller sees: Wi-Fi limits are not offered for a client that is not registered. */
export function settingsOf(state: SettingsState): ClientSettings {
  return {
    mac: state.mac,
    name: state.name,
    fixedIp: state.fixedIp,
    lanNetworks: state.lanNetworks,
    wifi: state.name !== null && state.wifi !== null ? state.wifi : null,
    access: state.access,
    storedSchedule: state.storedSchedule,
    priority: state.priority,
    speedLimit: state.speedLimit,
    schedules: state.schedules,
    policyIds: state.policyIds,
    readAt: state.readAt,
  };
}

/**
 * A write clears the schedule of every choice but "as the segment", which leaves the stored one (the native dialog
 * sends it again as it is).
 */
function accessAfter(state: SettingsState, access: ClientAccess): SettingsState {
  const kept = state.access?.kind === 'schedule' ? state.access.id : state.storedSchedule;
  const conform = access.kind === 'conform';
  const saved: SavedHost = {
    conform,
    access: access.kind === 'deny' ? 'deny' : 'permit',
    policy: access.kind === 'policy' ? access.id : '',
    schedule: access.kind === 'schedule' ? access.id : conform ? kept ?? '' : '',
  };

  return {...state, saved, access, storedSchedule: conform ? kept : null};
}

/**
 * The nodes after the device accepted some of the zone commands of one change and refused the others: each accepted
 * add puts its cid among the entries, each accepted delete takes it out. No entry left means every node.
 */
export function stateAfterZoneCommands(
  state: SettingsState,
  commands: readonly {readonly cid: string; readonly remove: boolean}[],
): SettingsState {
  if (state.wifi === null) {
    return state;
  }

  const entries = new Map(state.wifi.nodes.map((cid) => [cid.toLowerCase(), cid]));

  for (const {cid, remove} of commands) {
    if (remove) {
      entries.delete(cid.toLowerCase());
    } else {
      entries.set(cid.toLowerCase(), cid);
    }
  }

  // The entries as they are: with an entry for every node, a delete that was refused must still be sent again.
  return {...state, wifi: {...state.wifi, nodes: [...entries.values()]}};
}

/**
 * A client without a name: the device drops its access, priority and speed limit, and keeps the fixed address. The
 * access reads as `settings()` reads it for such a client.
 */
function withoutName(state: SettingsState): SettingsState {
  const unnamed = withSaved({...state, name: null}, state.saved === null ? null : NO_SAVED_ROW);

  return {...unnamed, priority: DEFAULT_PRIORITY, speedLimit: {kind: 'none'}};
}

/** The first name makes the row the device creates by itself: the default policy, priority and no limit. */
function withFirstName(state: SettingsState, name: string): SettingsState {
  const named = accessAfter({...state, name}, {kind: 'permit'});

  return {...named, priority: DEFAULT_PRIORITY, speedLimit: {kind: 'none'}};
}

/** The state after the device accepted `changes`. Changes are valid; the caller drops the ones the device refused. */
export function stateAfter(state: SettingsState, changes: readonly ClientChange[]): SettingsState {
  let next = state;
  // The name is written first, whatever the order of the changes: the other parts are written for a named client.
  const ordered = [...changes.filter(({kind}) => kind === 'name'), ...changes.filter(({kind}) => kind !== 'name')];

  for (const change of ordered) {
    if (change.kind === 'name') {
      const name = change.name?.trim() ?? null;

      next = name === null ? withoutName(next) : next.name === null ? withFirstName(next, name) : {...next, name};
    } else if (change.kind === 'fixed-ip') {
      next = {...next, fixedIp: change.ip?.trim() ?? null};
    } else if (change.kind === 'access') {
      next = accessAfter(next, change.access);
    } else if (change.kind === 'priority') {
      next = {...next, priority: change.priority};
    } else if (change.kind === 'speed-limit') {
      next = {...next, speedLimit: resolveSpeedLimit(next.speedLimit, change.limit)};
    } else if (next.wifi !== null && change.kind === 'wifi-nodes') {
      const chosen = change.nodes === 'all' ? [] : change.nodes;
      const chosenLower = new Set(chosen.map((cid) => cid.toLowerCase()));
      const everyNode = next.wifi.availableNodes.every((node) => chosenLower.has(node.cid.toLowerCase()));

      next = {...next, wifi: {...next.wifi, nodes: everyNode ? [] : [...chosen]}};
    } else if (next.wifi !== null && change.kind === 'wifi-band') {
      const bands = next.wifi.bands.map((entry) =>
        entry.segment === change.segment ? {...entry, choice: change.band} : entry
      );

      next = {...next, wifi: {...next.wifi, bands}};
    }
  }

  return next;
}
