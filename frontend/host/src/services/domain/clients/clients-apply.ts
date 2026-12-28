import {type RciManager, type RciQuery, RciResponseHelper} from '@rci-tools/core';
import {
  type ClientAccess,
  ClientActionError,
  type ClientApplyResult,
  type ClientBandChoice,
  type ClientChange,
  type ClientIssue,
  type ClientSettings,
  type ClientSpeedLimit,
  type ClientUnconfirmed,
  type ClientWifiNode,
  ClientWriteError,
  ClientsReadError,
  type ClientsSnapshot,
} from '@mndw/sdk';
import {firstValueFrom} from 'rxjs';
import {SAVE_CONFIGURATION_QUERY} from '../../interfaces/interfaces-queries.js';
import {abortError, isRecord, withSignal} from '../policies/policies-utils.js';
import {buildHostAccessQuery} from '../hotspot-host-queries.js';
import {type HostAccessRow, type SavedHost, listShowsAccess, readAccess} from './clients-access.js';
import {ipv4Number, isIpv4UsableHost, parseIpv4NetworkLabel} from './clients-ipv4.js';
import {
  SPEED_LIMIT_QUERY,
  buildPriorityQueries,
  buildSpeedLimitQueries,
  readPriority,
  resolveSpeedLimit,
  sameSpeedLimit,
  speedLimitIssue,
} from './clients-limits.js';
import {canonicalMac} from './clients-mac.js';
import {
  BAND_INDEX,
  SETTINGS_CORE_QUERIES,
  SETTINGS_WIFI_QUERIES,
  type SettingsState,
  type StoredWifi,
  parseSettingsState,
  readSpeedLimit,
  settingsOf,
  stateAfter,
  stateAfterZoneCommands,
  withSaved,
} from './clients-settings.js';
import {ClientsWriteMemory} from './clients-write-memory.js';

const MAX_NAME_LENGTH = 64;
const CID_PATTERN = /^[0-9a-f-]{36}$/i;
const SEGMENT_PATTERN = /^[A-Za-z0-9_]{1,32}$/;
const KIND_ORDER: readonly ClientChange['kind'][] = [
  'wifi-band',
  'name',
  'fixed-ip',
  'access',
  'priority',
  'speed-limit',
  'wifi-nodes',
];
const noop = (): void => undefined;

/** The changes the device refuses for a MAC that is not a known host. */
const NEEDS_NAME: readonly ClientChange['kind'][] = ['wifi-nodes', 'wifi-band', 'access', 'priority', 'speed-limit'];

type WritableBand = 'both' | '2.4' | '5';

/** `known host`: a name registers the client, `null` forgets it. */
export function buildNameQueries(mac: string, name: string | null): RciQuery[] {
  const trimmed = name?.trim() ?? '';

  return [{path: 'known.host', data: trimmed === '' ? {mac, no: true} : {mac, name: trimmed}}];
}

/** `ip dhcp host`: an address fixes it, `null` releases it. */
export function buildFixedIpQueries(mac: string, ip: string | null): RciQuery[] {
  const trimmed = ip?.trim() ?? '';

  return [{path: 'ip.dhcp.host', data: trimmed === '' ? {mac, no: true} : {mac, ip: trimmed}}];
}

function assertCid(cid: string): void {
  if (typeof cid !== 'string' || !CID_PATTERN.test(cid)) {
    throw new Error('invalid cid');
  }
}

/**
 * The nodes a client may connect to, as a difference from what is stored.
 *
 * `storedCids` are the client's zone entries; none means every node. Choosing every node deletes all stored entries,
 * stale ones included. Otherwise each chosen cid that is not stored is added first, then each stored cid that is not
 * chosen is deleted, so the client never has an empty zone in between. One plain query per change gives each its own
 * result, and the device is never asked to delete an entry that is not there. An empty choice throws: the device has
 * no "no node" state, and with no entries it would mean "every node". A chosen cid that is not in `nodeCids` throws.
 */
export function buildZoneQueries(
  mac: string,
  storedCids: readonly string[],
  chosenCids: readonly string[],
  nodeCids: readonly string[],
): RciQuery[] {
  [...storedCids, ...chosenCids, ...nodeCids].forEach(assertCid);

  if (chosenCids.length === 0) {
    throw new Error('choose at least one node');
  }

  const lower = (cids: readonly string[]): Set<string> => new Set(cids.map((cid) => cid.toLowerCase()));
  const nodes = lower(nodeCids);
  const chosen = lower(chosenCids);
  const stored = lower(storedCids);

  if (![...chosen].every((cid) => nodes.has(cid))) {
    throw new Error('unknown node');
  }

  const zone = (cid: string, extra: Record<string, unknown>): RciQuery => ({path: 'mws.zone',
    data: {cid, mac, ...extra}});
  const unique = (
    cids: readonly string[],
  ): string[] => [...new Map(cids.map((cid) => [cid.toLowerCase(), cid])).values()];
  const everyNode = [...nodes].every((cid) => chosen.has(cid));
  const deletes = unique(storedCids)
    .filter((cid) => everyNode || !chosen.has(cid.toLowerCase()))
    .map((cid) => zone(cid, {no: true}));
  const adds = everyNode
    ? []
    : unique(chosenCids).filter((cid) => !stored.has(cid.toLowerCase()))
      .map((cid) => zone(cid, {}));

  return [...adds, ...deletes];
}

/**
 * The band a client may use in one segment (native `makeMacBandChangingQuery`): `2.4` and `5` pin it, `both` removes
 * the entry. Going from one band to the other is one set, which replaces the entry. A client pinned to a band this
 * API cannot write (`previous` is `other`, 6 GHz) throws: a write would silently replace the pin.
 */
export function buildBandQueries(
  mac: string,
  segment: string,
  previous: ClientBandChoice,
  next: WritableBand,
): RciQuery[] {
  if (!SEGMENT_PATTERN.test(segment)) {
    throw new Error('invalid segment');
  }

  if (previous === 'other') {
    throw new Error('band cannot be changed');
  }

  if (previous === next) {
    return [];
  }

  const band = next === 'both' ? {mac, no: true} : {mac, band: BAND_INDEX[next]};

  return [{path: 'interface', data: {name: segment, mac: {band}}}];
}

function isWritableBand(value: unknown): value is WritableBand {
  return value === 'both' || value === '2.4' || value === '5';
}

function isRegisteredAfter(changes: readonly ClientChange[], settings: ClientSettings): boolean {
  const last = [...changes].reverse().find((change) => change.kind === 'name');

  return last === undefined ? settings.name !== null : last.name !== null;
}

type Found = Pick<ClientIssue, 'code' | 'networks' | 'part'> | null;

function nameIssue(name: unknown): Found {
  if (name === null) {
    return null;
  }

  if (typeof name !== 'string') {
    return {code: 'UNKNOWN_CHANGE'};
  }

  const length = name.trim().length;

  return length === 0 || length > MAX_NAME_LENGTH ? {code: 'NAME_INVALID'} : null;
}

function ipIssue(value: unknown, settings: ClientSettings): Found {
  if (value === null) {
    return null;
  }

  if (typeof value !== 'string') {
    return {code: 'UNKNOWN_CHANGE'};
  }

  const ip = value.trim();

  if (ipv4Number(ip) === null) {
    return {code: 'IP_INVALID'};
  }

  const fits = settings.lanNetworks.some(({network, address}) => {
    const parsed = parseIpv4NetworkLabel(network);

    return parsed !== null && isIpv4UsableHost(ip, parsed, address);
  });

  return fits ? null : {code: 'IP_OUTSIDE_SEGMENTS', networks: settings.lanNetworks.map(({network}) => network)};
}

function nodesIssue(nodes: unknown, wifi: StoredWifi | null): Found {
  if (nodes === 'all') {
    return null;
  }

  if (!Array.isArray(nodes)) {
    return {code: 'UNKNOWN_CHANGE'};
  }

  if (nodes.length === 0) {
    return {code: 'NO_NODES'};
  }

  const known = new Set(wifi?.availableNodes.map((node) => node.cid.toLowerCase()));
  const allKnown = nodes.every((cid) => typeof cid === 'string' && known.has(cid.toLowerCase()));

  return wifi === null || allKnown ? null : {code: 'UNKNOWN_NODE'};
}

function bandIssue(segment: unknown, band: unknown, wifi: StoredWifi | null): Found {
  if (!isWritableBand(band) || typeof segment !== 'string') {
    return {code: 'UNKNOWN_CHANGE'};
  }

  if (wifi === null) {
    return null;
  }

  const current = wifi.bands.find((entry) => entry.segment === segment);

  if (current === undefined) {
    return {code: 'UNKNOWN_SEGMENT'};
  }

  return current.choice === 'other' ? {code: 'BAND_LOCKED'} : null;
}

function accessIssue(access: unknown, settings: ClientSettings): Found {
  if (!isRecord(access)) {
    return {code: 'UNKNOWN_CHANGE'};
  }

  if (access.kind === 'permit' || access.kind === 'deny' || access.kind === 'conform') {
    return null;
  }

  if ((access.kind !== 'policy' && access.kind !== 'schedule') || typeof access.id !== 'string') {
    return {code: 'UNKNOWN_CHANGE'};
  }

  if (access.kind === 'policy') {
    return settings.policyIds.includes(access.id) ? null : {code: 'UNKNOWN_POLICY'};
  }

  return settings.schedules.some(({id}) => id === access.id) ? null : {code: 'UNKNOWN_SCHEDULE'};
}

function priorityIssue(priority: unknown): Found {
  if (typeof priority !== 'number') {
    return {code: 'UNKNOWN_CHANGE'};
  }

  return readPriority(priority) === null ? {code: 'PRIORITY_INVALID'} : null;
}

function issueOf(change: ClientChange, settings: ClientSettings, wifi: StoredWifi | null): Found {
  switch (change.kind) {
    case 'name':
      return nameIssue(change.name);
    case 'fixed-ip':
      return ipIssue(change.ip, settings);
    case 'wifi-nodes':
      return nodesIssue(change.nodes, wifi);
    case 'wifi-band':
      return bandIssue(change.segment, change.band, wifi);
    case 'access':
      return accessIssue(change.access, settings);
    case 'priority':
      return priorityIssue(change.priority);
    case 'speed-limit':
      return speedLimitIssue(change.limit, settings.speedLimit, settings.schedules);
    default:
      return {code: 'UNKNOWN_CHANGE'};
  }
}

/**
 * The rule issues that make `apply()` reject with `INVALID`. `wifi` is what the Wi-Fi checks use: `settings.wifi`,
 * or, in `apply()`, the Wi-Fi data read for a client that a `name` change in the same apply registers.
 */
export function validateClientChanges(
  changes: readonly ClientChange[],
  settings: ClientSettings,
  wifi: StoredWifi | null = settings.wifi,
): readonly ClientIssue[] {
  const registered = isRegisteredAfter(changes, settings);
  const issues: ClientIssue[] = [];

  changes.forEach((change, index) => {
    const needsName = NEEDS_NAME.includes(change.kind);
    const found = needsName && !registered ? {code: 'NOT_REGISTERED' as const} : issueOf(change, settings, wifi);

    if (found !== null) {
      issues.push({change: index, ...found});
    }
  });

  return issues;
}

function errorMessage(reply: unknown): string | null {
  if (!isRecord(reply)) {
    return null;
  }

  const errors = Object.values(RciResponseHelper.getErrors(reply));

  return errors.length === 0 ? null : errors[0]?.message.trim() || 'The device refused this change.';
}

interface IndexedQuery {
  readonly query: RciQuery;
  readonly change: number;
}

export interface ClientsApplyDeps {
  readonly rci: Pick<RciManager, 'queue' | 'execute'>;
  readonly now: () => number;
  /** Whether Wi-Fi settings exist, or null until the MWS service checks support. */
  readonly wifiSupport: () => boolean | null;
  /** Fresh MWS member nodes, null when the device has no Wi-Fi limits. */
  readonly readWifiNodes: (session: AbortSignal, signal?: AbortSignal) => Promise<readonly ClientWifiNode[] | null>;
  /** The client's current IPv4 address from the last client list, null when unknown. */
  readonly clientIp: (mac: string) => string | null;
  /** A client list read that starts after every write already sent. */
  readonly refreshClients: (session: AbortSignal) => Promise<ClientsSnapshot>;
  /** The query that reads the client list: `show device-list`, or `show ip hotspot` on firmware without it. */
  readonly hostListQuery: () => Promise<RciQuery>;
  /** What the list read behind `snapshot` said about a client's access; undefined when it had no row for it. */
  readonly hostAccessRow: (snapshot: ClientsSnapshot, mac: string) => HostAccessRow | undefined;
}

/**
 * The changes to write. The device keeps the fixed address when a name is removed, so the removal of a name that the
 * client has also releases its address (nothing is written when it has none). A `fixed-ip` change in the same apply
 * decides on its own: what the caller names about the address is not overruled. The release is a change after the
 * caller's ones.
 */
function withReleasedAddress(changes: readonly ClientChange[], state: SettingsState): readonly ClientChange[] {
  const names = changes.filter((change) => change.kind === 'name');
  const last = names[names.length - 1];
  const removes = last?.kind === 'name' && (last.name?.trim() ?? null) === null && state.name !== null;

  return removes && !changes.some((change) => change.kind === 'fixed-ip')
    ? [...changes, {kind: 'fixed-ip', ip: null}]
    : changes;
}

/** The refusals as the caller sees them: the release the service added is the refusal of the name removal. */
function failuresOfCaller(
  failures: ReadonlyMap<number, string>,
  changes: readonly ClientChange[],
  count: number,
): Map<number, string> {
  const nameIndex = changes.slice(0, count).map((change) => change.kind).lastIndexOf('name');
  const reported = new Map<number, string>();

  for (const [index, message] of failures) {
    const at = index < count ? index : nameIndex;

    if (!reported.has(at)) {
      reported.set(at, message);
    }
  }

  return reported;
}

/**
 * What the client list shows of a write: the registered name, and the access (allowed or denied, policy, schedule).
 * Those are the fields both the write and the list carry; the rest is confirmed by the replies of the write.
 */
function unconfirmedFields(
  changes: readonly ClientChange[],
  written: ReadonlySet<number>,
  failures: ReadonlyMap<number, string>,
  after: SettingsState,
  snapshot: ClientsSnapshot,
  row: HostAccessRow | undefined,
  mac: string,
): ClientUnconfirmed[] {
  const sent = (index: number): boolean => written.has(index) && !failures.has(index);
  const unconfirmed: ClientUnconfirmed[] = [];
  const nameIndex = changes.map((change) => change.kind).lastIndexOf('name');
  const lastSent = (kind: ClientChange['kind']): number =>
    changes.map((change, index) => change.kind === kind && sent(index) ? index : -1)
      .reduce((last, index) => Math.max(last, index), -1);
  const accessIndex = lastSent('access');
  const priorityIndex = lastSent('priority');
  const shown = [...snapshot.clients, ...snapshot.extenders].find((client) => client.mac === mac)?.name ?? null;

  if (nameIndex !== -1 && sent(nameIndex) && shown !== after.name) {
    unconfirmed.push({change: nameIndex, fields: ['name']});
  }

  if (accessIndex !== -1 && after.access !== null && !listShowsAccess(after.access, row)) {
    unconfirmed.push({change: accessIndex, fields: ['access']});
  }

  // The rate is not compared: the list can still show the old one, and its reply confirms it.
  if (priorityIndex !== -1 && row?.priority !== after.priority) {
    unconfirmed.push({change: priorityIndex, fields: ['priority']});
  }

  return unconfirmed;
}

/**
 * Whether the client list already shows an access that a write could not change: no internet, or the same user
 * policy, with no schedule or policy left in the row. The other choices are written every time: the list cannot tell
 * "as the segment" from "by schedule", and a stale `conform` can hide the difference.
 */
function accessShownCertainly(state: SettingsState, access: ClientAccess): boolean {
  const own = state.access;
  const row = state.hostRow;

  if (own === null || row?.schedule !== '') {
    return false;
  }

  return access.kind === 'deny'
    ? own.kind === 'deny' && row.policy === ''
    : access.kind === 'policy' && own.kind === 'policy' && own.id === access.id;
}

/** Reads and writes client settings; one write at a time for every plugin. */
export class ClientsApply {
  private readonly memory: ClientsWriteMemory;
  private tail: Promise<void> = Promise.resolve();
  /** Counts the starts and ends of writes, so a read that overlapped one can tell. */
  private writes = 0;

  constructor(private readonly deps: ClientsApplyDeps, memory?: ClientsWriteMemory) {
    this.memory = memory ?? new ClientsWriteMemory(deps.now);
  }

  /** A new session knows nothing of what the last one wrote. */
  public reset(): void {
    this.memory.clear();
  }

  public async settings(mac: string, session: AbortSignal, signal?: AbortSignal): Promise<ClientSettings> {
    const normalized = canonicalMac(mac);

    if (normalized === null) {
      throw new ClientActionError('INVALID_MAC', 'The MAC address is invalid.');
    }

    const writes = this.writes;
    const state = await this.readState(normalized, true, session, signal);

    // A read that began before a write and ended after it can hold the list of one side and the saved row of the
    // other; read once more, after the write.
    return settingsOf(this.writes === writes ? state : await this.readState(normalized, true, session, signal));
  }

  /**
   * Another writer of the `ip hotspot host` row (`domain.policies`) set a client's access: the saved row shows it only
   * after a while, so remember it as for this service's own write. `null`: the write got no answer, nothing is known.
   */
  public accessWrittenElsewhere(rawMac: string, choice: {readonly kind: ClientAccess['kind']} | null): void {
    const mac = canonicalMac(rawMac);

    if (mac === null) {
      return;
    }

    this.writes += 1;

    if (choice === null) {
      this.forgetAccess(mac);
    } else {
      this.rememberAccess(mac, choice.kind === 'conform', choice.kind === 'deny' ? 'deny' : 'permit');
    }
  }

  public apply(
    mac: string,
    changes: readonly ClientChange[],
    session: AbortSignal,
    signal?: AbortSignal,
  ): Promise<ClientApplyResult> {
    if (signal?.aborted === true || session.aborted) {
      return Promise.reject(abortError());
    }

    if (changes.length === 0) {
      return Promise.resolve({kind: 'unchanged'});
    }

    return this.enqueue(() => this.applyAtTurn(mac, changes, session, signal), signal);
  }

  public save(session: AbortSignal, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true || session.aborted) {
      return Promise.reject(abortError());
    }

    return this.enqueue(() => this.saveAtTurn(session, signal), signal);
  }

  private enqueue<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    const result = this.tail.then(() => {
      if (signal?.aborted === true) {
        throw abortError();
      }

      return work();
    });

    this.tail = result.then(noop, noop);

    result.catch(noop);

    return withSignal(result, signal);
  }

  private async readState(
    mac: string,
    withWifi: boolean,
    session: AbortSignal,
    signal: AbortSignal | undefined,
  ): Promise<SettingsState> {
    const support = withWifi ? this.deps.wifiSupport() : false;
    const coreCount = SETTINGS_CORE_QUERIES.length + 1;
    const coreRead = (extra: readonly RciQuery[]): Promise<readonly unknown[]> =>
      withSignal(this.deps.hostListQuery(), signal ?? session).then((listQuery) =>
        this.requestSettings([...SETTINGS_CORE_QUERIES, listQuery, ...extra], session, signal)
      );
    let memberNodes: readonly ClientWifiNode[] | null = null;
    let coreReplies: readonly unknown[];
    let wifiReplies: readonly unknown[] | null = null;

    if (support === true) {
      const memberNodesRead = withSignal(this.deps.readWifiNodes(session, signal), signal ?? session);
      const [nodes, replies] = await Promise.all([memberNodesRead, coreRead(SETTINGS_WIFI_QUERIES)]);

      memberNodes = nodes;
      coreReplies = replies.slice(0, coreCount);
      wifiReplies = replies.slice(coreCount);
    } else if (support === false) {
      coreReplies = await coreRead([]);
    } else {
      const memberNodesRead = withSignal(this.deps.readWifiNodes(session, signal), signal ?? session);
      const [nodes, replies] = await Promise.all([memberNodesRead, coreRead([])]);

      memberNodes = nodes;
      coreReplies = replies;

      if (memberNodes !== null) {
        wifiReplies = await this.requestSettings(SETTINGS_WIFI_QUERIES, session, signal);
      }
    }

    const state = parseSettingsState(
      mac,
      coreReplies.slice(0, SETTINGS_CORE_QUERIES.length),
      wifiReplies,
      this.deps.now(),
      this.deps.clientIp(mac),
      memberNodes ?? [],
      coreReplies[SETTINGS_CORE_QUERIES.length],
    );

    return this.overlay(state);
  }

  private async requestSettings(
    queries: readonly RciQuery[],
    session: AbortSignal,
    signal: AbortSignal | undefined,
  ): Promise<readonly unknown[]> {
    let replies: unknown;

    try {
      replies = await withSignal(
        firstValueFrom(this.deps.rci.queue<Record<string, unknown>, readonly RciQuery[]>(queries)),
        signal ?? session,
      );
    } catch (error) {
      if (session.aborted || signal?.aborted === true) {
        throw abortError();
      }

      throw error instanceof ClientsReadError
        ? error
        : new ClientsReadError('NO_ANSWER', 'The client settings could not be read.', {cause: error});
    }

    if (session.aborted || signal?.aborted === true) {
      throw abortError();
    }

    if (!Array.isArray(replies) || replies.length !== queries.length) {
      throw new ClientsReadError('NO_ANSWER', 'The device did not answer the client settings read.');
    }

    return replies as readonly unknown[];
  }

  /**
   * Lays what this page wrote over fields a stale read may still show with the old value (the priority, the speed limit
   * and the rest of the access are current). Of the access only
   * `conform` and the saved permit or deny (which tells a scheduled client outside its hours) come from `show sc`;
   * the rest of it is read from the current client list and is never covered.
   */
  private overlay(state: SettingsState): SettingsState {
    const {mac} = state;
    const sameSet = (left: readonly string[], right: readonly string[]): boolean => {
      const lower = new Set(right.map((cid) => cid.toLowerCase()));

      return left.length === right.length && left.every((cid) => lower.has(cid.toLowerCase()));
    };

    const named = {...state, name: this.memory.resolve(mac, 'name', state.name)};

    return {
      ...withSaved(
        named,
        state.saved === null ? null : {
          ...state.saved,
          conform: this.memory.resolve(mac, 'conform', state.saved.conform),
          access: this.memory.resolve(mac, 'saved-access', state.saved.access),
        },
      ),
      fixedIp: this.memory.resolve(mac, 'fixed-ip', state.fixedIp),
      wifi: state.wifi === null
        ? null
        : {
          ...state.wifi,
          nodes: this.memory.resolve(mac, 'wifi-nodes', state.wifi.nodes, sameSet),
          bands: state.wifi.bands.map((entry) => ({
            ...entry,
            choice: this.memory.resolve(mac, `wifi-band:${entry.segment}`, entry.choice),
          })),
        },
    };
  }

  private remember(mac: string, changes: readonly ClientChange[], after: SettingsState): void {
    for (const change of changes) {
      if (change.kind === 'name') {
        this.memory.remember(mac, 'name', after.name);
      } else if (change.kind === 'fixed-ip') {
        this.memory.remember(mac, 'fixed-ip', after.fixedIp);
      } else if (change.kind === 'access') {
        this.rememberAccess(mac, after.saved?.conform ?? false, after.saved?.access ?? null);
      } else if (change.kind === 'wifi-nodes' && after.wifi !== null) {
        this.memory.remember(mac, 'wifi-nodes', after.wifi.nodes);
      } else if (change.kind === 'wifi-band') {
        const entry = after.wifi?.bands.find((band) => band.segment === change.segment);

        if (entry !== undefined) {
          this.memory.remember(mac, `wifi-band:${change.segment}`, entry.choice);
        }
      }
    }
  }

  private rememberAccess(mac: string, conform: boolean, saved: SavedHost['access']): void {
    this.memory.remember(mac, 'conform', conform);
    this.memory.remember(mac, 'saved-access', saved);
  }

  private forgetAccess(mac: string): void {
    this.memory.forget(mac, 'conform');
    this.memory.forget(mac, 'saved-access');
  }

  private async applyAtTurn(
    rawMac: string,
    changes: readonly ClientChange[],
    session: AbortSignal,
    signal: AbortSignal | undefined,
  ): Promise<ClientApplyResult> {
    this.assertAlive(session, signal);

    const mac = canonicalMac(rawMac);

    if (mac === null) {
      throw new ClientWriteError('INVALID', 'The MAC address is invalid.');
    }

    const unknown = changes.flatMap((change, index): ClientIssue[] => {
      return KIND_ORDER.includes(change?.kind) ? [] : [{change: index, code: 'UNKNOWN_CHANGE'}];
    });

    if (unknown.length > 0) {
      throw new ClientWriteError('INVALID', 'The client changes contain unsupported input.', {issues: unknown});
    }

    const needsWifi = changes.some((change) => change.kind === 'wifi-nodes' || change.kind === 'wifi-band');
    const state = await this.readForWrite(mac, true, session, signal);

    this.assertAlive(session, signal);

    const before = settingsOf(state);
    const issues = validateClientChanges(changes, before, state.wifi);

    if (issues.length > 0) {
      throw new ClientWriteError('INVALID', 'The client changes are invalid.', {issues, settings: before});
    }

    if (needsWifi && state.wifi === null) {
      throw new ClientWriteError('UNSUPPORTED', 'Wi-Fi limits cannot be written to this device.', {settings: before});
    }

    const written = withReleasedAddress(changes, state);
    let queries: IndexedQuery[];

    try {
      queries = this.buildQueries(mac, written, state);
    } catch (error) {
      throw new ClientWriteError(
        'UNSUPPORTED',
        'The client changes cannot be written from this device reply.',
        {
          settings: before,
        },
        {cause: error},
      );
    }

    if (queries.length === 0) {
      return {kind: 'unchanged'};
    }

    return this.write(mac, written, changes.length, state, queries, session, signal);
  }

  /** The settings read behind a write; a read the device answered badly is not a write the device can take. */
  private async readForWrite(
    mac: string,
    withWifi: boolean,
    session: AbortSignal,
    signal: AbortSignal | undefined,
  ): Promise<SettingsState> {
    try {
      return await this.readState(mac, withWifi, session, signal);
    } catch (error) {
      if (!(error instanceof ClientsReadError)) {
        throw error;
      }

      throw error.code === 'NO_ANSWER'
        ? new ClientWriteError('NO_ANSWER', 'The device did not answer the client settings read.', {}, {cause: error})
        : new ClientWriteError(
          'UNSUPPORTED',
          'The client settings cannot be written from this device reply.',
          {},
          {cause: error},
        );
    }
  }

  private buildQueries(mac: string, changes: readonly ClientChange[], state: SettingsState): IndexedQuery[] {
    const indexed = changes.map((change, index) => ({change, index}));
    const ordered = KIND_ORDER.flatMap((kind) => indexed.filter(({change}) => change.kind === kind));
    const queries: IndexedQuery[] = [];
    let working = state;

    for (const {change, index} of ordered) {
      const wifi = working.wifi;
      let built: RciQuery[] = [];

      if (change.kind === 'name') {
        built = (change.name?.trim() ?? null) === working.name ? [] : buildNameQueries(mac, change.name);
      } else if (change.kind === 'fixed-ip') {
        built = (change.ip?.trim() ?? null) === working.fixedIp ? [] : buildFixedIpQueries(mac, change.ip);
      } else if (change.kind === 'access') {
        built = accessShownCertainly(working, change.access) ? [] : [buildHostAccessQuery(mac, change.access)];
      } else if (change.kind === 'priority') {
        built = change.priority === working.priority ? [] : buildPriorityQueries(mac, change.priority);
      } else if (change.kind === 'speed-limit') {
        const limit = resolveSpeedLimit(working.speedLimit, change.limit);

        if (limit === null) {
          throw new Error('no download rate to write');
        }

        built = working.speedLimit !== null && sameSpeedLimit(working.speedLimit, limit)
          ? []
          : buildSpeedLimitQueries(mac, limit);
      } else if (change.kind === 'wifi-nodes' && wifi !== null) {
        const nodeCids = wifi.availableNodes.map((node) => node.cid);

        built = buildZoneQueries(mac, wifi.nodes, change.nodes === 'all' ? nodeCids : change.nodes, nodeCids);
      } else if (change.kind === 'wifi-band' && wifi !== null) {
        const previous = wifi.bands.find((entry) => entry.segment === change.segment)?.choice ?? 'both';

        built = buildBandQueries(mac, change.segment, previous, change.band);
      }

      queries.push(...built.map((query) => ({query, change: index})));

      working = stateAfter(working, [change]);
    }

    return queries;
  }

  private async write(
    mac: string,
    changes: readonly ClientChange[],
    count: number,
    state: SettingsState,
    queries: readonly IndexedQuery[],
    session: AbortSignal,
    signal: AbortSignal | undefined,
  ): Promise<ClientApplyResult> {
    this.writes += 1;

    try {
      return await this.writeQueries(mac, changes, count, state, queries, session, signal);
    } finally {
      this.writes += 1;
    }
  }

  private async writeQueries(
    mac: string,
    changes: readonly ClientChange[],
    count: number,
    state: SettingsState,
    queries: readonly IndexedQuery[],
    session: AbortSignal,
    signal: AbortSignal | undefined,
  ): Promise<ClientApplyResult> {
    this.assertAlive(session, signal);

    const before = settingsOf(state);
    let replies: readonly unknown[];

    try {
      replies = await this.execute([...queries.map(({query}) => query), SAVE_CONFIGURATION_QUERY], session);
    } catch (error) {
      if (session.aborted) {
        throw abortError();
      }

      // The write may or may not have reached the device: what was remembered of the access is no longer known.
      if (changes.some((change) => change.kind === 'access')) {
        this.forgetAccess(mac);
      }

      throw new ClientWriteError(
        'NO_ANSWER',
        'The device did not answer the client write.',
        {settings: before},
        {
          cause: error,
        },
      );
    }

    const failures = new Map<number, string>();

    queries.forEach(({change}, position) => {
      const message = errorMessage(replies[position]);

      if (message !== null && !failures.has(change)) {
        failures.set(change, message);
      }
    });

    const saveFailed = errorMessage(replies[queries.length]) !== null;
    const after = this.afterWrite(mac, changes, state, queries, replies, failures);

    const reread = await this.rereadList(session);
    const row = reread.snapshot === null ? undefined : this.deps.hostAccessRow(reread.snapshot, mac);
    const unconfirmed = reread.snapshot === null ? [] : unconfirmedFields(
      changes,
      new Set(queries.map(({change}) => change)),
      failures,
      after,
      reread.snapshot,
      row,
      mac,
    );
    const limit = changes.some((change, index) => change.kind === 'speed-limit' && failures.has(index))
      ? await this.rereadLimit(mac, session, row)
      : null;
    const settings = settingsOf(this.shown(after, changes, failures, row, limit));

    this.throwRefusal(failuresOfCaller(failures, changes, count), saveFailed, settings, unconfirmed);

    return reread.snapshot === null
      ? {kind: 'written-not-reread', settings, error: reread.error}
      : {kind: 'written', settings, unconfirmed};
  }

  /** The state the device is in after the write, from what it answered; what this page wrote is remembered. */
  private afterWrite(
    mac: string,
    changes: readonly ClientChange[],
    state: SettingsState,
    queries: readonly IndexedQuery[],
    replies: readonly unknown[],
    failures: ReadonlyMap<number, string>,
  ): SettingsState {
    const accepted = changes.filter((_, index) => !failures.has(index));
    const partial = this.partialNodes(changes, queries, replies, failures);
    const after = partial.reduce(
      (next, commands) => stateAfterZoneCommands(next, commands.accepted),
      stateAfter(state, accepted),
    );
    const sent = new Set(queries.map(({change}) => change));

    // Only what was sent: a change skipped as equal must not renew a value this page never wrote.
    this.remember(
      mac,
      changes.filter((_, index) =>
        sent.has(index) && (!failures.has(index) || partial.some(({index: at}) => at === index))
      ),
      after,
    );

    return after;
  }

  /** The node changes of which the device took some zone commands and refused others, with the commands it took. */
  private partialNodes(
    changes: readonly ClientChange[],
    queries: readonly IndexedQuery[],
    replies: readonly unknown[],
    failures: ReadonlyMap<number, string>,
  ): {index: number; accepted: {cid: string; remove: boolean}[]}[] {
    return [...failures.keys()].flatMap((index) => {
      if (changes[index]?.kind !== 'wifi-nodes') {
        return [];
      }

      const accepted = queries.flatMap(({query, change}, position) => {
        const data = query.data as {cid: string; no?: boolean};

        return change === index && errorMessage(replies[position]) === null
          ? [{cid: data.cid, remove: data.no === true}]
          : [];
      });

      return accepted.length === 0 ? [] : [{index, accepted}];
    });
  }

  /**
   * The state to show after a write. When the device refused an access or a speed limit change, `after` still holds
   * what was there before the write; a refused change may have left the row half written (a limit with a schedule that
   * does not exist is refused, and kept), so each is read from what was read again after the write: the access from
   * the client list row, the limit from `limit` (the running configuration). Unknown when there is no such read.
   */
  private shown(
    after: SettingsState,
    changes: readonly ClientChange[],
    failures: ReadonlyMap<number, string>,
    row: HostAccessRow | undefined,
    limit: ClientSpeedLimit | null,
  ): SettingsState {
    const refused = (kind: ClientChange['kind']): boolean =>
      changes.some((change, index) => change.kind === kind && failures.has(index));
    const state = {...after, readAt: this.deps.now()};
    const reading = refused('access') ? readAccess(row, after.saved, after.name !== null) : null;
    const withAccess = reading === null
      ? state
      : {...state, access: reading.access, storedSchedule: reading.storedSchedule};

    return refused('speed-limit') ? {...withAccess, speedLimit: limit} : withAccess;
  }

  /**
   * The limit as the running configuration holds it now. When that read is refused, the row of the client list read
   * after the write says, as for every other read; null when neither can be read.
   */
  private async rereadLimit(
    mac: string,
    session: AbortSignal,
    row: HostAccessRow | undefined,
  ): Promise<ClientSpeedLimit | null> {
    try {
      const [reply] = await this.requestSettings([SPEED_LIMIT_QUERY], session, undefined);

      const read = readSpeedLimit(reply, mac);

      return read === undefined ? row?.speedLimit ?? null : read;
    } catch {
      if (session.aborted) {
        throw abortError();
      }

      return row?.speedLimit ?? null;
    }
  }

  private throwRefusal(
    failures: ReadonlyMap<number, string>,
    saveFailed: boolean,
    settings: ClientSettings,
    unconfirmed: readonly ClientUnconfirmed[],
  ): void {
    const saveFailure = {change: 'save' as const, message: 'The device refused the configuration save.'};

    if (failures.size > 0) {
      throw new ClientWriteError(
        'REFUSED',
        'The device refused one or more client changes.',
        {
          failures: [
            ...[...failures].map(([change, message]) => ({change, message})),
            ...(saveFailed ? [saveFailure] : []),
          ],
          settings,
          unconfirmed,
        },
      );
    }

    if (saveFailed) {
      throw new ClientWriteError(
        'NOT_SAVED',
        'The device did not save the client changes.',
        {
          failures: [saveFailure],
          settings,
          unconfirmed,
        },
      );
    }
  }

  private async rereadList(
    session: AbortSignal,
  ): Promise<{readonly snapshot: ClientsSnapshot | null; readonly error: unknown}> {
    try {
      return {snapshot: await this.deps.refreshClients(session), error: null};
    } catch (error) {
      if (session.aborted) {
        throw abortError();
      }

      return {snapshot: null, error};
    }
  }

  private async saveAtTurn(session: AbortSignal, signal: AbortSignal | undefined): Promise<void> {
    this.assertAlive(session, signal);

    let replies: readonly unknown[];

    try {
      replies = await this.execute([SAVE_CONFIGURATION_QUERY], session);
    } catch (error) {
      if (session.aborted) {
        throw abortError();
      }

      throw new ClientWriteError('NO_ANSWER', 'The device did not answer the configuration save.', {}, {cause: error});
    }

    if (errorMessage(replies[0]) !== null) {
      throw new ClientWriteError(
        'NOT_SAVED',
        'The device did not save the client changes.',
        {
          failures: [{change: 'save', message: 'The device refused the configuration save.'}],
        },
      );
    }
  }

  private async execute(queries: readonly RciQuery[], session: AbortSignal): Promise<readonly unknown[]> {
    const replies = await withSignal(
      firstValueFrom(this.deps.rci.execute<Record<string, unknown>, readonly RciQuery[]>(queries)),
      session,
    );

    if (!Array.isArray(replies) || replies.length < queries.length) {
      throw new Error('The write returned no result.');
    }

    return replies;
  }

  private assertAlive(session: AbortSignal, signal: AbortSignal | undefined): void {
    if (session.aborted || signal?.aborted === true) {
      throw abortError();
    }
  }
}
