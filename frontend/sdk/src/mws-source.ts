import type {Observable} from 'rxjs';
import {ERROR_BRAND, isBrandedInstance} from './error-brand.js';

/** Whether the device can act as an MWS controller. `unknown` is checked again on the next read. */
export type MwsSupport =
  /** Router mode with the MWS component. */
  | {readonly kind: 'controller'}
  /** The device is not an MWS controller. */
  | {readonly kind: 'not-controller'; readonly reason: 'no-mws-component' | 'not-router-mode'}
  /** The host has not read yet, or could not read mode or firmware components. `error` distinguishes a failed read. */
  | {readonly kind: 'unknown'};

export type MwsNodeLink =
  | {
    readonly kind: 'wifi';
    readonly parentMac: string | null;
    readonly accessPoint: string | null;
    /** Received signal strength, in dBm. */
    readonly rssi: number | null;
    /** Transmit rate, in Mb/s. */
    readonly txRateMbps: number | null;
    readonly standard: string | null;
    readonly security: string | null;
  }
  | {
    readonly kind: 'wired';
    readonly parentMac: string | null;
    readonly port: string | null;
    /** Link speed, in Mb/s. */
    readonly speedMbps: number | null;
    readonly duplex: 'full' | 'half' | null;
  }
  | {readonly kind: 'unknown'; readonly parentMac: string | null};

export interface MwsNodeLoad {
  /** CPU load, in percent. */
  readonly cpuPercent: number | null;
  /** Memory values from the device's used/total kB pair. */
  readonly memoryUsedKb: number | null;
  readonly memoryTotalKb: number | null;
  /** Uptime, in seconds. */
  readonly uptimeSec: number | null;
}

export interface MwsNodeFirmware {
  readonly version: string | null;
  readonly release: string | null;
  readonly available: string | null;
  readonly updateAvailable: boolean;
  readonly channel: string | null;
  readonly channels: readonly {readonly name: string; readonly version: string}[];
}

export interface MwsNodePort {
  /** Position in the port list returned by the device. */
  readonly index: number;
  readonly label: string | null;
  readonly appearance: string | null;
  readonly link: 'up' | 'down' | null;
  readonly speedMbps: number | null;
  readonly duplex: 'full' | 'half' | null;
}

export interface MwsExtender {
  /** The extender id, used as its stable identity. */
  readonly cid: string;
  /** Lowercase, colon-separated six-byte MAC address; identity on the LAN. */
  readonly mac: string;
  /** Trimmed `known-host` name, or null when the controller has none. */
  readonly name: string | null;
  /** `name ?? model ?? mac`. */
  readonly displayName: string;
  readonly model: string | null;
  readonly hardwareId: string | null;
  /** True when the device returned a backhaul object. */
  readonly online: boolean;
  /** True while the controller reports `deleted === true`. */
  readonly removing: boolean;
  /** Trimmed IPv4 address; null for an empty value or `0.0.0.0`. */
  readonly ipv4: string | null;
  /** Null when the extender is offline and has no backhaul. */
  readonly link: MwsNodeLink | null;
  /** Null when the device did not return system load values. */
  readonly load: MwsNodeLoad | null;
  readonly firmware: MwsNodeFirmware;
  readonly ports: readonly MwsNodePort[];
  readonly bands: readonly ('2.4' | '5' | '6')[];
  /** Missing keys mean the device did not report support either way. */
  readonly capabilities: Readonly<Partial<Record<string, boolean>>>;
  /** RCI messages in device language; an error without a message is `''`. */
  readonly deviceErrors: readonly string[];
}

export interface MwsController {
  readonly cid: string | null;
  readonly mac: string;
  readonly name: string | null;
  readonly model: string | null;
  readonly firmwareVersion: string | null;
  readonly ipv4: string | null;
}

export interface MwsSnapshot {
  /**
   * The controller's own facts. The host reads them on the first read, on `refresh()`, after a new login, and on a
   * watched tick only while they are unknown (`null`). A name, address or firmware changed elsewhere shows after the
   * next `refresh()`, not on every tick.
   */
  readonly controller: MwsController | null;
  readonly extenders: readonly MwsExtender[];
  /** Rows that could not be used, or had a repeated cid. Repeated-cid rows stay in `extenders`. */
  readonly issues: readonly {
    readonly index: number;
    readonly reason: 'not-an-object' | 'no-cid' | 'invalid-mac' | 'duplicate-cid';
  }[];
  /** Epoch milliseconds when this snapshot was parsed. */
  readonly readAt: number;
}

export interface MwsState {
  readonly support: MwsSupport;
  readonly snapshot: MwsSnapshot | null;
  readonly error: MwsReadError | null;
  readonly refreshing: boolean;
}

/** Read the controller's mesh members. The host shares each read, so joining the same pace adds no device command. */
export interface PluginMws {
  readonly support: MwsSupport;
  readonly snapshot: MwsSnapshot | null;
  /** Emits later successful snapshots; subscribing does not start a read. */
  readonly snapshot$: Observable<MwsSnapshot>;
  /** Polls while subscribed. The quickest watcher sets the shared pace. */
  watch(options?: {readonly intervalMs?: number}): Observable<MwsState>;
  /** Reads once, or joins the read in progress. Resolves `null` when the device is not a controller. */
  refresh(options?: {readonly signal?: AbortSignal}): Promise<MwsSnapshot | null>;
}

export type MwsReadErrorCode =
  | 'NO_ANSWER' // The device or transport did not answer.
  | 'UNSUPPORTED' // Firmware does not provide the MWS member list.
  | 'SHAPE'; // Reply is not an empty or valid member list.

export class MwsReadError extends Error {
  /** @internal */
  public static readonly [ERROR_BRAND] = 'MwsReadError';

  /** @internal */
  public static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  public readonly code: MwsReadErrorCode;

  constructor(code: MwsReadErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);

    this.name = 'MwsReadError';
    this.code = code;
  }
}
