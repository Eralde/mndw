import type {RciQuery, TaskResult} from '@rci-tools/core';
import {type Observable, from, mergeMap, of, throwError} from 'rxjs';
import type {PluginRciManager, PluginRciQueryOptions} from '../rci.js';
import {TestUnexpectedRequestError, assertNoUnexpectedRequests} from './unexpected-request.js';

/** What the router answers for a command: the response object, `undefined` (no answer), or an error to fail with. */
export type TestRciReply = object | undefined | Error;

/** A function of the query, e.g. to look at `query.data`. */
export type TestRciAnswerFunction = (query: RciQuery) => TestRciReply | Promise<TestRciReply>;

/** A static answer, or a function of the query. */
export type TestRciAnswer = TestRciReply | TestRciAnswerFunction;

/** One `execute()` or `queue()` call, with the queries exactly as the plugin passed them. */
export interface TestRciRequest {
  readonly method: 'execute' | 'queue';
  readonly query: RciQuery | readonly RciQuery[];
  readonly options?: PluginRciQueryOptions;
}

export interface TestRci {
  readonly execute: PluginRciManager['execute'];
  readonly queue: PluginRciManager['queue'];
  /** Not faked: throws. */
  readonly initBackgroundProcess: PluginRciManager['initBackgroundProcess'];
  /** Not faked: throws. */
  readonly queueBackgroundProcess: PluginRciManager['queueBackgroundProcess'];
  /** Every `execute()`/`queue()` call (and so every `query()`) in order. */
  readonly requests: readonly TestRciRequest[];
  /** The same queries flattened: a batch contributes one entry per query. */
  readonly queries: readonly RciQuery[];
  /** Queries whose `path` has no answer. */
  readonly unexpected: readonly TestUnexpectedRequestError[];
  /** Sets or replaces the answer for a command after the fake was created. */
  answer(path: string, answer: TestRciAnswer): void;
  /** Fails the test when a command had no answer, even if the plugin caught the error. */
  assertNoUnexpected(): void;
}

function isAnswerFunction(answer: TestRciAnswer | undefined): answer is TestRciAnswerFunction {
  return typeof answer === 'function';
}

function isPromise(value: unknown): value is Promise<unknown> {
  return typeof value === 'object' && value !== null && 'then' in value && typeof value.then === 'function';
}

/**
 * RCI manager fake for plugin tests: `answers` maps a command path (`'show.version'`) to its answer. `queue()`,
 * `execute()` and so `device.rci.query()` answer a batch with one result per query, in order. A command without an
 * answer fails with `TestUnexpectedRequestError` and is recorded; see {@link TestRci.assertNoUnexpected}.
 * Background processes are not faked and throw.
 *
 * ```ts
 * const rci = createTestRci({'show.version': {title: '5.0'}, 'show.clock': (query) => ({query})});
 * const fixture = createTestPluginContext({device: {rci}});
 * ```
 */
export function createTestRci(answers: Readonly<Record<string, TestRciAnswer>> = {}): TestRci {
  const table = new Map<string, TestRciAnswer>(Object.entries(answers));
  const requests: TestRciRequest[] = [];
  const queries: RciQuery[] = [];
  const unexpected: TestUnexpectedRequestError[] = [];

  const reply = (query: RciQuery): TestRciReply | Promise<TestRciReply> => {
    const entry = table.get(query.path);

    if (entry === undefined && !table.has(query.path)) {
      const known = [...table.keys()].map((path) => `"${path}"`).join(', ');
      const error = new TestUnexpectedRequestError(
        'rci',
        query.path,
        `test RCI: unexpected command "${query.path}"; answered commands: ${known === '' ? 'none' : known}`,
      );

      unexpected.push(error);

      return error;
    }

    if (!isAnswerFunction(entry)) {
      return entry;
    }

    // An answer function that throws fails the observable, as a failing request would.
    try {
      return entry(query);
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  };

  const send = (
    method: TestRciRequest['method'],
    query: RciQuery | readonly RciQuery[],
    options?: PluginRciQueryOptions,
  ): Observable<TaskResult> => {
    requests.push(options === undefined ? {method, query} : {method, query, options});

    const batch = Array.isArray(query);
    const list = (batch ? query : [query]) as readonly RciQuery[];

    queries.push(...list);

    const values = list.map(reply);
    const deliver = (resolved: readonly TestRciReply[]): Observable<TaskResult> => {
      const failure = resolved.find((value): value is Error => value instanceof Error);

      if (failure !== undefined) {
        return throwError(() => failure);
      }

      return of((batch ? [...resolved] : resolved[0]) as TaskResult);
    };

    return values.some(isPromise)
      ? from(Promise.all(values.map((value) => Promise.resolve(value)))).pipe(mergeMap(deliver))
      : deliver(values as TestRciReply[]);
  };

  const notFaked = (method: string): never => {
    throw new Error(`test device.rci.${method} not configured`);
  };

  return {
    execute: ((query: RciQuery | readonly RciQuery[], options?: PluginRciQueryOptions) => {
      return send('execute', query, options);
    }) as TestRci['execute'],
    queue: ((query: RciQuery | readonly RciQuery[], options?: PluginRciQueryOptions) => {
      return send('queue', query, options);
    }) as TestRci['queue'],
    initBackgroundProcess: () => notFaked('initBackgroundProcess'),
    queueBackgroundProcess: () => notFaked('queueBackgroundProcess'),
    requests,
    queries,
    unexpected,
    answer: (path, answer): void => {
      table.set(path, answer);
    },
    assertNoUnexpected: (): void => assertNoUnexpectedRequests('test RCI', unexpected),
  };
}
