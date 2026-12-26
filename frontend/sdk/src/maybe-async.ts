import type {Subscribable, Unsubscribable} from 'rxjs';

/**
 * What a plugin may return to the host from a function the host calls: the value itself, a Promise of it, or an
 * Observable whose first value is the answer. Use it only where `T` cannot itself be a Promise or an Observable.
 */
export type MaybeAsync<T> = T | PromiseLike<T> | Subscribable<T>;

/** What the host got from a `MaybeAsync` answer. `empty` is an Observable that completed without a value. */
export type MaybeAsyncOutcome<T> =
  | {readonly kind: 'value'; readonly value: T}
  | {readonly kind: 'empty'}
  | {readonly kind: 'error'; readonly error: unknown}
  | {readonly kind: 'dropped'};

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null
    && typeof (value as {then?: unknown}).then === 'function';
}

function isSubscribable(value: unknown): value is Subscribable<unknown> {
  return (typeof value === 'object' || typeof value === 'function') && value !== null
    && typeof (value as {subscribe?: unknown}).subscribe === 'function';
}

/**
 * Turns a plugin's answer into one outcome. The returned Promise never rejects.
 *
 * An Observable is unsubscribed after its first value, and when the signal aborts; whatever arrives after the
 * outcome is settled is ignored. `then` is checked before `subscribe`. Host and test fixture share it, so a plugin
 * test sees the same behavior as the host. It is not part of the public SDK surface.
 */
export function resolveMaybeAsync<T>(produce: () => MaybeAsync<T>, signal: AbortSignal): Promise<MaybeAsyncOutcome<T>> {
  if (signal.aborted) {
    return Promise.resolve({kind: 'dropped'});
  }

  return new Promise((resolve) => {
    let subscription: Unsubscribable | undefined;
    let settled = false;
    const listening = new AbortController();

    const settle = (outcome: MaybeAsyncOutcome<T>): void => {
      if (settled) {
        return;
      }

      settled = true;

      listening.abort();
      subscription?.unsubscribe();
      resolve(outcome);
    };

    signal.addEventListener('abort', () => settle({kind: 'dropped'}), {once: true, signal: listening.signal});

    try {
      const answer = produce();

      if (isPromiseLike(answer)) {
        answer.then(
          (value) => settle({kind: 'value', value}),
          (error: unknown) => settle({kind: 'error', error}),
        );
      } else if (isSubscribable(answer)) {
        const opened = answer.subscribe({
          next: (value) => settle({kind: 'value', value}),
          error: (error: unknown) => settle({kind: 'error', error}),
          complete: () => settle({kind: 'empty'}),
        });

        // An Observable may settle inside subscribe(), before `opened` exists.
        if (settled) {
          opened.unsubscribe();
        } else {
          subscription = opened;
        }
      } else {
        settle({kind: 'value', value: answer});
      }
    } catch (error) {
      settle({kind: 'error', error});
    }
  });
}
