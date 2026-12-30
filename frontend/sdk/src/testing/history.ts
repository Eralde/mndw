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
  /** Key ceiling of a keyed series. The daemon defaults this to 64. */
  readonly maxKeys?: number;
  /** The series' own step, the finest a query may ask for. Default `'1m'`. */
  readonly step?: '1m' | '5m';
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
  /** Device time used by the daemon's `step: 'auto'` retention rule. Past queries with no newer seeded bucket need this. */
  readonly nowMs?: number;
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
const RETENTION_MS: Readonly<Record<HistoryStep, number>> = {
  '1m': 2 * DAY_MS,
  '5m': 35 * DAY_MS,
  '1h': 100 * DAY_MS,
  '1d': 100 * DAY_MS,
};
const RETENTION_FILE_SLACK_MS: Readonly<Record<HistoryStep, number>> = {
  '1m': 6 * 60 * 60_000,
  '5m': DAY_MS,
  '1h': 7 * DAY_MS,
  '1d': 7 * DAY_MS,
};
const RETENTION_LABEL: Readonly<Record<HistoryStep, string>> = {
  '1m': '2-day',
  '5m': '35-day',
  '1h': '100-day',
  '1d': '100-day',
};
const AUTO_STEP_SLACK_MS = 10 * 60_000;
const DEFAULT_MAX_KEYS = 64;
const DEFAULT_HISTORY_LIMIT_BYTES = 16 * 1024 * 1024;
const KEY_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

const refused = (message: string): HistoryError => new HistoryError('REFUSED', message, {status: 400});

const effectiveNowMs = (
  series: TestHistoryGaugeSeries | TestHistoryCounterSeries,
  rows: readonly Row[],
  request: HistoryQueryOptions,
  nowMs: number | undefined,
): number => {
  if (nowMs !== undefined) {
    return Math.max(nowMs, request.to);
  }

  const own = series.step ?? '1m';
  const newestBucketEnd = rows.reduce(
    (newest, row) => {
      return Math.max(newest, row.timeMs + STEP_MS[row.step ?? own]);
    },
    request.to,
  );

  return Math.max(newestBucketEnd, request.to);
};

const chooseAutoStep = (
  series: TestHistoryGaugeSeries | TestHistoryCounterSeries,
  request: HistoryQueryOptions,
  fieldCount: number,
  nowMs: number,
): HistoryStep => {
  const own = series.step ?? '1m';
  const ownIndex = (['1m', '5m', '1h', '1d'] as const).indexOf(own);
  const candidates = (['1m', '5m', '1h', '1d'] as const).slice(ownIndex);
  const keyCount = request.keys?.length ?? (series.keyed === true ? series.maxKeys || DEFAULT_MAX_KEYS : 1);
  const availableAt = nowMs - request.from;
  const bucketCount = (step: HistoryStep): number => Math.ceil((request.to - request.from) / STEP_MS[step]);
  const fits = (step: HistoryStep): boolean => {
    return bucketCount(step) * keyCount * Math.max(1, fieldCount) <= MAX_RESPONSE_VALUES;
  };

  for (const step of candidates) {
    if (fits(step) && availableAt <= RETENTION_MS[step] + AUTO_STEP_SLACK_MS) {
      return step;
    }
  }

  let longest: HistoryStep | undefined;

  for (const step of candidates) {
    if (fits(step) && (longest === undefined || RETENTION_MS[step] > RETENTION_MS[longest])) {
      longest = step;
    }
  }

  return longest ?? '1d';
};

const ensureRowsMatchStep = (
  series: TestHistoryGaugeSeries | TestHistoryCounterSeries,
  rows: readonly Row[],
  step: HistoryStep,
  request: HistoryQueryOptions,
  fields: readonly string[],
  selectedKeys: readonly string[],
  nowMs: number,
  asked: HistoryStep | 'auto',
): void => {
  const own = series.step ?? '1m';
  const stepMs = STEP_MS[step];
  const relevantRows = rows.filter((row) => {
    const sourceStep = row.step ?? own;
    const rowKey = row.key ?? '';
    const inRange = step === '1d' ? row.timeMs + stepMs > request.from : row.timeMs >= request.from;

    return STEP_MS[sourceStep] < stepMs && row.timeMs < request.to && inRange
      && (selectedKeys.length === 0 || selectedKeys.includes(rowKey))
      && fields.some((field) => Object.hasOwn(row.values, field));
  });

  const targetFields = new Set<string>();

  for (const row of rows) {
    if ((row.step ?? own) !== step) {
      continue;
    }

    for (const field of fields) {
      if (Object.hasOwn(row.values, field)) {
        targetFields.add(`${row.key ?? ''}\0${row.timeMs}\0${field}`);
      }
    }
  }

  for (const row of relevantRows) {
    const sourceStep = row.step ?? own;
    const rowKey = row.key ?? '';
    const bucketStart = row.timeMs - row.timeMs % stepMs;
    const missingTargetField = fields.some((field) => {
      return Object.hasOwn(row.values, field) && !targetFields.has(`${rowKey}\0${bucketStart}\0${field}`);
    });

    if (!missingTargetField) {
      continue;
    }

    const choice = asked === 'auto' ? `auto chose ${step} using nowMs=${nowMs}; ` : '';

    throw refused(
      `${choice}the history fake cannot roll up ${sourceStep} buckets to ${step}; seed ${step} buckets for this query`,
    );
  }

  const tooOldRow = rows.find((row) => {
    const sourceStep = row.step ?? own;
    const inRange = row.timeMs < request.to
      && (step === '1d' ? row.timeMs + stepMs > request.from : row.timeMs >= request.from);

    return sourceStep === step && inRange && nowMs - row.timeMs > RETENTION_MS[step] + RETENTION_FILE_SLACK_MS[step]
      && (selectedKeys.length === 0 || selectedKeys.includes(row.key ?? ''))
      && fields.some((field) => Object.hasOwn(row.values, field));
  });

  if (tooOldRow !== undefined) {
    const choice = asked === 'auto' ? `auto chose ${step} using nowMs=${nowMs}; ` : '';

    throw refused(
      `${choice}seeded ${step} bucket is older than its ${RETENTION_LABEL[step]} retention at nowMs=${nowMs}; `
        + 'seed retained rows',
    );
  }
};

const rowsAtStep = (
  series: TestHistoryGaugeSeries | TestHistoryCounterSeries,
  rows: readonly Row[],
  step: HistoryStep,
  request: HistoryQueryOptions,
  selectedKeys: readonly string[],
): readonly Row[] => {
  const own = series.step ?? '1m';
  const stepMs = STEP_MS[step];

  return rows.filter((row) => {
    const inRange = step === '1d' ? row.timeMs + stepMs > request.from : row.timeMs >= request.from;

    return (row.step ?? own) === step && row.timeMs < request.to && inRange
      && (selectedKeys.length === 0 || selectedKeys.includes(row.key ?? ''));
  });
};

const assertStoreQueryFits = (
  series: TestHistoryGaugeSeries | TestHistoryCounterSeries,
  rows: readonly Row[],
  request: HistoryQueryOptions,
  step: HistoryStep,
  fields: readonly string[],
  selectedKeys: readonly string[],
  nowMs: number,
): void => {
  let keyCount = selectedKeys.length;

  if (keyCount === 0) {
    if (series.keyed !== true) {
      keyCount = 1;
    } else {
      const activeKeys = new Set(
        rows
          .filter((row) => row.timeMs >= nowMs - DAY_MS && row.timeMs <= nowMs)
          .map((row) => row.key ?? ''),
      );

      keyCount = activeKeys.size > 0 ? activeKeys.size : series.maxKeys || DEFAULT_MAX_KEYS;
    }
  }

  const bucketCount = Math.ceil((request.to - request.from) / STEP_MS[step]);
  const fieldCount = Math.max(1, fields.length);

  if (bucketCount > MAX_RESPONSE_VALUES || bucketCount * Math.max(1, keyCount) * fieldCount > MAX_RESPONSE_VALUES) {
    throw new HistoryError('TOO_LARGE', 'query range is too large', {status: 400});
  }
};

const queryTimes = (from: number, to: number, step: HistoryStep): number[] => {
  const stepMs = STEP_MS[step];
  const times: number[] = [];

  for (let at = from - from % stepMs; at < to; at += stepMs) {
    times.push(at);
  }

  if (times.length > MAX_RESPONSE_VALUES) {
    throw new HistoryError('TOO_LARGE', 'query range is too large', {status: 400});
  }

  return times;
};

const assertQueryFits = (rangeMs: number, step: HistoryStep, keyCount: number, fieldCount: number): void => {
  const bucketCount = Math.ceil(rangeMs / STEP_MS[step]);

  if (bucketCount > MAX_RESPONSE_VALUES || bucketCount * keyCount * Math.max(1, fieldCount) > MAX_RESPONSE_VALUES) {
    throw new HistoryError('TOO_LARGE', 'query range is too large', {status: 400});
  }
};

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
    const fields = selectedFields.length === 0 ? found.fields : selectedFields;
    const sourceRows = found.buckets ?? [] as readonly Row[];
    const nowMs = effectiveNowMs(found, sourceRows, request, options?.nowMs);
    const step = asked === 'auto' ? chooseAutoStep(found, request, found.fields.length, nowMs) : asked;

    if (STEP_MS[step] < STEP_MS[own]) {
      throw refused('step is finer than the series step');
    }

    assertStoreQueryFits(found, sourceRows, request, step, fields, selectedKeys, nowMs);
    ensureRowsMatchStep(found, sourceRows, step, request, fields, selectedKeys, nowMs, asked);

    // The daemon does not read a row that starts before `from`, except for `1d`, which it builds from hours.
    const rows = rowsAtStep(found, sourceRows, step, request, selectedKeys);
    const keyNames = [...new Set([...selectedKeys, ...rows.map((row) => row.key ?? '')])];

    if (found.keyed !== true && keyNames.length === 0) {
      keyNames.push('');
    }

    const keyCount = Math.max(1, keyNames.length);

    assertQueryFits(request.to - request.from, step, keyCount, fields.length);

    const times = queryTimes(request.from, request.to, step);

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
        mainArea: {usedBytes: 0, limitBytes: DEFAULT_HISTORY_LIMIT_BYTES},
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
