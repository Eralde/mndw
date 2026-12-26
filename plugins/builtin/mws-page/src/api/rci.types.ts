/** Raw RCI response shapes — only the fields the map reads. Extra fields are ignored. */

export interface RawMwsMemberBackhaul {
  uplink?: string;
  bridge?: string;
  ap?: string;
  rssi?: number;
  txrate?: number;
  mode?: string;
  security?: string;
  cost?: number;
  speed?: string;
  duplex?: boolean | string;
  'port-label'?: string;
}

export interface RawMwsMemberPort {
  port?: string | number;
  label?: string;
  appearance?: string;
  link?: string;
  speed?: string;
  duplex?: boolean | string;
  disable?: boolean;
}

export interface RawMwsMember {
  cid?: string;
  mac?: string;
  model?: string;
  'known-host'?: string;
  ip?: string;
  capabilities?: Record<string, unknown> | null;
  deleted?: unknown;
  rci?: unknown;
  fw?: string;
  'fw-available'?: string;
  system?: {cpuload?: number; memory?: string; uptime?: string};
  backhaul?: RawMwsMemberBackhaul;
  'hw-id'?: string;
  hw_id?: string;
  mode?: string;
  region?: string;
  port?: RawMwsMemberPort[];
  'fw-update-available'?: boolean;
  'fw-update-sandboxes'?: Array<{version?: string; name?: string}>;
  wireless?: {band?: Array<string | {index?: string}>};
}

export interface RawDeviceHost {
  mac?: string;
  ip?: string;
  hostname?: string;
  name?: string;
  registered?: boolean;
  'mws-backhaul'?: boolean;
  'system-mode'?: string;
  active?: boolean;
  uptime?: number;
  'last-seen'?: number;
  port?: string | number;
  speed?: string | number;
  ap?: string;
  mld?: unknown;
  mws?: {cid?: string; port?: string | number; speed?: string | number; ap?: string};
}

/**
 * How a host reaches the network. `unknown` means the device reports neither a port nor an access point
 * (an extender on Wi-Fi backhaul looks like this): the page does not guess.
 */
export type ClientConnection = 'wired' | 'wifi' | 'unknown';

export interface RawBridgeInterface {
  mac?: string;
  address?: string;
  uptime?: number;
  state?: string;
  link?: string;
  connected?: string;
}

export interface RawShowVersion {
  model?: string;
  description?: string;
  title?: string;
  release?: string;
}

/** Normalized records exposed by the API boundary to the domain layer. */

export interface MwsMemberSystem {
  cpuload: number | null;
  memoryUsed: number | null;
  memoryTotal: number | null;
  uptime: number | null;
}

export interface MwsMemberBackhaul {
  uplink: string | null;
  bridge: string | null;
  /** Lowercase MAC extracted from `bridge`, or null when no MAC suffix parses. */
  parentMac: string | null;
  ap: string | null;
  rssi: number | null;
  txrate: number | null;
  mode: string | null;
  security: string | null;
  cost: number | null;
  speed: string | null;
  duplex: string | null;
  portLabel: string | null;
}

export interface MwsMemberPort {
  index: number;
  label: string;
  appearance: string | null;
  link: string | null;
  speed: string | null;
  duplex: string | null;
}

export interface FwUpdateSandbox {
  version: string;
  name: string;
}

export interface MwsMemberRecord {
  cid: string;
  mac: string;
  model: string | null;
  knownHost: string | null;
  ip: string | null;
  fw: string | null;
  fwAvailable: string | null;
  system: MwsMemberSystem | null;
  backhaul: MwsMemberBackhaul | null;
  dualBand: boolean;
  hwId: string | null;
  mode: string | null;
  region: string | null;
  ports: MwsMemberPort[];
  fwUpdateAvailable: boolean;
  fwUpdateSandboxes: FwUpdateSandbox[];
  wirelessBands: string[];
  /** Messages of the device's own `rci` error statuses, as the device wrote them. Empty when none. */
  deviceErrors: string[];
  /** The controller is removing this member (`show mws member[].deleted`). */
  deleted: boolean;
  /** Boolean entries of `capabilities` only; a missing key means "unknown". */
  capabilities: Readonly<Record<string, boolean>>;
  /** `capabilities['embedded-modem'] === true`. */
  hasModem: boolean;
}

export interface DeviceHostRecord {
  mac: string;
  name: string;
  registered: boolean;
  ip: string | null;
  uptime: number | null;
  lastSeen: number | null;
  connection: ClientConnection;
  /** Port number on the node the host is cabled to (the extender when `mwsCid` is set); `null` unless wired. */
  port: string | null;
  /** Link speed in Mb/s of the cabled port; `null` when not reported. */
  speed: number | null;
  active: boolean;
  mwsCid: string | null;
}

export interface BridgeInterfaceRecord {
  mac: string;
  address: string | null;
  uptime: number | null;
  isOnline: boolean;
}

export interface ShowVersionRecord {
  model: string | null;
  firmware: string | null;
}

/**
 * One mesh Wi-Fi network from `show sc mws wlan`, reduced to the fields the page may keep. The raw answer carries
 * the Wi-Fi password and the FT key in clear text; neither value nor field name is part of this record.
 */
export interface MwsWlanNetwork {
  /** Map key of the network in the answer. */
  id: string;
  ssid: string | null;
  enabled: boolean;
  /** Band indexes the network uses ("0" = 2.4 GHz, "1" = 5 GHz). */
  bands: string[];
  /** Segment (interface) the network is bound to. */
  segment: string | null;
  /** Configured encryption string, empty when the answer has none. */
  encryption: string;
  /** True when a non-empty password is configured. The password itself is never copied. */
  hasPsk: boolean;
  saeExtKey: boolean;
  gcmp256: boolean;
}
