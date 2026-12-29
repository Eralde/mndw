import type {RciError, RciQuery} from '@rci-tools/core';
import type {Observable} from 'rxjs';
import {ERROR_BRAND, isBrandedInstance} from './error-brand.js';

// Plugin-facing types of `device.interfaces`. They hold raw device replies and RCI queries only, so the root entry
// never reaches `@rci-tools/interfaces`: a plugin that does not import `@mndw/sdk/interfaces` does not load it.

/** Raw device replies the host read for interfaces. Deeply frozen by the host. */
export interface InterfaceReplies {
  /** `show interface`: live state. */
  readonly show: Readonly<Record<string, unknown>>;
  /** `show sc interface`: the saved configuration. */
  readonly sc: Readonly<Record<string, unknown>>;
  /** `show sc interface ipoe`. `{}` outside router mode: the device has none there and the host does not ask. */
  readonly ipoe: Readonly<Record<string, unknown>>;
  /** `show sc interface ipvc`; DSL devices only (`null` otherwise). `{}` outside router mode, like `ipoe`. */
  readonly ipvc: Readonly<Record<string, unknown>> | null;
  /** `show system mode`, the `active` value. */
  readonly mode: string;
  /** Milliseconds on the host clock: when `show` (the live state) was read. */
  readonly readAt: number;
  /** Milliseconds on the host clock: when `sc`, `ipoe`, `ipvc` and `mode` were read. */
  readonly configReadAt: number;
  /** `checksum` of `show last-change` read with the configuration; null when the firmware has none. */
  readonly configChecksum: string | null;
}

/** What {@link PluginInterfaceSource.apply} resolves with when it did not reject. */
export type InterfaceApplyResult =
  /** The input was empty: nothing was sent, saved or read. */
  | {readonly kind: 'unchanged'; readonly replies: InterfaceReplies | null}
  /** The writes and the configuration save went through, and the replies were read again. */
  | {readonly kind: 'written'; readonly replies: InterfaceReplies}
  /**
   * The writes and the save went through, but reading the replies again failed. Do not repeat the write: show the
   * result as saved and call `refresh()` again.
   */
  | {readonly kind: 'written-not-reread'; readonly replies: InterfaceReplies | null; readonly error: unknown};

/** The device's answer to one failed query of an {@link PluginInterfaceSource.apply} request. */
export interface InterfaceWriteFailure {
  readonly query: RciQuery;
  /** Errors found in the reply, keyed by the path they were reported for. */
  readonly errors: Readonly<Record<string, RciError>>;
}

/**
 * Rejection of {@link PluginInterfaceSource.apply} when the device answered a write, or the configuration save, with
 * an error. The device may have applied part of the request; `replies` is the state read afterwards.
 */
export class InterfaceWriteError extends Error {
  /** @internal */
  public static readonly [ERROR_BRAND] = 'InterfaceWriteError';

  /** @internal */
  public static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  /** The failed queries, the save included. */
  public readonly errors: readonly InterfaceWriteFailure[];
  /** The replies read again after the request, or the previous ones when that read failed; null if there are none. */
  public readonly replies: InterfaceReplies | null;

  constructor(
    errors: readonly InterfaceWriteFailure[],
    replies: InterfaceReplies | null,
    options?: ErrorOptions,
  ) {
    const paths = errors.map((failure) => failure.query.path).join(', ');

    super(`Interface write failed: ${paths}`, options);

    this.name = 'InterfaceWriteError';
    this.errors = errors;
    this.replies = replies;
  }
}

export interface InterfaceRefreshOptions {
  /**
   * Accept the live state (`show interface`) when it was read at most this many milliseconds ago. The saved
   * configuration is not covered by it: the host re-reads it when the device's saved configuration changes.
   */
  readonly maxAgeMs?: number;
  /** Stops waiting. A read that is already sent is not cancelled for other callers. */
  readonly signal?: AbortSignal;
}

export interface InterfaceApplyOptions {
  /** Stops waiting. A request that is already sent is not rolled back. */
  readonly signal?: AbortSignal;
}

/** `ctx.device.interfaces`: the host's shared reads of interface state, and the one way to write interfaces. */
export interface PluginInterfaceSource {
  /** The last good replies; null before the first read. Keeps its value after the context ends. */
  readonly replies: InterfaceReplies | null;
  /** Emits the current replies once they exist and every newer set; never errors; completes when the context ends. */
  readonly replies$: Observable<InterfaceReplies>;
  /** Resolves with replies at least as fresh as `maxAgeMs` allows. A failed read rejects and keeps the last replies. */
  refresh(options?: InterfaceRefreshOptions): Promise<InterfaceReplies>;
  /**
   * Sends the queries, saves the configuration, and reads the replies again. Rejects with
   * {@link InterfaceWriteError} when the device reports an error. Empty input resolves `unchanged` without a request.
   */
  apply(queries: readonly RciQuery[], options?: InterfaceApplyOptions): Promise<InterfaceApplyResult>;
}
