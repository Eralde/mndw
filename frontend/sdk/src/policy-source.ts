import type {Observable} from 'rxjs';
import type {PluginContext} from './context.js';
import {ERROR_BRAND, isBrandedInstance} from './error-brand.js';

export interface PolicyMember {
  /** Interface id, as in `show interface`. */
  readonly interface: string;
  readonly included: boolean;
}

export interface ConnectionPolicy {
  /** `Policy<n>`; never `permit`, `deny`, `conform`. */
  readonly id: string;
  /** `description`. */
  readonly label: string;
  readonly multipath: boolean;
  /** New connections join the policy automatically. */
  readonly auto: boolean;
  /**
   * The policy's own connection order: included rows first, in the order traffic uses them, then excluded rows the
   * device keeps. A connection the device does not list is not in the policy.
   */
  readonly members: readonly PolicyMember[];
  /** `rate-limit` rows set elsewhere; never sent or cleared by `apply`. */
  readonly hasRateLimit: boolean;
}

export type PolicyChoice =
  | {readonly kind: 'policy'; readonly id: string}
  | {readonly kind: 'permit'} // Default policy
  | {readonly kind: 'deny'} // No internet
  | {readonly kind: 'conform'}; // As the segment

export interface HostPolicyBinding {
  readonly mac: string;
  readonly choice: PolicyChoice;
}

export interface SegmentPolicyBinding {
  readonly segment: string;
  readonly choice: PolicyChoice;
}

export type PolicySection = 'policies' | 'hosts' | 'segments' | 'default-policy';

export interface PolicyReadIssue {
  readonly section: PolicySection;
  readonly path: string;
  readonly index: number;
}

export interface PolicySnapshot {
  /** Last good, deeply frozen policy data; null when the section's reply shape is unknown. */
  readonly policies: readonly ConnectionPolicy[] | null;
  /** Interfaces with ip global (the default policy's members), in the global order; null until host has read them. */
  readonly connections: readonly string[] | null;
  readonly hosts: readonly HostPolicyBinding[] | null;
  readonly segments: readonly SegmentPolicyBinding[] | null;
  /** `show sc ip hotspot default-policy`, when set. */
  readonly defaultPolicy: string | null;
  readonly issues: readonly PolicyReadIssue[];
  /** False when `issues` is not empty: `apply` rejects with `UNSUPPORTED`. */
  readonly writable: boolean;
  readonly readAt: number;
  readonly configChecksum: string | null;
}

export type PolicyChange =
  | {
    readonly kind: 'create';
    readonly label: string;
    readonly multipath: boolean;
    readonly auto: boolean;
    readonly members: readonly PolicyMember[];
  }
  | {
    readonly kind: 'update';
    readonly id: string;
    readonly label?: string;
    readonly multipath?: boolean;
    readonly auto?: boolean;
    readonly members?: readonly PolicyMember[];
  }
  | {readonly kind: 'delete'; readonly id: string}
  | {readonly kind: 'bind-host'; readonly mac: string; readonly choice: PolicyChoice}
  | {readonly kind: 'bind-segment'; readonly segment: string; readonly choice: PolicyChoice};

export type PolicyChangeField = 'label' | 'multipath' | 'auto' | 'members' | 'exists' | 'choice';

/** A change, or a field of one, that the re-read does not show. */
export interface PolicyUnconfirmed {
  readonly change: number;
  readonly fields: readonly PolicyChangeField[];
}

export type PolicyApplyResult =
  /** The input was empty: nothing was sent, saved, or read. */
  | {readonly kind: 'unchanged'; readonly snapshot: PolicySnapshot | null}
  /** The host wrote, saved, and read again. */
  | {
    readonly kind: 'written';
    readonly snapshot: PolicySnapshot;
    /** Id the device got for each `create`, by change index. */
    readonly created: Readonly<Record<number, string>>;
    /** Empty when the re-read shows every change. */
    readonly unconfirmed: readonly PolicyUnconfirmed[];
  }
  /** The write and save succeeded, but the next read failed. */
  | {readonly kind: 'written-not-reread'; readonly snapshot: PolicySnapshot | null; readonly error: unknown};

export type PolicyIssueCode =
  | 'LABEL_EMPTY' // Trimmed label is empty.
  | 'LABEL_TOO_LONG' // Trimmed label exceeds maxLabelLength.
  | 'LABEL_TAKEN' // Another custom policy has the same trimmed label, case-insensitively.
  | 'TOO_MANY_POLICIES' // The change would exceed maxPolicies.
  | 'UNKNOWN_POLICY' // A policy id does not exist in this snapshot.
  | 'UNKNOWN_MEMBER' // A member is not in the known connection list.
  | 'DUPLICATE_MEMBER' // A change names a connection more than once.
  | 'CONFORM_NOT_ALLOWED' // A segment cannot follow another segment.
  | 'UNKNOWN_CHANGE'; // A change kind or key this host does not know.

export interface PolicyIssue {
  readonly change: number;
  readonly code: PolicyIssueCode;
  readonly field?: PolicyChangeField;
}

/** Later hosts may add codes, issue codes, and result kinds. Handle unknown values with a default branch. */
export type PolicyWriteErrorCode =
  | 'INVALID' // validate() found issues; nothing sent.
  | 'UNSUPPORTED' // Snapshot not writable; nothing sent.
  | 'REFUSED' // Device answered a write with an error; it may be partly applied.
  | 'NOT_SAVED' // Writes accepted, save refused; changes work now and are lost after restart.
  | 'NO_ANSWER'; // Transport failed after sending; state is unknown and a re-read was attempted.

export class PolicyWriteError extends Error {
  /** @internal */
  public static readonly [ERROR_BRAND] = 'PolicyWriteError';

  /** @internal */
  public static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  /** Failure category. */
  public readonly code: PolicyWriteErrorCode;
  /** Validation issues for `INVALID`; empty for other failures. */
  public readonly issues: readonly PolicyIssue[];
  /** Device failures by change index, or the save step. */
  public readonly failures: readonly {readonly change: number | 'save'; readonly message: string}[];
  /** Ids for create queries the device accepted before a later write or save failed. */
  public readonly created: Readonly<Record<number, string>>;
  /** The re-read snapshot, or the previous snapshot when re-reading failed. */
  public readonly snapshot: PolicySnapshot | null;
  /** Changes the re-read did not confirm. */
  public readonly unconfirmed: readonly PolicyUnconfirmed[];

  constructor(
    code: PolicyWriteErrorCode,
    message: string,
    details: {
      readonly issues?: readonly PolicyIssue[];
      readonly failures?: readonly {readonly change: number | 'save'; readonly message: string}[];
      readonly created?: Readonly<Record<number, string>>;
      readonly snapshot?: PolicySnapshot | null;
      readonly unconfirmed?: readonly PolicyUnconfirmed[];
    } = {},
    options?: ErrorOptions,
  ) {
    super(message, options);

    this.name = 'PolicyWriteError';
    this.code = code;
    this.issues = Object.freeze([...(details.issues ?? [])]);
    this.failures = Object.freeze(details.failures?.map((failure) => Object.freeze({...failure})) ?? []);
    this.created = Object.freeze({...details.created});
    this.snapshot = details.snapshot ?? null;
    this.unconfirmed = Object.freeze(
      details.unconfirmed?.map((value) =>
        Object.freeze({
          change: value.change,
          fields: Object.freeze([...value.fields]),
        })
      ) ?? [],
    );
  }
}

export interface PolicyApplyOptions {
  /** Stops waiting. A request already sent is not rolled back. */
  readonly signal?: AbortSignal;
}

export interface PluginPolicies {
  /** Last good typed snapshot, or null before the first read. */
  readonly snapshot: PolicySnapshot | null;
  /** Emits each good snapshot and completes when the plugin context ends. */
  readonly snapshot$: Observable<PolicySnapshot>;
  /**
   * Resolves with a fresh snapshot; a failed read rejects and keeps the previous one. A signal stops waiting, but an
   * already-sent read remains shared with other callers.
   */
  refresh(options?: {readonly signal?: AbortSignal}): Promise<PolicySnapshot>;
  /** Validates and serializes typed changes, then saves, re-reads, and reconciles them. */
  apply(changes: readonly PolicyChange[], options?: PolicyApplyOptions): Promise<PolicyApplyResult>;
  /** Saves the configuration only: the "Save again" after `NOT_SAVED`. */
  save(options?: PolicyApplyOptions): Promise<void>;
  /** Synchronously returns the same rule issues that make `apply()` reject with `INVALID`. */
  validate(changes: readonly PolicyChange[], snapshot: PolicySnapshot): readonly PolicyIssue[];
  /** Hosts and segments with an explicit binding to the policy. */
  usersOf(
    snapshot: PolicySnapshot,
    id: string,
  ): {readonly hosts: readonly string[]; readonly segments: readonly string[]};
  /** Effective choice of a host; `segment` comes from the caller's client data, null when unknown. */
  effectiveFor(
    snapshot: PolicySnapshot,
    mac: string,
    segment: string | null,
  ): {
    readonly choice: Exclude<PolicyChoice, {kind: 'conform'}> | {readonly kind: 'unknown'; readonly id: string};
    readonly inherited: boolean;
  };
  readonly limits: {readonly maxPolicies: number; readonly maxLabelLength: number};
}

/** Typed models of device settings, built by the host on RCI. `ctx.device.domain`. */
export interface PluginDomain {
  readonly policies: PluginPolicies;
}

/**
 * Returns a typed device service when the running host provides it. Call once at mount and show an "update mndw"
 * state when this returns `undefined`.
 */
export function domainService<K extends keyof PluginDomain>(
  ctx: PluginContext,
  service: K,
): PluginDomain[K] | undefined {
  const domain = (ctx.device as {readonly domain?: Partial<PluginDomain>}).domain;

  return domain?.[service];
}
