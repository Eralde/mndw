import {EMPTY, Observable, of, throwError} from 'rxjs';
import {describe, expect, it, vi} from 'vitest';
import {createPluginLifetime} from '../../runtime/plugin-lifetime.js';
import {WriteTurns, contextCalls, firstAnswer, hostFacade, valueUntilEnd} from './host-calls.js';

describe('host facade', () => {
  it('keeps the host facade frozen, prototype-free, and with frozen property descriptors', () => {
    const read = vi.fn(() => 'current');
    const facade = hostFacade({
      value: 1,
      get current() {
        return read();
      },
      method: () => 'answer',
    });
    const descriptors = Object.getOwnPropertyDescriptors(facade);

    expect(Object.getPrototypeOf(facade)).toBeNull();
    expect(Object.isFrozen(facade)).toBe(true);
    expect(Object.keys(facade)).toEqual(['value', 'current', 'method']);
    expect(descriptors.value).toMatchObject({value: 1, enumerable: true, writable: false, configurable: false});
    expect(descriptors.current).toMatchObject({enumerable: true, configurable: false, get: expect.any(Function)});
    expect(descriptors.method).toMatchObject({enumerable: true, writable: false, configurable: false});
    expect(facade.current).toBe('current');
    expect(read).toHaveBeenCalledOnce();
  });
});

describe('context calls and end values', () => {
  it('joins plugin and caller cancellation, and rejects calls after context end', async () => {
    const lifetime = createPluginLifetime();
    const context = new AbortController();
    const caller = new AbortController();
    const call = contextCalls(lifetime, context.signal);
    const operation = vi.fn((signal?: AbortSignal): Promise<void> => {
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted.', 'AbortError')), {once: true});
      });
    });
    const pending = call({signal: caller.signal}, operation);
    const joined = operation.mock.calls[0]?.[0];

    expect(joined).toBeInstanceOf(AbortSignal);

    caller.abort();

    await expect(pending).rejects.toMatchObject({name: 'AbortError'});

    lifetime.end();

    await expect(call(undefined, operation)).rejects.toMatchObject({name: 'AbortError'});
    expect(operation).toHaveBeenCalledOnce();
  });

  it('captures its value before later listeners handle context end', () => {
    const lifetime = createPluginLifetime();
    let current = 'before';
    const value = valueUntilEnd(lifetime, () => current);

    expect(value()).toBe('before');

    current = 'at end';

    lifetime.ended$.subscribe(() => {
      current = 'after end';
    });
    lifetime.end();

    expect(value()).toBe('at end');
  });
});

describe('first RCI answers', () => {
  it('does not subscribe to a request when its session already ended', async () => {
    const session = new AbortController();
    const subscribe = vi.fn();
    const request = new Observable<number>(() => {
      subscribe();
    });

    session.abort();

    await expect(firstAnswer(
      request,
      session.signal,
      {
        onEmpty: () => new Error('No response.'),
        onError: (error: unknown) => error instanceof Error ? error : new Error('Request failed.', {cause: error}),
      },
    )).rejects.toMatchObject({name: 'AbortError'});
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('maps an empty or failed RCI result through the provided errors', async () => {
    const signal = new AbortController().signal;
    const emptyError = new Error('No response.');
    const sourceError = new Error('Read failed.');
    const mappedError = new Error('Request failed.', {cause: sourceError});
    const handlers = {
      onEmpty: () => emptyError,
      onError: () => mappedError,
    };

    await expect(firstAnswer(
      new Observable<never>((subscriber) => subscriber.complete()),
      signal,
      handlers,
    ))
      .rejects.toBe(emptyError);
    await expect(firstAnswer(
      new Observable<never>((subscriber) => subscriber.error(sourceError)),
      signal,
      handlers,
    ))
      .rejects.toBe(mappedError);
  });

  it('removes its abort listener after an answer, an error, and an empty end', async () => {
    const cases = [
      {
        source: of(1),
        expectResult: (pending: Promise<number>) => expect(pending).resolves.toBe(1),
      },
      {
        source: throwError(() => new Error('Read failed.')),
        expectResult: (pending: Promise<number>) => expect(pending).rejects.toThrow('Read failed.'),
      },
      {
        source: EMPTY,
        expectResult: (pending: Promise<number>) => expect(pending).rejects.toThrow('No response.'),
      },
    ];

    for (const testCase of cases) {
      const add = vi.fn();
      const remove = vi.fn();
      const signal = {aborted: false, addEventListener: add, removeEventListener: remove} as unknown as AbortSignal;
      const pending = firstAnswer(
        testCase.source,
        signal,
        {
          onEmpty: () => new Error('No response.'),
          onError: (error: unknown) => error instanceof Error ? error : new Error('Request failed.', {cause: error}),
        },
      );

      await testCase.expectResult(pending);

      expect(add).toHaveBeenCalledOnce();
      expect(remove).toHaveBeenCalledOnce();
    }
  });

  it('unsubscribes a queued RCI request when its session ends', async () => {
    const session = new AbortController();
    const unsubscribe = vi.fn();
    const request = new Observable<number>(() => unsubscribe);
    const pending = firstAnswer(
      request,
      session.signal,
      {
        onEmpty: () => new Error('No response.'),
        onError: (error: unknown) => error instanceof Error ? error : new Error('Request failed.', {cause: error}),
      },
    );

    session.abort();

    await expect(pending).rejects.toMatchObject({name: 'AbortError'});
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});

describe('write turns', () => {
  it('keeps client and policy write queues independent', async () => {
    const clients = new WriteTurns();
    const policies = new WriteTurns();
    let releaseClient: (() => void) | undefined;
    let markClientStarted: (() => void) | undefined;
    const clientStarted = new Promise<void>((resolve) => {
      markClientStarted = resolve;
    });
    const clientGate = new Promise<void>((resolve) => {
      releaseClient = resolve;
    });
    const blockedClient = clients.run(
      () => {
        markClientStarted?.();

        return clientGate;
      },
      new AbortController().signal,
      undefined,
    );

    await clientStarted;

    const policyStarted = vi.fn();
    const policy = policies.run(
      () => {
        policyStarted();

        return Promise.resolve();
      },
      new AbortController().signal,
      undefined,
    );

    await Promise.resolve();

    const startedBeforeClientFinished = policyStarted.mock.calls.length;

    releaseClient?.();
    await Promise.all([blockedClient, policy]);

    expect(startedBeforeClientFinished).toBe(1);
  });

  it('does not start a write aborted while waiting for its turn', async () => {
    const turns = new WriteTurns();
    let releaseFirst: (() => void) | undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstStarted = vi.fn();
    const first = turns.run(
      () => {
        firstStarted();

        return firstGate;
      },
      new AbortController().signal,
      undefined,
    );
    const signal = new AbortController();
    const secondStarted = vi.fn();
    const second = turns.run(
      () => {
        secondStarted();

        return Promise.resolve();
      },
      new AbortController().signal,
      signal.signal,
    );
    const barrier = turns.run(() => Promise.resolve(), new AbortController().signal, undefined);

    await vi.waitFor(() => expect(firstStarted).toHaveBeenCalledOnce());

    signal.abort();

    await expect(second).rejects.toMatchObject({name: 'AbortError'});

    releaseFirst?.();
    await Promise.all([first, barrier]);

    expect(secondStarted).not.toHaveBeenCalled();
  });
});

describe('failed write cleanup', () => {
  it('handles failed and caller-aborted write results without unhandled rejections', async () => {
    const turns = new WriteTurns();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown): void => {
      unhandled.push(reason);
    };
    let rejectWrite: ((error: unknown) => void) | undefined;
    const signal = new AbortController();

    process.on('unhandledRejection', listener);

    try {
      const pending = turns.run(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectWrite = reject;
          }),
        new AbortController().signal,
        signal.signal,
      );
      const handled = pending.catch(() => undefined);

      await vi.waitFor(() => expect(rejectWrite).toBeTypeOf('function'));

      signal.abort();
      await handled;
      rejectWrite?.(new Error('late write failure'));

      void turns.run(
        () => Promise.reject(new Error('write failed')),
        new AbortController().signal,
        undefined,
      );

      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      process.off('unhandledRejection', listener);
    }

    expect(unhandled).toEqual([]);
  });
});
