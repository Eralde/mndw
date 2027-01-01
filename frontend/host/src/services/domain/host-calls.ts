import {type Observable, Subscription} from 'rxjs';
import type {PluginLifetime} from '../../runtime/plugin-lifetime.js';
import {abortError, withContextSignal, withSignal} from './policies/policies-utils.js';

/** A frozen object without a prototype, as plugins get it. Getters of `members` stay getters. */
export function hostFacade<T extends object>(members: T): T {
  return Object.freeze(Object.create(null, Object.getOwnPropertyDescriptors(members)) as T);
}

export type ContextCall = <T>(
  options: {readonly signal?: AbortSignal} | undefined,
  operation: (signal: AbortSignal | undefined) => Promise<T>,
) => Promise<T>;

/** Runs the calls of one plugin context: each ends with the context or the caller's signal; none starts after the end. */
export function contextCalls(lifetime: PluginLifetime, signal: AbortSignal): ContextCall {
  return (options, operation) =>
    lifetime.ended || signal.aborted
      ? Promise.reject(abortError())
      : withContextSignal(signal, options?.signal, operation);
}

/**
 * The value of `read` while the context lives, then the one it had at the end. Create this before any other end
 * listener, or that listener can read `undefined`.
 */
export function valueUntilEnd<T>(lifetime: PluginLifetime, read: () => T): () => T {
  let last: T | undefined;

  lifetime.ended$.subscribe(() => {
    last = read();
  });

  return () => lifetime.ended ? last as T : read();
}

interface FirstAnswerHandlers {
  readonly onError: (error: unknown) => Error;
  readonly onEmpty: () => Error;
}

/** Takes the first answer from an RCI request and unsubscribes it when the session ends. */
export function firstAnswer<T>(source: Observable<T>, signal: AbortSignal, handlers: FirstAnswerHandlers): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());

      return;
    }

    const subscription = new Subscription();
    const cancel = (): void => {
      subscription.unsubscribe();
      reject(abortError());
    };

    signal.addEventListener('abort', cancel, {once: true});
    subscription.add(() => signal.removeEventListener('abort', cancel));
    subscription.add(
      source.subscribe({
        next: (value) => {
          resolve(value);
          subscription.unsubscribe();
        },
        error: (error: unknown) => {
          reject(handlers.onError(error));
          subscription.unsubscribe();
        },
        complete: () => {
          reject(handlers.onEmpty());

          subscription.unsubscribe();
        },
      }),
    );
  });
}

const noop = (): void => undefined;

/** Lets one write run at a time, for every plugin. A call aborted while it waits never starts. */
export class WriteTurns {
  private tail: Promise<void> = Promise.resolve();

  public run<T>(work: () => Promise<T>, session: AbortSignal, signal: AbortSignal | undefined): Promise<T> {
    if (signal?.aborted === true || session.aborted) {
      return Promise.reject(abortError());
    }

    const result = this.tail.then(() => {
      if (signal?.aborted === true || session.aborted) {
        throw abortError();
      }

      return work();
    });

    this.tail = result.then(noop, noop);

    return withSignal(result, signal);
  }
}
