import {ERROR_BRAND, isBrandedInstance} from './error-brand.js';

export type MwsSupport =
  | {readonly kind: 'controller'}
  | {readonly kind: 'not-controller'; readonly reason: 'no-mws-component' | 'not-router-mode'}
  | {readonly kind: 'unknown'};

export type MwsNodeLink =
  | {
    readonly kind: 'wifi';
    readonly parentMac: string | null;
    readonly accessPoint: string | null;
    readonly rssi: number | null;
    readonly txRateMbps: number | null;
    readonly standard: string | null;
    readonly security: string | null;
  }
  | {
    readonly kind: 'wired';
    readonly parentMac: string | null;
    readonly port: string | null;
    readonly speedMbps: number | null;
    readonly duplex: 'full' | 'half' | null;
  }
  | {readonly kind: 'unknown'; readonly parentMac: string | null};

export interface MwsNodeLoad {
  readonly cpuPercent: number | null;
  /** Memory values from the device's used/total kB pair. */
  readonly memoryUsedKb: number | null;
  readonly memoryTotalKb: number | null;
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
  /** Array position; writes address ports by this index. */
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
  /** Null when the extender has no backhaul. */
  readonly link: MwsNodeLink | null;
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
  readonly ip: string | null;
}

export interface MwsSnapshot {
  readonly controller: MwsController | null;
  readonly extenders: readonly MwsExtender[];
  /** Bad rows skipped while preserving the original member-list index. */
  readonly issues: readonly {
    readonly index: number;
    readonly reason: 'not-an-object' | 'no-cid' | 'invalid-mac' | 'duplicate-cid';
  }[];
  /** Epoch milliseconds when this snapshot was parsed. */
  readonly readAt: number;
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
