import {ERROR_BRAND, isBrandedInstance} from './error-brand.js';

/** Bucket width of a history query. */
export type HistoryStep = '1m' | '5m' | '1h' | '1d';

/** Options of {@link PluginHistory.query}. */
export interface HistoryQueryOptions {
  /** Start of the range, in UTC milliseconds since 1970: what `Date.now()` returns, not seconds. */
  readonly from: number;
  /** End of the range, in UTC milliseconds. It must be after `from`. */
  readonly to: number;
  /**
   * The width of one bucket. The default `'auto'` lets mndw pick the finest step whose answer stays within the size
   * limit of a query and whose rows are kept long enough to reach back to `from` (1 minute rows are kept for 2 days,
   * 5 minute rows for 35 days, hourly and daily rows for 100 days). The answer's `step` says which one it was.
   */
  readonly step?: HistoryStep | 'auto';
  /** Keyed series only: the keys to return. Default: every key that has data. */
  readonly keys?: readonly string[];
  /** The fields to return. Default: every declared field. */
  readonly fields?: readonly string[];
  readonly signal?: AbortSignal;
}

/** Options of {@link PluginHistory.events}. */
export interface HistoryEventsOptions {
  /** Start of the range, in UTC milliseconds. */
  readonly from: number;
  /** End of the range, in UTC milliseconds. It must be after `from`. */
  readonly to: number;
  /** Return only these declared event types. Default: all. */
  readonly types?: readonly string[];
  /** Most events to return, 1 to 1000. Default 1000. */
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

/** The state of the device clock when the answer was made. */
export interface HistoryClock {
  /**
   * `false`: the device clock is not set yet. Rows are written only after it is set, so what was recorded since the
   * start of the device is missing from this answer; the times of the rows that are there are right.
   */
  readonly anchored: boolean;
}

interface HistoryQueryBase {
  readonly series: string;
  /** The step of the answer: the one you asked for, or the one `'auto'` picked. */
  readonly step: HistoryStep;
  readonly fromMs: number;
  readonly toMs: number;
  readonly fields: readonly string[];
  /**
   * The start of each bucket, in UTC milliseconds, aligned to `step`. The first one can start before `from`, and it
   * holds only what was recorded from `from` on: for `1m`, `5m` and `1h` it is empty when `from` is not on a bucket
   * start, so a chart over `Date.now() - week` starts with one empty bucket. `1d` buckets are UTC days.
   */
  readonly times: readonly number[];
  readonly clock: HistoryClock;
}

/** The values of one gauge field. Every array has one entry per entry of `times`. */
export interface HistoryGaugeBuckets {
  /** Mean of the samples in the bucket; `NaN` when the bucket has no data. */
  readonly avg: readonly number[];
  /** Smallest sample; `NaN` when the bucket has no data. */
  readonly min: readonly number[];
  /** Largest sample; `NaN` when the bucket has no data. */
  readonly max: readonly number[];
  /** The latest sample; `NaN` when the bucket has no data. */
  readonly last: readonly number[];
  /**
   * Number of samples behind the other arrays; `0` when the bucket has no data. Buckets hold different numbers of
   * samples: weight `avg` by `count` when you add buckets up.
   */
  readonly count: readonly number[];
}

/** The values of one counter field. Every array has one entry per entry of `times`. */
export interface HistoryCounterBuckets {
  /** What the counter gained during the bucket; `null` when the bucket has no data. */
  readonly sum: readonly (number | null)[];
  /** Number of samples of this key in the bucket (the same for every field); `0` when the bucket has no data. */
  readonly count: readonly number[];
  /**
   * `true`: a counter of this key was reset in the bucket (the flag is one per key and bucket, not per field). `sum`
   * holds what was counted before and after the reset; what was counted between the last sample and the reset is
   * missing.
   */
  readonly reset: readonly boolean[];
}

/** The answer for a gauge series. */
export interface HistoryGaugeResult extends HistoryQueryBase {
  readonly kind: 'gauge';
  /** Key, then field. A series that is not keyed has the one key `''`. */
  readonly keys: Readonly<Record<string, Readonly<Record<string, HistoryGaugeBuckets>>>>;
}

/** The answer for a counter series. */
export interface HistoryCounterResult extends HistoryQueryBase {
  readonly kind: 'counter';
  /** Key, then field. A series that is not keyed has the one key `''`. */
  readonly keys: Readonly<Record<string, Readonly<Record<string, HistoryCounterBuckets>>>>;
}

/** The answer of {@link PluginHistory.query}. Check `kind` to tell a gauge from a counter. */
export type HistoryQueryResult = HistoryGaugeResult | HistoryCounterResult;

/** One recorded event. */
export interface HistoryEventRecord {
  /** When it happened, in UTC milliseconds. */
  readonly timeMs: number;
  readonly type: string;
  readonly key?: string;
  readonly value?: number;
}

/** The answer of {@link PluginHistory.events}. */
export interface HistoryEventsResult {
  readonly series: string;
  readonly fromMs: number;
  readonly toMs: number;
  /** Newest first. */
  readonly events: readonly HistoryEventRecord[];
  readonly clock: HistoryClock;
}

/** What the store says about the plugin's history. */
export interface HistoryStoreStatus {
  /** `false`: the plugin's backend may not write now (the plugin is off or background telemetry is off). Reads work. */
  readonly enabled: boolean;
  readonly clock: HistoryClock;
  readonly mainArea: {
    /** Bytes this plugin's history uses on the device. */
    readonly usedBytes: number;
    /** The shared byte limit for the history store. */
    readonly limitBytes: number;
  };
  /** What the store had to throw away since it started, for this plugin. */
  readonly dropped: {
    /** Samples that were refused or lost: the store was down or full, or they did not match the declaration. */
    readonly samples: number;
    /** Samples of keys beyond the series' `maxKeys`. */
    readonly keys: number;
    /** Events that were refused, lost, or removed to make room. */
    readonly events: number;
    /** Events recorded before the clock was set that a restart made impossible to place in time. */
    readonly unplaced: number;
  };
}

/**
 * Reads the history that the plugin's backend recorded in the series its manifest declares. A plugin reads only its
 * own history.
 */
export interface PluginHistory {
  /** Buckets of a gauge or counter series. */
  query(series: string, options: HistoryQueryOptions): Promise<HistoryQueryResult>;
  /** Events of an event series, newest first. */
  events(series: string, options: HistoryEventsOptions): Promise<HistoryEventsResult>;
  /** The state of the store for this plugin. */
  status(options?: {readonly signal?: AbortSignal}): Promise<HistoryStoreStatus>;
}

/**
 * Why a history call was rejected.
 *
 * - `INVALID`: the arguments are wrong (for example a time that is not a whole number of milliseconds). Nothing was sent.
 * - `REFUSED`: mndw refused the request: a series, field, key or event type the manifest does not declare, or an event
 *   call on a gauge. A mistake in the plugin; `message` says which.
 * - `TOO_LARGE`: the range holds more values than one answer can (buckets x keys x fields, at most 200,000). Ask for a
 *   coarser `step`, fewer `keys` or `fields`, or a shorter range, and add the answers up.
 * - `NOT_FOUND`: the plugin declares no history in its manifest, or is not installed.
 * - `UNAVAILABLE`: the store is not open yet or is down, there was no answer, or mndw failed. Try again later.
 * - `SESSION_ENDED`: the login ended.
 * - `SHAPE`: the answer is not one this SDK understands.
 */
export type HistoryErrorCode =
  | 'INVALID'
  | 'REFUSED'
  | 'TOO_LARGE'
  | 'NOT_FOUND'
  | 'UNAVAILABLE'
  | 'SESSION_ENDED'
  | 'SHAPE';

/** Rejection of a {@link PluginHistory} call. Check `code` to tell the reasons apart. */
export class HistoryError extends Error {
  /** @internal */
  public static readonly [ERROR_BRAND] = 'HistoryError';

  /** @internal */
  public static override [Symbol.hasInstance](value: unknown): boolean {
    return isBrandedInstance(this, value);
  }

  public readonly code: HistoryErrorCode;
  /** The HTTP status, when mndw answered. */
  public readonly status: number | undefined;

  constructor(code: HistoryErrorCode, message: string, options?: ErrorOptions & {readonly status?: number}) {
    super(message, options);

    this.name = 'HistoryError';
    this.code = code;
    this.status = options?.status;
  }
}

/** @internal The same calls with the plugin's id in front; the host binds the id and the lifetime. */
export interface HistoryClient {
  query(pluginId: string, series: string, options: HistoryQueryOptions): Promise<HistoryQueryResult>;
  events(pluginId: string, series: string, options: HistoryEventsOptions): Promise<HistoryEventsResult>;
  status(pluginId: string, options?: {readonly signal?: AbortSignal}): Promise<HistoryStoreStatus>;
}

const STEPS: readonly string[] = ['1m', '5m', '1h', '1d'];
const RANGE_TOO_LARGE_CODE = 'HISTORY_RANGE_TOO_LARGE';
const MIN_PLAUSIBLE_MS = 100_000_000_000;
// The id of a series in the manifest (`history.series[].id`).
const SERIES_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
};

const bad = (message: string): HistoryError => new HistoryError('SHAPE', `History answer: ${message}.`);

const whole = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw bad(`${what} must be a whole number`);
  }

  return value;
};

const finite = (value: unknown, what: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw bad(`${what} must be a finite number`);
  }

  return value;
};

const text = (value: unknown, what: string): string => {
  if (typeof value !== 'string') {
    throw bad(`${what} must be text`);
  }

  return value;
};

const objectOf = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw bad(`${what} must be an object`);
  }

  return value;
};

const arrayOf = (value: unknown, what: string, length?: number): unknown[] => {
  if (!Array.isArray(value) || (length !== undefined && value.length !== length)) {
    throw bad(length === undefined ? `${what} must be a list` : `${what} must have ${length} entries`);
  }

  return value as unknown[];
};

const decodeClock = (value: unknown): HistoryClock => {
  const clock = objectOf(value, 'clock');

  if (typeof clock.anchored !== 'boolean') {
    throw bad('clock.anchored must be true or false');
  }

  return {anchored: clock.anchored};
};

const decodeStep = (value: unknown): HistoryStep => {
  if (typeof value !== 'string' || !STEPS.includes(value)) {
    throw bad('step is not one this SDK knows');
  }

  return value as HistoryStep;
};

const numbersOrNaN = (value: unknown, what: string, length: number): number[] => {
  return arrayOf(value, what, length).map((item) => item === null ? Number.NaN : finite(item, what));
};

const countsOrZero = (value: unknown, what: string, length: number): number[] => {
  return arrayOf(value, what, length).map((item) => item === null ? 0 : whole(item, what));
};

const decodeGaugeBuckets = (value: unknown, where: string, length: number): HistoryGaugeBuckets => {
  const buckets = objectOf(value, where);

  return {
    avg: numbersOrNaN(buckets.avg, `${where}.avg`, length),
    min: numbersOrNaN(buckets.min, `${where}.min`, length),
    max: numbersOrNaN(buckets.max, `${where}.max`, length),
    last: numbersOrNaN(buckets.last, `${where}.last`, length),
    count: countsOrZero(buckets.count, `${where}.count`, length),
  };
};

const decodeCounterBuckets = (value: unknown, where: string, length: number): HistoryCounterBuckets => {
  const buckets = objectOf(value, where);

  return {
    sum: arrayOf(buckets.sum, `${where}.sum`, length).map((item) =>
      item === null ? null : finite(item, `${where}.sum`)
    ),
    count: countsOrZero(buckets.count, `${where}.count`, length),
    reset: arrayOf(buckets.reset, `${where}.reset`, length).map((item) => {
      if (item !== null && typeof item !== 'boolean') {
        throw bad(`${where}.reset must be true, false or null`);
      }

      return item === true;
    }),
  };
};

/** @internal Decodes the answer of a query; the golden answers of the daemon are its tests. */
export const decodeHistoryQuery = (value: unknown): HistoryQueryResult => {
  const body = objectOf(value, 'query answer');
  const kind = body.kind;

  if (kind !== 'gauge' && kind !== 'counter') {
    throw bad('kind must be gauge or counter');
  }

  const fields = arrayOf(body.fields, 'fields').map((field) => text(field, 'field name'));
  const times = arrayOf(body.times, 'times').map((time) => whole(time, 'time'));
  const keysBody = objectOf(body.keys, 'keys');
  const base = {
    series: text(body.series, 'series'),
    step: decodeStep(body.step),
    fromMs: whole(body.fromMs, 'fromMs'),
    toMs: whole(body.toMs, 'toMs'),
    fields,
    times,
    clock: decodeClock(body.clock),
  };
  const decodeKeys = <T>(
    decode: (value: unknown, where: string, length: number) => T,
  ): Record<string, Record<string, T>> => {
    // `Object.fromEntries` defines own properties, so a key called `__proto__` stays a key.
    return Object.fromEntries(
      Object.entries(keysBody).map(([key, rawFields]) => {
        const fieldsBody = objectOf(rawFields, `keys.${key}`);

        if (Object.keys(fieldsBody).length !== fields.length) {
          throw bad(`keys.${key} has a field that is not in fields`);
        }

        return [
          key,
          Object.fromEntries(fields.map((field) => [
            field,
            decode(fieldsBody[field], `keys.${key}.${field}`, times.length),
          ])),
        ];
      }),
    );
  };

  return kind === 'gauge'
    ? {...base, kind, keys: decodeKeys(decodeGaugeBuckets)}
    : {...base, kind, keys: decodeKeys(decodeCounterBuckets)};
};

/** @internal */
export const decodeHistoryEvents = (value: unknown): HistoryEventsResult => {
  const body = objectOf(value, 'events answer');

  return {
    series: text(body.series, 'series'),
    fromMs: whole(body.fromMs, 'fromMs'),
    toMs: whole(body.toMs, 'toMs'),
    events: arrayOf(body.events, 'events').map((raw) => {
      const event = objectOf(raw, 'event');

      return {
        timeMs: whole(event.timeMs, 'event time'),
        type: text(event.type, 'event type'),
        ...(event.key === undefined ? {} : {key: text(event.key, 'event key')}),
        ...(event.value === undefined ? {} : {value: finite(event.value, 'event value')}),
      };
    }),
    clock: decodeClock(body.clock),
  };
};

/** @internal The status answer has its clock beside the other fields; the public type keeps it as `clock`, like the others. */
export const decodeHistoryStatus = (value: unknown): HistoryStoreStatus => {
  const body = objectOf(value, 'status answer');
  const mainArea = objectOf(body.mainArea, 'mainArea');
  const dropped = objectOf(body.dropped, 'dropped');

  if (typeof body.enabled !== 'boolean' || typeof body.anchored !== 'boolean') {
    throw bad('enabled and anchored must be true or false');
  }

  return {
    enabled: body.enabled,
    clock: {anchored: body.anchored},
    mainArea: {
      usedBytes: whole(mainArea.usedBytes, 'usedBytes'),
      limitBytes: whole(mainArea.limitBytes, 'limitBytes'),
    },
    dropped: {
      samples: whole(dropped.samples, 'dropped samples'),
      keys: whole(dropped.keys, 'dropped keys'),
      events: whole(dropped.events, 'dropped events'),
      unplaced: whole(dropped.unplaced, 'dropped unplaced'),
    },
  };
};

const invalid = (message: string): HistoryError => new HistoryError('INVALID', message);

const checkRange = (from: unknown, to: unknown): void => {
  if (typeof from !== 'number' || !Number.isSafeInteger(from) || typeof to !== 'number' || !Number.isSafeInteger(to)) {
    throw invalid('from and to must be whole numbers of UTC milliseconds (Date.now() gives them, not seconds).');
  }

  // 100 billion ms is March 1973; as seconds it is the year 5138. Nothing was recorded before 1973, so this is seconds.
  if (from < MIN_PLAUSIBLE_MS) {
    throw invalid('from looks like seconds. Times are UTC milliseconds, as Date.now() returns them.');
  }

  if (from >= to) {
    throw invalid('to must be after from.');
  }
};

const checkList = (value: readonly string[] | undefined, what: string): void => {
  if (value === undefined) {
    return;
  }

  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item === '' || item.includes(','))) {
    throw invalid(`${what} must be a list of non-empty texts without commas.`);
  }

  // An empty list would read as "no filter" on the wire, which is the opposite of what a page that ticked nothing means.
  if (value.length === 0) {
    throw invalid(`${what} is empty: leave ${what} out to get all of them.`);
  }
};

const checkSeries = (series: unknown): void => {
  // The pattern of the manifest also keeps `.` and `..` out: the browser would resolve them out of the address.
  if (typeof series !== 'string' || !SERIES_ID_PATTERN.test(series)) {
    throw invalid('The series id must be one declared in the manifest: lowercase letters, digits and hyphens.');
  }
};

/** @internal Throws `INVALID` for arguments that no request can answer; the test fixture applies the same rule. */
export const assertHistoryQueryOptions = (series: string, options: HistoryQueryOptions): void => {
  checkSeries(series);
  checkRange(options.from, options.to);
  checkList(options.keys, 'keys');
  checkList(options.fields, 'fields');

  if (options.step !== undefined && options.step !== 'auto' && !STEPS.includes(options.step)) {
    throw invalid('step must be \'1m\', \'5m\', \'1h\', \'1d\' or \'auto\'.');
  }
};

/** @internal */
export const assertHistoryEventsOptions = (series: string, options: HistoryEventsOptions): void => {
  checkSeries(series);
  checkRange(options.from, options.to);
  checkList(options.types, 'types');

  if (
    options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 1000)
  ) {
    throw invalid('limit must be a whole number from 1 to 1000.');
  }
};

const queryString = (parameters: Record<string, string | undefined>): string => {
  const search = new URLSearchParams();

  for (const [name, value] of Object.entries(parameters)) {
    if (value !== undefined) {
      search.set(name, value);
    }
  }

  return search.toString();
};

const isAbortError = (error: unknown): boolean => {
  return error !== null && typeof error === 'object' && 'name' in error && error.name === 'AbortError';
};

const readEnvelope = async (response: Response): Promise<{code?: string; message?: string}> => {
  try {
    const body: unknown = await response.json();
    const error = isRecord(body) ? body.error : undefined;

    if (!isRecord(error)) {
      return {};
    }

    return {
      code: typeof error.code === 'string' ? error.code : undefined,
      message: typeof error.message === 'string' && error.message !== '' ? error.message : undefined,
    };
  } catch {
    return {};
  }
};

const failure = async (response: Response): Promise<HistoryError> => {
  const {code, message} = await readEnvelope(response);
  const status = response.status;

  if (status === 401) {
    return new HistoryError('SESSION_ENDED', 'The login ended.', {status});
  }

  if (status === 404) {
    return new HistoryError('NOT_FOUND', 'The plugin declares no history, or is not installed.', {status});
  }

  if (status === 400 && code === RANGE_TOO_LARGE_CODE) {
    return new HistoryError('TOO_LARGE', message ?? 'The range holds too many values for one answer.', {status});
  }

  if (status === 400) {
    return new HistoryError('REFUSED', message ?? 'The history request was refused.', {status});
  }

  return new HistoryError('UNAVAILABLE', message ?? 'History is unavailable.', {status});
};

/** @internal The same abort as the domain services give, whatever reason the signal was aborted with. */
export const historyAbortError = (): DOMException => new DOMException('The operation was aborted.', 'AbortError');

/** @internal Reads `/api/mndw/history` for one plugin id per call; it holds no state and no cache. */
export function createHistoryClient(fetchImpl: typeof globalThis.fetch = globalThis.fetch): HistoryClient {
  const get = async <T>(path: string, signal: AbortSignal | undefined, decode: (value: unknown) => T): Promise<T> => {
    let response: Response;

    try {
      response = await fetchImpl(path, {method: 'GET', cache: 'no-store', signal});
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) {
        throw historyAbortError();
      }

      throw new HistoryError('UNAVAILABLE', 'History did not answer.', {cause: error});
    }

    if (!response.ok) {
      throw await failure(response);
    }

    let body: unknown;

    try {
      body = await response.json();
    } catch (error) {
      if (signal?.aborted === true || isAbortError(error)) {
        throw historyAbortError();
      }

      throw new HistoryError('SHAPE', 'History answer is not JSON.', {cause: error, status: response.status});
    }

    return decode(body);
  };
  // A series id has passed `checkSeries`, so it needs no encoding; the plugin id comes from the host and is encoded.
  const base = (pluginId: string): string => `/api/mndw/history/${encodeURIComponent(pluginId)}`;

  return {
    async query(pluginId, series, options) {
      assertHistoryQueryOptions(series, options);

      const search = queryString({
        from: String(options.from),
        to: String(options.to),
        step: options.step,
        keys: options.keys?.join(','),
        fields: options.fields?.join(','),
      });

      return await get(
        `${base(pluginId)}/series/${series}?${search}`,
        options.signal,
        decodeHistoryQuery,
      );
    },
    async events(pluginId, series, options) {
      assertHistoryEventsOptions(series, options);

      const search = queryString({
        from: String(options.from),
        to: String(options.to),
        types: options.types?.join(','),
        limit: options.limit === undefined ? undefined : String(options.limit),
      });

      return await get(
        `${base(pluginId)}/series/${series}/events?${search}`,
        options.signal,
        decodeHistoryEvents,
      );
    },
    async status(pluginId, options) {
      return await get(`${base(pluginId)}/status`, options?.signal, decodeHistoryStatus);
    },
  };
}
