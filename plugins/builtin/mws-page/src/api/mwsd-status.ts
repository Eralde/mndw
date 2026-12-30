import {type NumericRrdTick, sortRrdTicks} from '@mndw/sdk/rrd';
import {normalizeMac} from './normalize';
import {type ConnectionStateInput, deriveConnectionState} from '../domain/mws/connection-state';
import type {AirtimeLoadHistory, BandLoadHistory, LoadPoint} from '../domain/mws/airtime-load';
import type {MwsLiveTelemetry, MwsNode, MwsRadioPower, MwsUtilSeries} from '../domain/mws/mws.types';

export const MWSD_STATUS_STALE_AFTER_MS = 90_000;

export type MwsdNodeState = 'starting' | 'live' | 'stale' | 'offline' | 'unavailable';

export interface MwsdNodeStatus {
  readonly state: MwsdNodeState;
  readonly lastTelemetryAt: number | null;
}

export type PersistentRadioPower = MwsRadioPower;

export interface PersistentSessionState {
  readonly live: boolean;
  readonly lastTelemetryAt: number | null;
  readonly power2g: PersistentRadioPower;
  readonly power5g: PersistentRadioPower;
  readonly telemetry: MwsLiveTelemetry | null;
}

export interface PersistentSessionSnapshot {
  readonly available: boolean;
  readonly targetCount: number;
  readonly sessionCount: number;
  readonly countsKnown: boolean;
  readonly sessions: ReadonlyMap<string, PersistentSessionState>;
  /** MAC to the time `mwsd` accepted the node's last reboot. It lists a reboot for the reboot window only. */
  readonly reboots: ReadonlyMap<string, number>;
}

export function newPersistentSessionSnapshot(
  available: boolean,
  sessions: ReadonlyMap<string, PersistentSessionState>,
  targetCount = 0,
  sessionCount = 0,
  countsKnown = true,
  reboots: ReadonlyMap<string, number> = new Map(),
): PersistentSessionSnapshot {
  return {available, targetCount, sessionCount, countsKnown, sessions, reboots};
}

export function parsePersistentSessionsResponse(
  value: unknown,
  previous: PersistentSessionSnapshot,
  now = Date.now(),
): PersistentSessionSnapshot | null {
  const envelope = asRecord(value);
  const response = asRecord(envelope?.data) ?? envelope;

  if (typeof response?.persistentAvailable !== 'boolean' || !Array.isArray(response.persistentSessions)) {
    return null;
  }

  const targetCount = parseNonNegativeCount(response.persistentTargetCount);
  const sessionCount = parseNonNegativeCount(response.persistentSessionCount);
  const countsKnown = targetCount !== null && sessionCount !== null;

  if (response.lastRefreshAt === null) {
    return response.persistentAvailable ? previous : newPersistentSessionSnapshot(false, previous.sessions);
  }

  if (parseTimestamp(response.lastRefreshAt) === null) {
    return null;
  }

  // Defensive-only: current backend emits unavailable together with null lastRefreshAt.
  if (!response.persistentAvailable) {
    return newPersistentSessionSnapshot(false, previous.sessions);
  }

  const sessions = new Map<string, PersistentSessionState>(
    [...previous.sessions].map(([mac, session]): [string, PersistentSessionState] => [
      mac,
      {...session, live: false},
    ]),
  );

  for (const rawSession of response.persistentSessions) {
    const entry = asRecord(rawSession);

    if (typeof entry?.mac !== 'string' || typeof entry.live !== 'boolean') {
      continue;
    }

    try {
      const mac = normalizeMac(entry.mac);
      const telemetryRecord = asRecord(entry.telemetry);
      const sampledAt = parseTimestamp(telemetryRecord?.sampledAt);

      sessions.set(
        mac,
        {
          live: entry.live,
          lastTelemetryAt: sampledAt ?? previous.sessions.get(mac)?.lastTelemetryAt ?? null,
          power2g: parsePersistentRadioPower(entry.power2g),
          power5g: parsePersistentRadioPower(entry.power5g),
          telemetry: parseLiveTelemetry(telemetryRecord, sampledAt) ?? previous.sessions.get(mac)?.telemetry ?? null,
        },
      );
    } catch {
      continue;
    }
  }

  return newPersistentSessionSnapshot(
    true,
    sessions,
    targetCount ?? 0,
    sessionCount ?? 0,
    countsKnown,
    parseReboots(response.reboots, now),
  );
}

export function retainPersistentSessionsForNodes(
  roots: MwsNode[],
  snapshot: PersistentSessionSnapshot,
): PersistentSessionSnapshot {
  const macs = new Set<string>();
  const visit = (node: MwsNode): void => {
    if (!node.isController) {
      macs.add(node.mac);
    }

    node.children.forEach((link) => visit(link.node));
  };

  roots.forEach(visit);

  return newPersistentSessionSnapshot(
    snapshot.available,
    new Map([...snapshot.sessions].filter(([mac]) => macs.has(mac))),
    snapshot.targetCount,
    snapshot.sessionCount,
    snapshot.countsKnown,
    snapshot.reboots,
  );
}

/**
 * What the page remembers about one reboot `mwsd` reports: the node's uptime when the page first saw the reboot, and
 * whether the uptime has fallen below it since. A rebooting node's uptime stands still, then restarts from a small
 * number, so a smaller value proves the restart. A node whose power was pulled keeps its last uptime and proves nothing.
 */
export interface RebootWatch {
  /** When `mwsd` accepted the reboot this watch is about (epoch ms, from the page's clock). */
  acceptedAt: number;
  baselineUptime: number | null;
  over: boolean;
}

/**
 * The accept time is worked out from `ageMs` at each poll, so it moves by the latency of a poll. `mwsd` accepts two
 * reboots of one node at least a minute apart, so a shift this large is a new reboot.
 */
const NEW_REBOOT_SHIFT_MS = 30_000;

/**
 * `sessionlessSince` is the page's memory of when it first saw each node online without a session (MAC to epoch ms),
 * and `rebootWatch` of each reboot `mwsd` reports (MAC to its watch). This call updates them, so pass the same maps on
 * every call.
 */
export function mergePersistentSessions(
  roots: MwsNode[],
  snapshot: PersistentSessionSnapshot,
  now: number,
  sessionlessSince = new Map<string, number>(),
  rebootWatch = new Map<string, RebootWatch>(),
): MwsNode[] {
  trackSessionlessNodes(roots, snapshot, now, sessionlessSince);
  trackReboots(roots, snapshot, rebootWatch);

  return roots.map((root) => mergePersistentNode(root, snapshot, now, sessionlessSince, rebootWatch).node);
}

function trackReboots(
  roots: MwsNode[],
  snapshot: PersistentSessionSnapshot,
  rebootWatch: Map<string, RebootWatch>,
): void {
  // A failed poll reports no reboots; that is no news, so the watches wait for the next answer.
  if (!snapshot.available) {
    return;
  }

  const current = new Set<string>();
  const visit = (node: MwsNode): void => {
    const acceptedAt = snapshot.reboots.get(node.mac);

    if (!node.isController && acceptedAt !== undefined) {
      current.add(node.mac);

      // An empty uptime string right after a return decodes as null: not known yet.
      const uptime = node.system?.uptime ?? null;
      const known = rebootWatch.get(node.mac);
      const watch = known !== undefined && acceptedAt - known.acceptedAt < NEW_REBOOT_SHIFT_MS
        ? known
        : {acceptedAt, baselineUptime: null, over: false};

      if (uptime !== null && watch.baselineUptime === null) {
        watch.baselineUptime = uptime;
      } else if (uptime !== null && watch.baselineUptime !== null && uptime < watch.baselineUptime) {
        watch.over = true;
      }

      rebootWatch.set(node.mac, watch);
    }

    node.children.forEach((link) => visit(link.node));
  };

  roots.forEach(visit);

  for (const mac of [...rebootWatch.keys()]) {
    if (!current.has(mac)) {
      rebootWatch.delete(mac);
    }
  }
}

function trackSessionlessNodes(
  roots: MwsNode[],
  snapshot: PersistentSessionSnapshot,
  now: number,
  sessionlessSince: Map<string, number>,
): void {
  const current = new Set<string>();
  const visit = (node: MwsNode): void => {
    if (!node.isController && node.isOnline && snapshot.available && snapshot.sessions.get(node.mac)?.live === false) {
      current.add(node.mac);

      if (!sessionlessSince.has(node.mac)) {
        sessionlessSince.set(node.mac, now);
      }
    }

    node.children.forEach((link) => visit(link.node));
  };

  roots.forEach(visit);

  for (const mac of [...sessionlessSince.keys()]) {
    if (!current.has(mac)) {
      sessionlessSince.delete(mac);
    }
  }
}

function mergePersistentNode(
  node: MwsNode,
  snapshot: PersistentSessionSnapshot,
  now: number,
  sessionlessSince: ReadonlyMap<string, number>,
  rebootWatch: ReadonlyMap<string, RebootWatch>,
): {node: MwsNode; changed: boolean} {
  const session = node.isController || !snapshot.available ? undefined : snapshot.sessions.get(node.mac);
  const unavailable = !node.isController && !snapshot.available;
  const persistentSession = session?.live;
  const mwsdStatus: MwsdNodeStatus | undefined = unavailable
    ? {state: 'unavailable', lastTelemetryAt: null}
    : session === undefined
    ? undefined
    : {state: deriveSessionState(session.live, session.lastTelemetryAt, now), lastTelemetryAt: session.lastTelemetryAt};
  const connectionInput: ConnectionStateInput = {
    isController: node.isController,
    isOnline: node.isOnline,
    sessionLive: session?.live,
    extraFeaturesActive: snapshot.available,
    rebootAcceptedAt: snapshot.reboots.get(node.mac) ?? null,
    rebootOver: rebootWatch.get(node.mac)?.over === true,
    sessionlessSince: sessionlessSince.get(node.mac) ?? null,
  };
  const connectionState = deriveConnectionState(connectionInput, now);
  const wifiPower = session === undefined ? undefined : {power2g: session.power2g, power5g: session.power5g};
  // The controller has no persistent session; its live telemetry is set at build
  // time from direct RCI calls, so preserve it here instead of clearing it.
  const liveTelemetry = node.isController ? node.liveTelemetry : session?.telemetry ?? undefined;
  const children = node.children.map((link) => ({link,
    result: mergePersistentNode(link.node, snapshot, now, sessionlessSince, rebootWatch)})
  );
  const changed = node.persistentSession !== persistentSession
    || node.connectionState !== connectionState
    || !sameStatus(node.mwsdStatus, mwsdStatus)
    || !sameWifiPower(node.wifiPower, wifiPower)
    || !sameLiveTelemetry(node.liveTelemetry, liveTelemetry)
    || children.some(({result}) => result.changed);

  if (!changed) {
    return {node, changed: false};
  }

  const next: MwsNode = {...node, persistentSession, connectionState, mwsdStatus, wifiPower, liveTelemetry,
    parent: null, children: []};

  for (const {link, result} of children) {
    next.children.push({type: link.type, node: reparent(result.node, next, link.type)});
  }

  return {node: next, changed: true};
}

function deriveSessionState(live: boolean, lastTelemetryAt: number | null, now: number): MwsdNodeState {
  if (!live) {
    return 'offline';
  }

  if (lastTelemetryAt === null) {
    return 'starting';
  }

  return isTelemetryStale(lastTelemetryAt, now) ? 'stale' : 'live';
}

function isTelemetryStale(lastTelemetryAt: number, now: number): boolean {
  return now - lastTelemetryAt >= MWSD_STATUS_STALE_AFTER_MS;
}

/**
 * The accept time is the parse time minus `ageMs`, which `mwsd` measures on its own clock. The `acceptedAt` field is
 * the router's wall clock, which may differ from the browser's, so it is not used.
 */
function parseReboots(value: unknown, now: number): ReadonlyMap<string, number> {
  const reboots = new Map<string, number>();

  for (const raw of Array.isArray(value) ? value : []) {
    const entry = asRecord(raw);
    const ageMs = entry?.ageMs;

    if (typeof entry?.mac !== 'string' || typeof ageMs !== 'number' || !Number.isFinite(ageMs) || ageMs < 0) {
      continue;
    }

    try {
      reboots.set(normalizeMac(entry.mac), now - ageMs);
    } catch {
      continue;
    }
  }

  return reboots;
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value !== 'string') {
    return null;
  }

  const timestamp = Date.parse(value);

  return Number.isFinite(timestamp) ? timestamp : null;
}

function parseNonNegativeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parsePersistentRadioPower(value: unknown): PersistentRadioPower {
  const entry = asRecord(value);

  if (entry === null) {
    return unavailableRadioPower();
  }

  const available = entry.available;
  const parsedValue = parsePowerValue(entry.value);

  if (typeof available !== 'boolean' || (entry.value !== undefined && entry.value !== null && parsedValue === null)) {
    return unavailableRadioPower();
  }

  return {value: parsedValue, available};
}

function parsePowerValue(value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }

  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100 ? value : null;
}

function unavailableRadioPower(): PersistentRadioPower {
  return {value: null, available: false};
}

const EMPTY_UTIL_SERIES: MwsUtilSeries = {times: [], values: []};

/**
 * Builds live telemetry from the persistent-session payload shape
 * `{system:{memtotal}, cpuRrd, memoryRrd, wifiUtil:[{interface,t,load}]}`. Shared
 * with the controller path, which assembles the same shape from direct RCI calls.
 */
export function parseLiveTelemetry(
  telemetry: Record<string, unknown> | null,
  sampledAt: number | null,
): MwsLiveTelemetry | null {
  if (telemetry === null) {
    return null;
  }

  const system = asRecord(telemetry.system);
  const memTotal = toFiniteNumber(system?.memtotal);
  const uptime = toFiniteNumber(system?.uptime);
  const memoryUsed = parseRrdSeries(telemetry.memoryRrd, sampledAt);
  const memory: MwsUtilSeries = memTotal !== null && memTotal > 0
    ? {times: memoryUsed.times, values: memoryUsed.values.map((used) => (used / memTotal) * 100)}
    : EMPTY_UTIL_SERIES;
  const wifi = parseWifiUtil(telemetry.wifiUtil, sampledAt);
  const live: MwsLiveTelemetry = {
    sampledAt,
    cpu: parseRrdSeries(telemetry.cpuRrd, sampledAt),
    memory,
    wifi24: wifi.WifiMaster0 ?? EMPTY_UTIL_SERIES,
    wifi5: wifi.WifiMaster1 ?? EMPTY_UTIL_SERIES,
  };
  const airtime = parseAirtimeLoadHistory(telemetry.wifiUtil, telemetry.wifiUtilMinute, uptime);

  return airtime === undefined ? live : {...live, airtime};
}

/** Maps relative device-seconds to wall-clock epoch-ms, anchoring the newest sample at `sampledAt`. */
function toEpochTimes(relativeSeconds: readonly number[], sampledAt: number | null): number[] {
  if (sampledAt === null || relativeSeconds.length === 0) {
    return [];
  }

  const last = relativeSeconds[relativeSeconds.length - 1];

  return relativeSeconds.map((seconds) => sampledAt + (seconds - last) * 1000);
}

/**
 * `show.system.rrd.*` answers newest first; the series is oldest first, so the past is on the left of the chart and
 * `toEpochTimes` anchors the newest point at the sample time. The ticks are sorted by their own time and not by the
 * order the device chose.
 */
function parseRrdSeries(value: unknown, sampledAt: number | null): MwsUtilSeries {
  const data = asRecord(value)?.data;

  if (!Array.isArray(data)) {
    return EMPTY_UTIL_SERIES;
  }

  const ticks: NumericRrdTick[] = [];

  for (const tick of data) {
    const record = asRecord(tick);
    const parsedValue = toFiniteNumber(record?.v);
    const parsedTime = toFiniteNumber(record?.t);

    if (parsedValue !== null && parsedTime !== null) {
      ticks.push({t: parsedTime, v: parsedValue});
    }
  }

  const sorted = sortRrdTicks(ticks);

  return {times: toEpochTimes(sorted.map((tick) => tick.t), sampledAt), values: sorted.map((tick) => tick.v)};
}

function parseWifiUtil(
  value: unknown,
  sampledAt: number | null,
): {WifiMaster0?: MwsUtilSeries; WifiMaster1?: MwsUtilSeries} {
  if (!Array.isArray(value)) {
    return {};
  }

  const result: {WifiMaster0?: MwsUtilSeries; WifiMaster1?: MwsUtilSeries} = {};

  for (const item of value) {
    const record = asRecord(item);
    const iface = record?.interface;

    if ((iface === 'WifiMaster0' || iface === 'WifiMaster1') && Array.isArray(record?.load)) {
      const values = record.load.filter((entry): entry is number =>
        typeof entry === 'number' && Number.isFinite(entry)
      );
      const relativeTimes = Array.isArray(record.t)
        ? record.t.filter((entry): entry is number => typeof entry === 'number' && Number.isFinite(entry))
        : [];

      result[iface] = {
        times: relativeTimes.length === values.length ? toEpochTimes(relativeTimes, sampledAt) : [],
        values,
      };
    }
  }

  return result;
}

const EMPTY_LOAD_POINTS: readonly LoadPoint[] = [];

function parseAirtimeLoadHistory(
  wifiUtil: unknown,
  wifiUtilMinute: unknown,
  uptime: number | null,
): AirtimeLoadHistory | undefined {
  const seconds = parseLoadPoints(wifiUtil);
  const minutes = parseLoadPoints(wifiUtilMinute);
  const wifi24: BandLoadHistory = {
    seconds: seconds.WifiMaster0 ?? EMPTY_LOAD_POINTS,
    minutes: minutes.WifiMaster0 ?? EMPTY_LOAD_POINTS,
  };
  const wifi5: BandLoadHistory = {
    seconds: seconds.WifiMaster1 ?? EMPTY_LOAD_POINTS,
    minutes: minutes.WifiMaster1 ?? EMPTY_LOAD_POINTS,
  };

  if (
    uptime === null
    && wifi24.seconds.length === 0
    && wifi24.minutes.length === 0
    && wifi5.seconds.length === 0
    && wifi5.minutes.length === 0
  ) {
    return undefined;
  }

  return {uptime, wifi24, wifi5};
}

/**
 * Pairs each bucket's start and load in router seconds. A series whose two arrays
 * do not line up is dropped rather than shifted.
 */
function parseLoadPoints(value: unknown): {WifiMaster0?: LoadPoint[]; WifiMaster1?: LoadPoint[]} {
  if (!Array.isArray(value)) {
    return {};
  }

  const result: {WifiMaster0?: LoadPoint[]; WifiMaster1?: LoadPoint[]} = {};

  for (const item of value) {
    const record = asRecord(item);
    const iface = record?.interface;
    const times = record?.t;
    const loads = record?.load;

    if (
      !(iface === 'WifiMaster0' || iface === 'WifiMaster1')
      || !Array.isArray(times)
      || !Array.isArray(loads)
      || times.length !== loads.length
    ) {
      continue;
    }

    const points: LoadPoint[] = [];

    for (let index = 0; index < times.length; index += 1) {
      const start = toFiniteNumber(times[index]);
      const load = toFiniteNumber(loads[index]);

      if (start !== null && load !== null) {
        points.push({start, load});
      }
    }

    result[iface] = points;
  }

  return result;
}

// RRD ticks arrive with `t`/`v` as either numbers or numeric strings, so parse
// both forms.
function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);

    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

function sameStatus(left: MwsNode['mwsdStatus'], right: MwsNode['mwsdStatus']): boolean {
  return left?.state === right?.state && left?.lastTelemetryAt === right?.lastTelemetryAt;
}

function sameLiveTelemetry(left: MwsNode['liveTelemetry'], right: MwsNode['liveTelemetry']): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }

  // Each poll rebuilds the series arrays, so a stable sampledAt is the cheap,
  // reliable signal that the underlying samples have not changed. The airtime
  // history rides in the same sample, so it needs no separate check.
  return left.sampledAt === right.sampledAt;
}

function sameWifiPower(left: MwsNode['wifiPower'], right: MwsNode['wifiPower']): boolean {
  return left?.power2g.value === right?.power2g.value && left?.power2g.available === right?.power2g.available
    && left?.power5g.value === right?.power5g.value && left?.power5g.available === right?.power5g.available;
}

function reparent(node: MwsNode, parent: MwsNode, type: 'wired' | 'wireless'): MwsNode {
  const next: MwsNode = {...node, parent: {type, node: parent}, children: []};

  next.children = node.children.map((link) => ({type: link.type, node: reparent(link.node, next, link.type)}));

  return next;
}
