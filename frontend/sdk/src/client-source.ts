import type {Observable} from 'rxjs';
import {ERROR_BRAND, isBrandedInstance} from './error-brand.js';

/** Where a host is attached. The controller is the device the browser talks to. */
export type ClientNode = {readonly kind: 'controller'} | {readonly kind: 'extender'; readonly cid: string};

export type ClientLink =
  | {
    readonly kind: 'wired';
    readonly node: ClientNode;
    /** Port label as the device gives it ("1", "0"); null when not reported. */
    readonly port: string | null;
    /** Mb/s; null when not reported. */
    readonly speed: number | null;
  }
  | {
    readonly kind: 'wifi';
    readonly node: ClientNode;
    /** `WifiMaster1/AccessPoint0`; null for an MLO client without one. */
    readonly accessPoint: string | null;
    /** From the access point radio: WifiMaster0 = 2.4, WifiMaster1 = 5, WifiMaster2 = 6. */
    readonly band: '2.4' | '5' | '6' | null;
    readonly mlo: boolean;
    readonly rssi: number | null;
    readonly txRate: number | null;
    readonly spatialStreams: number | null;
  }
  /** Online, but the device reports neither a port nor an access point; or offline. */
  | {readonly kind: 'unknown'; readonly node: ClientNode | null};

export interface ClientSegment {
  readonly id: string;
  readonly name: string | null;
  readonly description: string | null;
}

export interface RememberedLink {
  readonly kind: 'wired' | 'wifi';
  readonly node: ClientNode;
  readonly port: string | null;
  readonly band: '2.4' | '5' | '6' | null;
  /** Epoch ms of the last read that saw this link. */
  readonly seenAt: number;
}

export interface Client {
  /** Lowercase, colon-separated. The identity. */
  readonly mac: string;
  /** `global`: a vendor address; `random`: the locally administered bit is set. */
  readonly macKind: 'global' | 'random';
  /** Registered name (`known host`); null when not registered. */
  readonly name: string | null;
  readonly hostname: string | null;
  /** name ?? hostname ?? mac. */
  readonly displayName: string;
  readonly registered: boolean;
  /** `0.0.0.0` and empty become null. */
  readonly ipv4: string | null;
  readonly ipv6: readonly string[];
  readonly segment: ClientSegment | null;
  /** `active`. */
  readonly online: boolean;
  readonly link: ClientLink;
  /** Seconds, as the device counts them; null when not reported. */
  readonly uptime: number | null;
  readonly firstSeen: number | null;
  readonly lastSeen: number | null;
  readonly traffic: {readonly rx: number; readonly tx: number} | null;
  /** How mndwd last saw it connected. Never mixed into `link`. */
  readonly lastLink: RememberedLink | null;
}

export interface ClientsSnapshot {
  readonly clients: readonly Client[];
  readonly extenders: readonly Client[];
  /** Which command answered: `show device-list`, or `show ip hotspot` on firmware without it. */
  readonly source: 'device-list' | 'hotspot';
  readonly issues: readonly {readonly index: number; readonly reason: 'not-an-object' | 'invalid-mac'}[];
  /** `on`: lastLink filled; `off`: memory or extra features off; `unavailable`: mndwd did not answer. */
  readonly memory: 'on' | 'off' | 'unavailable';
  readonly readAt: number;
}

export type ClientsReadErrorCode = 'NO_ANSWER' | 'UNAVAILABLE' | 'SHAPE';

export class ClientsReadError extends Error {
  /** @internal */
  public static readonly [ERROR_BRAND] = 'ClientsReadError';

  /** @internal */
  public static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  public readonly code: ClientsReadErrorCode;

  constructor(code: ClientsReadErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);

    this.name = 'ClientsReadError';
    this.code = code;
  }
}

export type ClientActionErrorCode = 'INVALID_MAC' | 'REFUSED' | 'NO_ANSWER';

export class ClientActionError extends Error {
  /** @internal */
  public static readonly [ERROR_BRAND] = 'ClientActionError';

  /** @internal */
  public static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  public readonly code: ClientActionErrorCode;
  public readonly reason: string | null;

  constructor(code: ClientActionErrorCode, message: string, reason: string | null = null, options?: ErrorOptions) {
    super(message, options);

    this.name = 'ClientActionError';
    this.code = code;
    this.reason = reason;
  }
}

export interface ClientsState {
  /** Last good snapshot; kept when a later read fails. */
  readonly snapshot: ClientsSnapshot | null;
  /** The last read failed; cleared by the next good read. */
  readonly error: ClientsReadError | null;
  readonly refreshing: boolean;
}

export interface PluginClients {
  readonly snapshot: ClientsSnapshot | null;
  /** Emits each good snapshot read; does not poll by itself. */
  readonly snapshot$: Observable<ClientsSnapshot>;
  /** Polls while subscribed and shares host reads across plugins. */
  watch(options?: {readonly intervalMs?: number}): Observable<ClientsState>;
  /** A fresh read, shared with any read in flight. */
  refresh(options?: {readonly signal?: AbortSignal}): Promise<ClientsSnapshot>;
  /** Asks the device to send a Wake on LAN packet (`ip hotspot wake`). */
  wake(mac: string, options?: {readonly signal?: AbortSignal}): Promise<void>;
}
