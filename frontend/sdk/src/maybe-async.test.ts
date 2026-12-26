import {Observable, Subject, of} from 'rxjs';
import {describe, expect, it, vi} from 'vitest';
import {type MaybeAsync, type MaybeAsyncOutcome, resolveMaybeAsync} from './maybe-async.js';

interface Row {
  readonly name: string;
  readonly run: (teardown: () => void, controller: AbortController) => Promise<MaybeAsyncOutcome<number>>;
  readonly expected: MaybeAsyncOutcome<number>;
  readonly tornDown?: boolean;
}

const failure = new Error('failed');

function resolve(
  produce: () => MaybeAsync<number>,
  controller: AbortController,
): Promise<MaybeAsyncOutcome<number>> {
  return resolveMaybeAsync(produce, controller.signal);
}

const ROWS: readonly Row[] = [
  {
    name: 'a plain value',
    run: (_teardown, controller) => resolve(() => 1, controller),
    expected: {kind: 'value', value: 1},
  },
  {
    name: 'a resolved Promise',
    run: (_teardown, controller) => resolve(() => Promise.resolve(2), controller),
    expected: {kind: 'value', value: 2},
  },
  {
    name: 'a rejected Promise',
    run: (_teardown, controller) => resolve(() => Promise.reject(failure), controller),
    expected: {kind: 'error', error: failure},
  },
  {
    name: 'the first value of an Observable, then it unsubscribes',
    run: (teardown, controller) =>
      resolve(
        () =>
          new Observable<number>((subscriber) => {
            subscriber.next(3);
            subscriber.next(4);

            return teardown;
          }),
        controller,
      ),
    expected: {kind: 'value', value: 3},
    tornDown: true,
  },
  {
    name: 'an Observable that completes without a value',
    run: (teardown, controller) =>
      resolve(
        () =>
          new Observable<number>((subscriber) => {
            queueMicrotask(() => subscriber.complete());

            return teardown;
          }),
        controller,
      ),
    expected: {kind: 'empty'},
  },
  {
    name: 'an Observable that fails',
    run: (teardown, controller) =>
      resolve(
        () =>
          new Observable<number>((subscriber) => {
            queueMicrotask(() => subscriber.error(failure));

            return teardown;
          }),
        controller,
      ),
    expected: {kind: 'error', error: failure},
  },
  {
    name: 'a value emitted synchronously inside subscribe, then it unsubscribes',
    run: (teardown, controller) =>
      resolve(
        () =>
          new Observable<number>((subscriber) => {
            subscriber.next(5);

            return teardown;
          }),
        controller,
      ),
    expected: {kind: 'value', value: 5},
    tornDown: true,
  },
  {
    name: 'a function that throws',
    run: (_teardown, controller) =>
      resolve(
        () => {
          throw failure;
        },
        controller,
      ),
    expected: {kind: 'error', error: failure},
  },
  {
    name: 'an abort before the answer, and the late answer is ignored',
    run: async (teardown, controller) => {
      const late = new Subject<number>();
      const outcome = resolve(
        () =>
          new Observable<number>((subscriber) => {
            const subscription = late.subscribe(subscriber);

            return () => {
              teardown();
              subscription.unsubscribe();
            };
          }),
        controller,
      );

      controller.abort();
      late.next(6);

      return outcome;
    },
    expected: {kind: 'dropped'},
    tornDown: true,
  },
  {
    name: 'an abort while a Promise is pending, and the late resolve is ignored',
    run: async (_teardown, controller) => {
      let settle: (value: number) => void = () => undefined;
      const outcome = resolve(
        () =>
          new Promise<number>((done) => {
            settle = done;
          }),
        controller,
      );

      controller.abort();
      settle(7);

      return outcome;
    },
    expected: {kind: 'dropped'},
  },
];

describe('resolveMaybeAsync', () => {
  it.each(ROWS)('$name', async ({run, expected, tornDown}) => {
    const teardown = vi.fn();
    const controller = new AbortController();

    await expect(run(teardown, controller)).resolves.toEqual(expected);

    if (tornDown === true) {
      expect(teardown).toHaveBeenCalledTimes(1);
    }
  });

  it('does not call produce when the signal is already aborted', async () => {
    const produce = vi.fn(() => of(1));
    const controller = new AbortController();

    controller.abort();

    await expect(resolveMaybeAsync(produce, controller.signal)).resolves.toEqual({kind: 'dropped'});
    expect(produce).not.toHaveBeenCalled();
  });
});
