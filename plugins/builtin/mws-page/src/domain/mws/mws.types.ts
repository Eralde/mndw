import type {ClientNode} from '@mndw/sdk';
import type {ClientConnection, FwUpdateSandbox, MwsMemberPort} from '../../api/rci.types';
import type {AirtimeLoadHistory} from './airtime-load';
import type {NodeConnectionState} from './connection-state';

export interface MwsClient {
  mac: string;
  name: string;
  registered: boolean;
  ip: string | null;
  uptime: number | null;
  lastSeen: number | null;
  connection: ClientConnection;
  /** Port on the node the client sits under (the extender for a client cabled to one); `null` unless wired. */
  port: string | null;
  /** Mb/s of that port; `null` when not reported. */
  speed: number | null;
  active: boolean;
}

/** How the host last saw a client that is not online connected. */
export interface MwsRememberedLink {
  kind: 'wired' | 'wifi';
  /** Where the client was attached; an extender's `cid` matches `MwsNode.cid`. */
  node: ClientNode;
  /** Whole seconds between that moment and the client list read that shows it. */
  ageSeconds: number;
}

/**
 * A client the device knows but that is not online. It is kept apart from `MwsNode.clients`: the map, the counts on
 * the nodes and the summary card count online clients only.
 */
export interface MwsOfflineClient extends MwsClient {
  remembered: MwsRememberedLink | null;
}

export interface MwsLink {
  type: 'wired' | 'wireless';
  node: MwsNode;
}

export interface MwsSystem {
  cpuload: number | null;
  memoryUsed: number | null;
  memoryTotal: number | null;
  uptime: number | null;
}

export interface MwsBackhaul {
  ap: string | null;
  rssi: number | null;
  txrate: number | null;
  mode: string | null;
  security: string | null;
  speed: string | null;
  duplex: string | null;
  portLabel: string | null;
}

export interface MwsRadioPower {
  readonly value: number | null;
  readonly available: boolean;
}

/**
 * One utilization history: percentage samples (0..100) ordered oldest-to-newest,
 * with `times` holding each sample's wall-clock epoch-ms in the same order (empty
 * when the session reported no samples or no timestamp anchor was available).
 */
export interface MwsUtilSeries {
  readonly times: readonly number[];
  readonly values: readonly number[];
}

/**
 * Live utilization history sourced from the extender's persistent rci/ session.
 */
export interface MwsLiveTelemetry {
  readonly sampledAt: number | null;
  readonly cpu: MwsUtilSeries;
  readonly memory: MwsUtilSeries;
  readonly wifi24: MwsUtilSeries;
  readonly wifi5: MwsUtilSeries;
  /** Router-time channel-load history; absent when the sample has neither uptime nor points. */
  readonly airtime?: AirtimeLoadHistory;
}

export interface MwsNode {
  /** Normalized MAC — also the graph identity. */
  id: string;
  cid: string | null;
  name: string;
  model: string | null;
  ip: string | null;
  mac: string;
  isController: boolean;
  isOnline: boolean;
  fw: string | null;
  fwAvailable: string | null;
  system: MwsSystem | null;
  backhaul: MwsBackhaul | null;
  parent: MwsLink | null;
  children: MwsLink[];
  clients: MwsClient[];
  dualBand: boolean;
  hwId: string | null;
  ports: MwsMemberPort[];
  fwUpdateAvailable: boolean;
  fwUpdateSandboxes: FwUpdateSandbox[];
  wirelessBands: string[];
  deviceErrors: string[];
  deleted: boolean;
  capabilities: Readonly<Record<string, boolean>>;
  hasModem: boolean;
  wifiPower?: {
    readonly power2g: MwsRadioPower;
    readonly power5g: MwsRadioPower;
  };
  mwsdStatus?: MwsdNodeStatus;
  persistentSession?: boolean;
  /** Why remote control is not live, when the page knows: `mwsd` accepted a reboot, or the session is connecting. */
  connectionState?: NodeConnectionState;
  liveTelemetry?: MwsLiveTelemetry;
}

export interface MwsdNodeStatus {
  readonly state: 'starting' | 'live' | 'stale' | 'offline' | 'unavailable';
  readonly lastTelemetryAt: number | null;
}

export interface ControllerInfo {
  mac: string;
  ip: string | null;
  name: string;
  model: string | null;
  firmware: string | null;
  interfaceUptime: number | null;
  isOnline: boolean;
}
