import type {RciQuery} from '@rci-tools/core';
import {type Observable, ReplaySubject, takeUntil} from 'rxjs';
import type {
  InterfaceApplyOptions,
  InterfaceApplyResult,
  InterfaceRefreshOptions,
  InterfaceReplies,
  PluginInterfaceSource,
} from '../interface-source.js';

/** What a test supplies for `device.interfaces`. */
export interface TestInterfacesOptions {
  /** The replies the source starts with. Omitted: nothing was read yet, and `refresh()` rejects until `setReplies()`. */
  replies?: InterfaceReplies;
  /**
   * Answers `apply()` for a non-empty request. Omitted: it rejects, like the other fakes for an undescribed request.
   * Call `setReplies()` inside it to play the re-read.
   */
  apply?: (queries: readonly RciQuery[]) => InterfaceApplyResult | Promise<InterfaceApplyResult>;
}

/** The fake behind `context.device.interfaces`, with the calls the plugin made. */
export interface TestInterfaces {
  /** The replies as the source holds them now. */
  readonly replies: InterfaceReplies | null;
  /** Makes these the current replies and emits them on `replies$`, as the host does after a read. */
  setReplies(replies: InterfaceReplies): void;
  /** Options of every `refresh()` call, in order. `maxAgeMs` is recorded; the fake always answers with the current replies. */
  readonly refreshCalls: readonly (InterfaceRefreshOptions | undefined)[];
  /** The queries of every `apply()` call with a non-empty request, in order. */
  readonly applyCalls: readonly (readonly RciQuery[])[];
}

export interface TestInterfaceRepliesInput {
  show: Record<string, unknown>;
  sc: Record<string, unknown>;
  ipoe?: Record<string, unknown>;
  ipvc?: Record<string, unknown> | null;
  /** Default `router`. */
  mode?: string;
  /** Default 0, so a test controls time itself. */
  readAt?: number;
  /** Default `readAt`. */
  configReadAt?: number;
  configChecksum?: string | null;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value;
  }

  for (const property of Object.values(value)) {
    deepFreeze(property);
  }

  return Object.freeze(value);
}

/**
 * Builds a reply set from the raw `show interface`, `show sc interface` and `show sc interface ipoe` answers. Like the
 * host's replies, the result is deeply frozen, so a plugin that changes them fails in the test too.
 */
export function createTestInterfaceReplies(input: TestInterfaceRepliesInput): InterfaceReplies {
  const readAt = input.readAt ?? 0;

  return deepFreeze({
    show: input.show,
    sc: input.sc,
    ipoe: input.ipoe ?? {},
    ipvc: input.ipvc ?? null,
    mode: input.mode ?? 'router',
    readAt,
    configReadAt: input.configReadAt ?? readAt,
    configChecksum: input.configChecksum ?? null,
  });
}

// The error a call fails with once the context or the call's own signal is aborted; undefined while neither is.
function abortError(...signals: readonly (AbortSignal | undefined)[]): Error | undefined {
  const aborted = signals.find((signal) => signal?.aborted === true);

  if (aborted === undefined) {
    return undefined;
  }

  return aborted.reason instanceof Error
    ? aborted.reason
    : new DOMException('The operation was aborted.', 'AbortError');
}

/** @internal Used by `createTestPluginContext`. */
export function createTestInterfaces(
  options: TestInterfacesOptions | undefined,
  signal: AbortSignal,
  ended: Observable<void>,
): {readonly source: PluginInterfaceSource; readonly fake: TestInterfaces} {
  const subject = new ReplaySubject<InterfaceReplies>(1);
  const refreshCalls: (InterfaceRefreshOptions | undefined)[] = [];
  const applyCalls: (readonly RciQuery[])[] = [];
  let replies: InterfaceReplies | null = options?.replies ?? null;

  if (replies !== null) {
    subject.next(replies);
  }

  const source: PluginInterfaceSource = Object.freeze({
    get replies(): InterfaceReplies | null {
      return replies;
    },
    replies$: subject.asObservable().pipe(takeUntil(ended)),
    refresh: (refreshOptions?: InterfaceRefreshOptions): Promise<InterfaceReplies> => {
      refreshCalls.push(refreshOptions);

      const error = abortError(signal, refreshOptions?.signal);

      if (error !== undefined) {
        return Promise.reject(error);
      }

      return replies === null
        ? Promise.reject(new Error('test device.interfaces has no replies; pass `replies` or call setReplies()'))
        : Promise.resolve(replies);
    },
    apply: async (
      queries: readonly RciQuery[],
      applyOptions?: InterfaceApplyOptions,
    ): Promise<InterfaceApplyResult> => {
      const error = abortError(signal, applyOptions?.signal);

      if (error !== undefined) {
        throw error;
      }

      if (queries.length === 0) {
        return {kind: 'unchanged', replies};
      }

      applyCalls.push(queries);

      if (options?.apply === undefined) {
        throw new Error('test device.interfaces.apply not configured');
      }

      return options.apply(queries);
    },
  });
  const fake: TestInterfaces = {
    get replies(): InterfaceReplies | null {
      return replies;
    },
    setReplies: (next): void => {
      replies = next;

      subject.next(next);
    },
    refreshCalls,
    applyCalls,
  };

  return {source, fake};
}
