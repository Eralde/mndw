import {
  type ProjectedBand,
  type ProjectedChartColor,
  type ProjectedPoint,
  type ProjectedSeries,
  type ProjectedSnapshot,
  type ProjectedValueDomain,
  type TelemetryClock,
  historyStatus,
} from '@mndw/sdk';

export type SeriesId = 'cpu' | 'wifi24' | 'wifi5';

export interface SeriesDefinition {
  readonly id: SeriesId;
  /** Snapshot key the daemon publishes the series under. */
  readonly key: string;
  readonly labelKey: string;
  readonly color: ProjectedChartColor;
}

export interface AvailableSeries extends SeriesDefinition {
  readonly data: ProjectedSeries;
}

export interface TimeSpan {
  readonly start: number;
  readonly end: number;
}

/** Fixed order: the legend, the settings and the tooltip all follow it. */
export const SERIES: readonly SeriesDefinition[] = [
  {id: 'cpu', key: 'temp', labelKey: 'series.cpu', color: 'accent'},
  {id: 'wifi24', key: 'temp_wifi24', labelKey: 'series.wifi24', color: 'success'},
  {id: 'wifi5', key: 'temp_wifi5', labelKey: 'series.wifi5', color: 'warning'},
];

/** Series the device reports. A key the daemon does not publish yet counts as not supported. */
export const supportedSeries = (snapshot: ProjectedSnapshot | null): AvailableSeries[] => {
  const available: AvailableSeries[] = [];

  for (const definition of SERIES) {
    const data = snapshot?.keys[definition.key];

    if (data?.supported === true) {
      available.push({...definition, data});
    }
  }

  return available;
};

/** Supported minus hidden; when that leaves nothing, every supported series, so the chart is never empty. */
export const shownSeries = <T extends {readonly id: SeriesId}>(
  supported: readonly T[],
  hidden: readonly SeriesId[],
): T[] => {
  const shown = supported.filter((item) => !hidden.includes(item.id));

  return shown.length > 0 ? shown : [...supported];
};

/**
 * The hidden set after the user (un)checks a series. The last shown series stays shown. Hidden ids that are not
 * supported now are kept, so a radio that appears later keeps the choice made for it.
 */
export const toggleSeries = (
  supported: readonly {readonly id: SeriesId}[],
  hidden: readonly SeriesId[],
  id: SeriesId,
  checked: boolean,
): SeriesId[] => {
  if (!supported.some((item) => item.id === id)) {
    return [...hidden];
  }

  const shown = new Set(shownSeries(supported, hidden).map((item) => item.id));

  if (checked) {
    shown.add(id);
  } else if (shown.size === 1 && shown.has(id)) {
    return [...hidden];
  } else {
    shown.delete(id);
  }

  const hiddenNow = new Set<SeriesId>(hidden.filter((item) => !supported.some((entry) => entry.id === item)));

  for (const item of supported) {
    if (!shown.has(item.id)) {
      hiddenNow.add(item.id);
    }
  }

  return SERIES.map((definition) => definition.id).filter((item) => hiddenNow.has(item));
};

/** Reads the stored hidden list; anything that is not a list of known ids is ignored. */
export const parseHiddenSeries = (raw: string | null): SeriesId[] => {
  if (raw === null) {
    return [];
  }

  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  if (!Array.isArray(parsed)) {
    return [];
  }

  return SERIES.map((definition) => definition.id).filter((id) => parsed.includes(id));
};

const lastKnownPoint = (series: ProjectedSeries): ProjectedPoint | null => {
  for (let index = series.points.length - 1; index >= 0; index -= 1) {
    const point = series.points[index];

    if (point !== undefined && Number.isFinite(point.value)) {
      return point;
    }
  }

  return null;
};

export const lastKnownValue = (series: ProjectedSeries): number | null => lastKnownPoint(series)?.value ?? null;

/**
 * A series is outdated when its newest known point is older than the newest slot any series has. Only judged while
 * the history is current: otherwise the history notices already say the data is old.
 */
export const isOutdated = (series: ProjectedSeries, clock: TelemetryClock | undefined): boolean => {
  if (clock === undefined || historyStatus(clock) !== 'current' || clock.historyEndMs === null) {
    return false;
  }

  const newest = lastKnownPoint(series)?.time ?? null;

  return newest === null || newest < clock.historyEndMs;
};

export const formatLegendValue = (value: number | null): string => {
  return value === null ? '—' : `${Math.round(value)}°C`;
};

/** Union of the server value domains of the shown series. */
export const unionValueDomain = (shown: readonly AvailableSeries[]): ProjectedValueDomain | undefined => {
  let domain: ProjectedValueDomain | undefined;

  for (const {data} of shown) {
    if (data.valueDomain === undefined) {
      continue;
    }

    domain = domain === undefined ? data.valueDomain : {
      min: Math.min(domain.min, data.valueDomain.min),
      max: Math.max(domain.max, data.valueDomain.max),
    };
  }

  return domain;
};

/** The shaded min/max range is drawn for a single line only; overlapping bands of several lines are unreadable. */
export const chartBands = (shown: readonly AvailableSeries[]): ProjectedBand[] => {
  const only = shown.length === 1 ? shown[0] : undefined;

  return only === undefined ? [] : only.data.bands.map((band) => ({...band, color: only.color}));
};

/** The time span of every point of the shown series, or undefined when there is no usable span. */
export const pointsSpan = (shown: readonly AvailableSeries[]): TimeSpan | undefined => {
  let start = Number.POSITIVE_INFINITY;
  let end = Number.NEGATIVE_INFINITY;

  for (const {data} of shown) {
    const first = data.points[0]?.time;
    const last = data.points[data.points.length - 1]?.time;

    if (first !== undefined && Number.isFinite(first)) {
      start = Math.min(start, first);
    }

    if (last !== undefined && Number.isFinite(last)) {
      end = Math.max(end, last);
    }
  }

  return Number.isFinite(start) && Number.isFinite(end) && start < end ? {start, end} : undefined;
};
