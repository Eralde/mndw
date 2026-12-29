import {
  HistoryError,
  type HistoryEventRecord,
  type HistoryEventsOptions,
  type HistoryEventsResult,
  type HistoryQueryOptions,
  type HistoryQueryResult,
  type HistoryStep,
  type HistoryStoreStatus,
  type PluginHistory,
  assertHistoryEventsOptions,
  assertHistoryQueryOptions,
  historyAbortError,
} from '../history-client.js';

/** How a series is seeded; the three kinds mirror the manifest's `history.series`. */
export type TestHistorySeries = TestHistoryGaugeSeries | TestHistoryCounterSeries | TestHistoryEventSeries;

interface TestHistorySeriesBase {
  /** Declared fields, in manifest order. */
  readonly fields: readonly string[];
  readonly keyed?: boolean;
  /** The series' own step, the finest a query may ask for. Default `'1m'`. */
  readonly step?: '1m' | '5m';
  /** What `step: 'auto'` answers with. The daemon picks by range; a test names it. Default: the series' own step. */
  readonly autoStep?: HistoryStep;
}

/** One gauge bucket: a number stands for one sample (`avg`, `min`, `max` and `last` equal it, `count` is 1). */
export interface TestGaugeBucket {
  /** Start of the bucket, in UTC milliseconds. It must be a multiple of the bucket's step. */
  readonly timeMs: number;
  /** The width of this bucket. Default: the series' step. A query answers with the buckets of its own step only. */
  readonly step?: HistoryStep;
  readonly key?: string;
  /** Per field; a field left out has no value in this bucket. */
  readonly values: Readonly<
    Record<
      string,
      number | {
        readonly avg: number;
        readonly min: number;
        readonly max: number;
        readonly last: number;
        readonly count: number;
      }
    >
  >;
}

/** One counter bucket: `values` holds what each field gained during the bucket. */
export interface TestCounterBucket {
  readonly timeMs: number;
  readonly step?: HistoryStep;
  readonly key?: string;
  readonly values: Readonly<Record<string, number>>;
  /** Samples in the bucket. Default 1. */
  readonly count?: number;
  /** A counter of this key was reset in the bucket. Default `false`. */
  readonly reset?: boolean;
}

export interface TestHistoryGaugeSeries extends TestHistorySeriesBase {
  readonly kind: 'gauge';
  readonly buckets?: readonly TestGaugeBucket[];
}

export interface TestHistoryCounterSeries extends TestHistorySeriesBase {
  readonly kind: 'counter';
  readonly buckets?: readonly TestCounterBucket[];
}

export interface TestHistoryEventSeries {
  readonly kind: 'event';
  /** Declared event types. */
  readonly types: readonly string[];
  readonly events?: readonly HistoryEventRecord[];
}

export interface TestHistoryOptions {
  /**
   * The declared series, with their data. No series at all models a plugin without `history` in its manifest: every
   * call rejects with `NOT_FOUND`, as the host does.
   */
  readonly series?: Readonly<Record<string, TestHistorySeries>>;
  /** What the answers report as `clock.anchored`. Default `true`. */
  readonly anchored?: boolean;
  /** Parts of the answer of `status()`. */
  readonly status?: Partial<Pick<HistoryStoreStatus, 'enabled' | 'mainArea' | 'dropped'>>;
}

export interface TestHistory {
  readonly source: PluginHistory;
  /** Opens or closes the store: while closed, every call rejects with `UNAVAILABLE`, as before the store is open. */
  setAvailable(available: boolean): void;
  /** Calls of `query()`, in order. */
  readonly queryCalls: readonly {readonly series: string; readonly options: HistoryQueryOptions}[];
  /** Calls of `events()`, in order. */
  readonly eventsCalls: readonly {readonly series: string; readonly options: HistoryEventsOptions}[];
  /** Number of `status()` calls. */
  readonly statusCalls: number;
}

// One answer of the daemon holds at most this many values (buckets x keys x fields).
const MAX_RESPONSE_VALUES = 200_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const STEP_MS: Readonly<Record<HistoryStep, number>> = {'1m': 60_000, '5m': 300_000, '1h': 3_600_000, '1d': DAY_MS};
const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

const refused = (message: string): HistoryError => new HistoryError('REFUSED', message, {status: 400});

const filterList = (items: readonly string[] | undefined): readonly string[] => {
  if (new Set(items).size !== (items?.length ?? 0)) {
    throw refused('duplicate filter');
  }

  return items ?? [];
};

type Row = TestGaugeBucket | TestCounterBucket;
type Cell = number | boolean | null;

// The arrays of one field, with nothing in them.
const blankCells = (kind: 'gauge' | 'counter', length: number): Record<string, Cell[]> => {
  const filled = (value: Cell): Cell[] => Array.from({length}, () => value);

  return kind === 'gauge'
    ? {avg: filled(Number.NaN), min: filled(Number.NaN), max: filled(Number.NaN), last: filled(Number.NaN),
      count: filled(0)}
    : {sum: filled(null), count: filled(0), reset: filled(false)};
};

// What one seeded row puts into the arrays of one field; nothing when the row has no value for it.
const cellsOf = (kind: 'gauge' | 'counter', row: Row, field: string): Record<string, Cell> | undefined => {
  const value = row.values[field];

  if (value === undefined) {
    return undefined;
  }

  if (kind === 'gauge') {
    return typeof value === 'number' ? {avg: value, min: value, max: value, last: value, count: 1} : value;
  }

  const counter = row as TestCounterBucket;

  return {sum: value as number, count: counter.count ?? 1, reset: counter.reset ?? false};
};

// A fixture that the daemon could never have produced is a mistake of the test, so it fails when it is made.
const checkSeeded = (series: Readonly<Record<string, TestHistorySeries>>): void => {
  for (const [id, entry] of Object.entries(series)) {
    if (entry.kind === 'event') {
      for (const event of entry.events ?? []) {
        if (!entry.types.includes(event.type)) {
          throw new Error(`TestHistory: "${id}" has an event of the undeclared type "${event.type}".`);
        }
      }

      continue;
    }

    for (const row of entry.buckets ?? []) {
      const step = row.step ?? entry.step ?? '1m';

      if (row.timeMs % STEP_MS[step] !== 0) {
        throw new Error(`TestHistory: a bucket of "${id}" starts at ${row.timeMs}, not on a ${step} boundary.`);
      }

      for (const field of Object.keys(row.values)) {
        if (!entry.fields.includes(field)) {
          throw new Error(`TestHistory: a bucket of "${id}" has the undeclared field "${field}".`);
        }
      }
    }
  }
};

/** @internal Used by `createTestPluginContext`. */
export function createTestHistory(options: TestHistoryOptions | undefined, signal: AbortSignal): TestHistory {
  const series = options?.series ?? {};
  const clock = {anchored: options?.anchored ?? true};
  const queryCalls: {series: string; options: HistoryQueryOptions}[] = [];
  const eventsCalls: {series: string; options: HistoryEventsOptions}[] = [];
  let statusCalls = 0;
  let available = true;

  checkSeeded(series);

  const declared = (id: string): TestHistorySeries => {
    const found = Object.hasOwn(series, id) ? series[id] : undefined;

    if (found === undefined) {
      throw refused('series is not declared');
    }

    return found;
  };
  const query = (id: string, request: HistoryQueryOptions): HistoryQueryResult => {
    const found = declared(id);
    const selectedKeys = filterList(request.keys);
    const selectedFields = filterList(request.fields);

    if (found.kind === 'event') {
      throw refused('event series require the events route');
    }

    if (selectedKeys.length > 0 && found.keyed !== true) {
      throw refused('unkeyed series does not accept keys');
    }

    if (
      selectedKeys.some((key) => !KEY_PATTERN.test(key)) || selectedFields.some((name) => !found.fields.includes(name))
    ) {
      throw refused('key or field is not declared');
    }

    const own = found.step ?? '1m';
    const asked = request.step ?? 'auto';
    const step = asked === 'auto' ? found.autoStep ?? own : asked;

    if (STEP_MS[step] < STEP_MS[own]) {
      throw refused('step is finer than the series step');
    }

    const stepMs = STEP_MS[step];
    const fields = selectedFields.length === 0 ? found.fields : selectedFields;
    // The daemon does not read a row that starts before `from`, except for `1d`, which it builds from hours.
    const rows = (found.buckets ?? [] as readonly Row[]).filter((row) => {
      const inRange = step === '1d' ? row.timeMs + stepMs > request.from : row.timeMs >= request.from;

      return (row.step ?? own) === step && inRange
        && (selectedKeys.length === 0 || selectedKeys.includes(row.key ?? ''));
    });
    const keyNames = [...new Set([...selectedKeys, ...rows.map((row) => row.key ?? '')])];

    if (found.keyed !== true && keyNames.length === 0) {
      keyNames.push('');
    }

    if (
      Math.ceil((request.to - request.from) / stepMs) * Math.max(1, keyNames.length) * fields.length
        > MAX_RESPONSE_VALUES
    ) {
      throw new HistoryError('TOO_LARGE', 'query range is too large', {status: 400});
    }

    const times: number[] = [];

    for (let at = request.from - request.from % stepMs; at < request.to; at += stepMs) {
      times.push(at);
    }

    const keys: Record<string, Record<string, Record<string, Cell[]>>> = {};

    for (const key of keyNames) {
      keys[key] = Object.fromEntries(fields.map((field) => [field, blankCells(found.kind, times.length)]));
    }

    for (const row of rows) {
      const index = times.indexOf(row.timeMs);

      for (const field of fields) {
        for (const [name, cell] of Object.entries(cellsOf(found.kind, row, field) ?? {})) {
          const target = keys[row.key ?? '']?.[field]?.[name];

          if (target !== undefined && index !== -1) {
            target[index] = cell;
          }
        }
      }
    }

    return {series: id, kind: found.kind, step, fromMs: request.from, toMs: request.to, fields: [...fields], times,
      keys, clock} as unknown as HistoryQueryResult;
  };
  const events = (id: string, request: HistoryEventsOptions): HistoryEventsResult => {
    const found = declared(id);
    const types = filterList(request.types);

    if (found.kind !== 'event') {
      throw refused('events require an event series');
    }

    if (types.some((type) => !found.types.includes(type))) {
      throw refused('event type is not declared');
    }

    const matching = (found.events ?? [])
      .filter((event) => event.timeMs >= request.from && event.timeMs < request.to)
      .filter((event) => types.length === 0 || types.includes(event.type))
      // As the daemon orders them: newest first, and by type within one millisecond.
      .sort((left, right) => right.timeMs - left.timeMs || left.type.localeCompare(right.type, 'en'));

    return {series: id, fromMs: request.from, toMs: request.to, events: matching.slice(0, request.limit ?? 1000),
      clock};
  };
  // The order of the real client: the arguments, then the end of the plugin or of the call, then what the daemon says.
  const answer = async <T>(callSignal: AbortSignal | undefined, check: () => void, produce: () => T): Promise<T> => {
    check();

    if (signal.aborted || callSignal?.aborted === true) {
      throw historyAbortError();
    }

    if (Object.keys(series).length === 0) {
      throw new HistoryError('NOT_FOUND', 'The plugin declares no history, or is not installed.', {status: 404});
    }

    if (!available) {
      throw new HistoryError('UNAVAILABLE', 'History is unavailable.', {status: 503});
    }

    return await Promise.resolve(produce());
  };
  const source: PluginHistory = {
    query: async (id, request) => {
      queryCalls.push({series: id, options: request});

      return await answer(request.signal, () => assertHistoryQueryOptions(id, request), () => query(id, request));
    },
    events: async (id, request) => {
      eventsCalls.push({series: id, options: request});

      return await answer(request.signal, () => assertHistoryEventsOptions(id, request), () => events(id, request));
    },
    status: async (request) => {
      statusCalls += 1;

      const current: HistoryStoreStatus = {
        enabled: true,
        clock,
        mainArea: {usedBytes: 0},
        dropped: {samples: 0, keys: 0, events: 0, unplaced: 0},
        ...options?.status,
      };

      return await answer(request?.signal, () => undefined, () => current);
    },
  };

  return {
    source: Object.freeze(source),
    setAvailable: (next) => {
      available = next;
    },
    queryCalls,
    eventsCalls,
    get statusCalls() {
      return statusCalls;
    },
  };
}
