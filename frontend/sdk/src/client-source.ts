import type {Observable} from 'rxjs';
import {ERROR_BRAND, isBrandedInstance} from './error-brand.js';
import type {PolicySnapshot} from './policy-source.js';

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

/** How `mndwd` last saw a client connected. It keeps this for 90 days, for at most 500 clients. */
export interface RememberedLink {
  readonly kind: 'wired' | 'wifi';
  /** Where the client was attached; an extender's `cid` matches `MwsExtender.cid`. */
  readonly node: ClientNode;
  /** The cable port when the device named it; null for Wi-Fi and when it did not. */
  readonly port: string | null;
  /** The band of the access point for Wi-Fi; null for a cable and when the device did not say. */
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
  /** Seconds since the connection started; null when not reported. */
  readonly uptime: number | null;
  /** Seconds ago when the client was first seen, counted at `readAt`; null when not reported. */
  readonly firstSeen: number | null;
  /** Seconds ago when the client was last seen, counted at `readAt`; null when not reported. */
  readonly lastSeen: number | null;
  /** Byte counters as the device reports them (`rxbytes`, `txbytes`); null when not reported. */
  readonly traffic: {readonly rx: number; readonly tx: number} | null;
  /**
   * How `mndwd` last saw a client that is not online connected. Null for a client that is online, for one the memory
   * has no entry for, and whenever `ClientsSnapshot.memory` is not `on`. Never mixed into `link`.
   */
  readonly lastLink: RememberedLink | null;
}

export interface ClientsSnapshot {
  readonly clients: readonly Client[];
  readonly extenders: readonly Client[];
  /** Which command answered: `show device-list`, or `show ip hotspot` on firmware without it. */
  readonly source: 'device-list' | 'hotspot';
  readonly issues: readonly {readonly index: number; readonly reason: 'not-an-object' | 'invalid-mac'}[];
  /**
   * `on`: `lastLink` is filled where the memory has an entry. `off`: the extra features are off, so nothing is shown.
   * `unavailable`: `mndwd` did not answer, or has not yet. The host reads the memory when a plugin first calls
   * `watch()`, every 5 minutes while watched (after 30 seconds when a read failed) and when the tab comes back.
   * `refresh()` does not read it: it gets what the last `watch()` read, and `unavailable` before the first one. A
   * change of the memory, also a deletion by the person in Settings, reaches `watch()` and `snapshot` at once, not
   * `snapshot$`.
   */
  readonly memory: 'on' | 'off' | 'unavailable';
  readonly readAt: number;
}

/** Why a client list read failed. */
export type ClientsReadErrorCode =
  | 'NO_ANSWER' // The request failed or the device gave no reply.
  | 'UNAVAILABLE' // Neither `show device-list` nor `show ip hotspot` answered with a client list.
  | 'SHAPE'; // The reply was not `{host: [...]}`.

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

/** Why a client action failed. */
export type ClientActionErrorCode =
  | 'INVALID_MAC' // The MAC address is not six colon-separated octets.
  | 'REFUSED' // The device rejected the action; `reason` holds its message when one was sent.
  | 'NO_ANSWER'; // The device did not answer or the request failed.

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

/** What a client may use in one segment. `other` is a 6 GHz pin this API cannot write. */
export type ClientBandChoice = 'both' | '2.4' | '5' | 'other';

/** A LAN segment with an IPv4 network, for checking a fixed address. */
export interface ClientLanNetwork {
  /** Interface id of the segment (`Bridge0`). */
  readonly segment: string;
  readonly description: string | null;
  /** `192.168.1.0/24`. */
  readonly network: string;
  /** The device's own address in the segment; a client cannot take it. */
  readonly address: string;
}

/** A node a client can be limited to: the controller or a mesh extender. */
export interface ClientWifiNode {
  /** The id `mws zone` uses. */
  readonly cid: string;
  /** Lowercase, colon-separated; null when the device does not report it. */
  readonly mac: string | null;
}

/**
 * How a client may use the internet: the one choice the native client dialog offers. Later hosts may add kinds; use a
 * default branch.
 */
export type ClientAccess =
  /** The default policy. */
  | {readonly kind: 'permit'}
  /** A user policy (`Policy<n>`). */
  | {readonly kind: 'policy'; readonly id: string}
  /** As the client's segment. */
  | {readonly kind: 'conform'}
  /** By a schedule (`schedule<n>`), with the default policy inside it. */
  | {readonly kind: 'schedule'; readonly id: string}
  /** No internet. */
  | {readonly kind: 'deny'};

/** A schedule of the device, for the access choice "by schedule". */
export interface ClientSchedule {
  /** `schedule0`. */
  readonly id: string;
  /** `description` of the schedule; null when it has none (show the id then). */
  readonly label: string | null;
}

/** A client's speed limit as the device holds it. Later hosts may add kinds; use a default branch. */
export type ClientSpeedLimit =
  | {readonly kind: 'none'}
  | {
    readonly kind: 'limited';
    /** Whole kbit/s, inside `speedLimitRange`. */
    readonly downloadKbps: number;
    /** Whole kbit/s, inside `speedLimitRange`; equal to the download rate for a plain limit. */
    readonly uploadKbps: number;
    /** The `schedule<n>` the limit works by; null: the limit always applies. */
    readonly schedule: string | null;
  };

/**
 * The speed limit to write. A member that is left out stays as the device holds it right before the write; where the
 * device holds no limit there is nothing to keep, so the upload rate follows the download rate and there is no
 * schedule. `schedule: null` removes the schedule. What `settings().speedLimit` holds can be sent back as it is.
 */
export type ClientSpeedLimitChange =
  | {readonly kind: 'none'}
  | {
    readonly kind: 'limited';
    readonly downloadKbps?: number;
    readonly uploadKbps?: number;
    readonly schedule?: string | null;
  };

/** What the native client dialog edits and the device stores, as far as the host reads it. */
export interface ClientSettings {
  /** Lowercase, colon-separated. */
  readonly mac: string;
  /** Registered name (`known host`); null when not registered. */
  readonly name: string | null;
  /** The fixed address (`ip dhcp host`); null when there is none. */
  readonly fixedIp: string | null;
  /**
   * The LAN segments a fixed address may be in: all with a valid IPv4 network, or only the one the client is
   * connected to when its current address is known.
   */
  readonly lanNetworks: readonly ClientLanNetwork[];
  /** Null when the device is not an MWS controller or the client is not registered (the native UI offers none). */
  readonly wifi: {
    /** Empty: every node. Otherwise the cids the client may use. */
    readonly nodes: readonly string[];
    /** Every node a client can be limited to, controller first. */
    readonly availableNodes: readonly ClientWifiNode[];
    /** Per segment with a 2.4 GHz and a 5 GHz network. */
    readonly bands: readonly {readonly segment: string; readonly choice: ClientBandChoice}[];
  } | null;
  /**
   * How the client may use the internet, read from the client list (current) and the saved configuration (for "as the
   * segment", and for a scheduled client that the list shows as denied outside its hours). A client without a
   * registered name always reads as "as the segment": it follows its segment. Null when the device reports the access
   * in a form this host does not know, reports no row for the client, or when the saved configuration could not be
   * read and the client list cannot tell the choices apart; null never means the default policy.
   */
  readonly access: ClientAccess | null;
  /**
   * A schedule stored next to a choice that does not use it (as the segment, or a user policy set before the
   * schedule was cleared). Every choice except "as the segment" removes it. Null when there is none.
   */
  readonly storedSchedule: string | null;
  /**
   * The traffic priority, 1 (highest) to 7; 6 is the device's default. Read from the client list, which is current
   * right after a write. Null when the client list does not report it or reports a number outside 1 to 7: null never
   * means 6.
   */
  readonly priority: number | null;
  /**
   * The speed limit as the device holds it: no limit, or a download rate, an upload rate and the schedule it works by.
   * Read from the running configuration (`show rc`), which is current right after a write. Null when the row cannot be
   * read in a form this host knows: null never means "none".
   */
  readonly speedLimit: ClientSpeedLimit | null;
  /** The schedules of the device, in the device's order. */
  readonly schedules: readonly ClientSchedule[];
  /** The ids of the user policies of the device, in the device's order. */
  readonly policyIds: readonly string[];
  /** Epoch ms of the device read behind these values. */
  readonly readAt: number;
}

export type ClientChange =
  /**
   * `null` forgets the registered name. A client that has a name also loses its fixed address in the same write,
   * unless the call has a `fixed-ip` change, which decides the address. A refused release is reported on this change.
   */
  | {readonly kind: 'name'; readonly name: string | null}
  /** `null` releases the fixed address. */
  | {readonly kind: 'fixed-ip'; readonly ip: string | null}
  | {readonly kind: 'wifi-nodes'; readonly nodes: readonly string[] | 'all'}
  | {readonly kind: 'wifi-band'; readonly segment: string; readonly band: 'both' | '2.4' | '5'}
  /** Always written whole: the choice replaces the policy, schedule and segment rule the client had. */
  | {readonly kind: 'access'; readonly access: ClientAccess}
  /** 1 (highest) to 7; 6 is the device's default. Written as the number, never as "none". */
  | {readonly kind: 'priority'; readonly priority: number}
  /** Written whole: the device would drop an upload rate or a schedule that the write leaves out. */
  | {readonly kind: 'speed-limit'; readonly limit: ClientSpeedLimitChange};

/** Later hosts may add codes. Handle unknown values with a default branch. */
export type ClientIssueCode =
  | 'NAME_INVALID' // Trimmed name is empty or longer than 64 characters.
  | 'IP_INVALID' // Not a dotted IPv4 address.
  | 'IP_OUTSIDE_SEGMENTS' // The address lies in none of `settings.lanNetworks`; the issue carries them.
  | 'NOT_REGISTERED' // A Wi-Fi limit, access, priority or speed limit needs a registered name, or a `name` change.
  | 'NO_NODES' // A node list with no node: the device has no "no node" state.
  | 'UNKNOWN_NODE' // A cid is not in `settings.wifi.availableNodes`.
  | 'UNKNOWN_SEGMENT' // A segment has no band choice.
  | 'BAND_LOCKED' // The client is pinned to a band this API cannot write.
  | 'UNKNOWN_SCHEDULE' // An access or speed limit schedule id is not in `settings.schedules`.
  | 'UNKNOWN_POLICY' // An access policy id is not in `settings.policyIds`.
  | 'PRIORITY_INVALID' // Not a whole number from 1 to 7.
  | 'SPEED_INVALID' // A rate is not a whole number of kbit/s inside `speedLimitRange`, or no download rate is left to write.
  | 'SPEED_UNREADABLE' // A speed limit member is left out and the device's limit cannot be read.
  | 'UNKNOWN_CHANGE'; // A change kind or value this host does not know.

export interface ClientIssue {
  /** Index in the changes. */
  readonly change: number;
  readonly code: ClientIssueCode;
  /** Set with `IP_OUTSIDE_SEGMENTS`: the networks the address may be in. */
  readonly networks?: readonly string[];
  /** Set with `SPEED_INVALID` for a rate: which one. */
  readonly part?: 'download' | 'upload';
}

/** Later hosts may add fields. Handle unknown values with a default branch. */
export type ClientChangeField = 'name' | 'access' | 'priority';

/**
 * What an access choice is called. The host gives no texts: each UI maps `kind` to its own. Later hosts may add kinds;
 * use a default branch.
 */
export type ClientAccessLabel =
  /** As the segment; `policy` is the label of the policy the segment uses, when known. */
  | {readonly kind: 'segment'; readonly policy: string | null}
  | {readonly kind: 'default'}
  | {readonly kind: 'schedule'}
  | {readonly kind: 'deny'}
  /** A user policy; `text` is its label, or its id when the label is not known. */
  | {readonly kind: 'policy'; readonly text: string};

/** What `accessOptions()` takes besides the settings. Both parts are optional. */
export interface ClientAccessOptionsInput {
  /** From `domain.policies`: names the policies, and says whether the host can write the access of a client at all. */
  readonly policies?: PolicySnapshot | null;
  /** The label of the policy the client's segment uses; null or absent when unknown. */
  readonly segmentPolicyLabel?: string | null;
}

/** One traffic priority level, in the order the native dialog lists them. */
export interface ClientPriorityLevel {
  /** 1 (highest) to 7. */
  readonly value: number;
  /** True for the device's default level, 6. */
  readonly isDefault: boolean;
}

/** The speed limit the device takes, in whole kbit/s. */
export interface ClientSpeedLimitRange {
  readonly minKbps: number;
  readonly maxKbps: number;
}

/** One entry of the access choice list. */
export interface ClientAccessOption {
  /**
   * The change to write for this choice. For "by schedule" the id is the client's own schedule, else the stored one,
   * else the first of `settings.schedules`; null when the device has no schedule. Match a choice to
   * `settings.access` by `kind` and, for a policy, `id`.
   */
  readonly access: ClientAccess | null;
  readonly label: ClientAccessLabel;
  /** True for every entry when the access cannot be written from this host, and for "by schedule" without schedules. */
  readonly disabled: boolean;
}

/** A change, or a field of one, that the re-read of the client list does not show. */
export interface ClientUnconfirmed {
  readonly change: number;
  readonly fields: readonly ClientChangeField[];
}

export type ClientApplyResult =
  /** Nothing to write: nothing was sent or saved. */
  | {readonly kind: 'unchanged'}
  /** The host wrote and saved. `settings` are the settings read before the write with the changes applied. */
  | {readonly kind: 'written'; readonly settings: ClientSettings; readonly unconfirmed: readonly ClientUnconfirmed[]}
  /** The write and save succeeded, but the next client list read failed. */
  | {readonly kind: 'written-not-reread'; readonly settings: ClientSettings; readonly error: unknown};

/** Later hosts may add codes. Handle unknown values with a default branch. */
export type ClientWriteErrorCode =
  | 'INVALID' // validate() found issues; nothing sent.
  | 'UNSUPPORTED' // The device cannot take this write (no MWS controller, unusable reply); nothing sent.
  | 'REFUSED' // The device answered a write with an error; the other changes are written and saved.
  | 'NOT_SAVED' // Writes accepted, save refused; changes work now and are lost after restart.
  | 'NO_ANSWER'; // The request failed; whether anything was written is unknown.

export class ClientWriteError extends Error {
  /** @internal */
  public static readonly [ERROR_BRAND] = 'ClientWriteError';

  /** @internal */
  public static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  public readonly code: ClientWriteErrorCode;
  /** Validation issues for `INVALID`; empty for other failures. */
  public readonly issues: readonly ClientIssue[];
  /** Device failures by change index, or the save step. */
  public readonly failures: readonly {readonly change: number | 'save'; readonly message: string}[];
  /**
   * The settings read before the write with the changes the device accepted; null when none was read. A refused
   * access or speed limit is read again, because the device may have kept part of it.
   */
  public readonly settings: ClientSettings | null;
  /** Changes the re-read of the client list did not confirm. */
  public readonly unconfirmed: readonly ClientUnconfirmed[];

  constructor(
    code: ClientWriteErrorCode,
    message: string,
    details: {
      readonly issues?: readonly ClientIssue[];
      readonly failures?: readonly {readonly change: number | 'save'; readonly message: string}[];
      readonly settings?: ClientSettings | null;
      readonly unconfirmed?: readonly ClientUnconfirmed[];
    } = {},
    options?: ErrorOptions,
  ) {
    super(message, options);

    this.name = 'ClientWriteError';
    this.code = code;
    this.issues = Object.freeze([...(details.issues ?? [])]);
    this.failures = Object.freeze(details.failures?.map((failure) => Object.freeze({...failure})) ?? []);
    this.settings = details.settings ?? null;
    this.unconfirmed = Object.freeze(
      details.unconfirmed?.map((value) =>
        Object.freeze({change: value.change, fields: Object.freeze([...value.fields])})
      )
        ?? [],
    );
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
  /**
   * Polls while subscribed and shares host reads across plugins. Reads at the fastest watcher pace, clamped to
   * 3 seconds..5 minutes (default 10 seconds), counted from the start of the last read; pauses while the tab is
   * hidden and reads once on return.
   */
  watch(options?: {readonly intervalMs?: number}): Observable<ClientsState>;
  /**
   * A fresh read, shared with any read in flight. Rejects with `ClientsReadError`; the snapshot stays. An abort or
   * the end of the plugin rejects with `AbortError`.
   */
  refresh(options?: {readonly signal?: AbortSignal}): Promise<ClientsSnapshot>;
  /**
   * Asks the device to send a Wake on LAN packet (`ip hotspot wake`). Rejects with `ClientActionError`; an abort or
   * the end of the plugin rejects with `AbortError`.
   */
  wake(mac: string, options?: {readonly signal?: AbortSignal}): Promise<void>;
  /**
   * Reads what the client dialog edits: name, fixed address, internet access with the device's schedules and
   * policies, priority, speed limit, and on an MWS controller the Wi-Fi nodes and bands. The device's `show sc` can
   * lag behind a write by about a minute, so for 120 seconds after an `apply()` the values that apply wrote are shown
   * over a stale read.
   * Rejects with `ClientsReadError` (`NO_ANSWER`, `UNAVAILABLE` when the device refused a read, `SHAPE` when a reply
   * was unusable); an abort or the end of the plugin rejects with `AbortError`.
   */
  settings(mac: string, options?: {readonly signal?: AbortSignal}): Promise<ClientSettings>;
  /** Synchronously returns the rule issues that make `apply()` reject with `INVALID`. `settings` are from `settings()`. */
  validate(mac: string, changes: readonly ClientChange[], settings: ClientSettings): readonly ClientIssue[];
  /**
   * Validates, writes and saves typed changes in one batch, one apply at a time for all plugins. The reply of each
   * write decides whether it worked; the client list is read again to check the registered name, the access
   * (allowed or denied, policy, schedule) and the priority. The speed limit is confirmed by its reply alone. Rejects with
   * `ClientWriteError`; an abort or the end of the plugin rejects with `AbortError`.
   */
  apply(
    mac: string,
    changes: readonly ClientChange[],
    options?: {readonly signal?: AbortSignal},
  ): Promise<ClientApplyResult>;
  /** Saves the configuration only: the "Save again" after `NOT_SAVED`. */
  save(options?: {readonly signal?: AbortSignal}): Promise<void>;
  /**
   * The access choices in display order: as the segment, default policy, by schedule, no internet, then each user
   * policy. `policies` (from `domain.policies`) names the policies and says whether the host can write the access
   * of a client at all; without it the policies of `settings.policyIds` are listed by id. `segmentPolicyLabel` is
   * the label of the policy the client's segment uses. Data only: no texts.
   */
  accessOptions(settings: ClientSettings, input?: ClientAccessOptionsInput): readonly ClientAccessOption[];
  /** The priority levels 1 to 7 in the native order (1 is the highest); level 6 is marked as the default. */
  readonly priorities: readonly ClientPriorityLevel[];
  /** The rates the device takes, download and upload alike: whole kbit/s. "No limit" is `{kind: 'none'}`. */
  readonly speedLimitRange: ClientSpeedLimitRange;
}
