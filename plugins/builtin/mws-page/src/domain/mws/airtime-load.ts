export const SECONDS_STEP = 3;
export const MINUTE_STEP = 60;
export const MIN_COVERAGE = 0.8;

/** One router bucket: start in router uptime seconds, load in percent. */
export interface LoadPoint {
  readonly start: number;
  readonly load: number;
}

/** One radio's history: real points only, oldest first. */
export interface BandLoadHistory {
  readonly seconds: readonly LoadPoint[];
  readonly minutes: readonly LoadPoint[];
}

export interface AirtimeLoadHistory {
  readonly uptime: number | null;
  readonly wifi24: BandLoadHistory;
  readonly wifi5: BandLoadHistory;
}

export interface LoadSettings {
  readonly threshold: number;
  readonly intervalMinutes: number;
}

export type BandLoadResult =
  | {readonly kind: 'data'; readonly average: number; readonly secondsAbove: number; readonly coverage: number}
  | {readonly kind: 'too-little'; readonly coverage: number}
  | {readonly kind: 'no-data'};

export interface NodeLoadResult {
  readonly wifi24: BandLoadResult;
  readonly wifi5: BandLoadResult;
  /** The band shown on the map: highest-average data band, then the better-covered partial band. */
  readonly worst: BandLoadResult;
  readonly highlighted: boolean;
}

function overlap(start: number, step: number, lo: number, hi: number): number {
  return Math.max(0, Math.min(start + step, hi) - Math.max(start, lo));
}

function noData(): BandLoadResult {
  return {kind: 'no-data'};
}

export function assessBandLoad(
  band: BandLoadHistory,
  uptime: number | null,
  settings: LoadSettings,
): BandLoadResult {
  if (band.seconds.length === 0 && band.minutes.length === 0) {
    return noData();
  }

  const lastSecond = band.seconds[band.seconds.length - 1];
  const lastMinute = band.minutes[band.minutes.length - 1];
  const now = uptime
    ?? (lastSecond === undefined ? undefined : lastSecond.start + SECONDS_STEP)
    ?? (lastMinute === undefined ? undefined : lastMinute.start + MINUTE_STEP);

  if (now === undefined) {
    return noData();
  }

  const intervalLength = settings.intervalMinutes * MINUTE_STEP;
  const from = now - intervalLength;
  let covered = 0;
  let weightedLoad = 0;
  let secondsAbove = 0;

  const addPoints = (points: readonly LoadPoint[], step: number, lo: number, hi: number): void => {
    for (const point of points) {
      const weight = overlap(point.start, step, lo, hi);

      if (weight > 0) {
        covered += weight;
        weightedLoad += point.load * weight;

        if (point.load > settings.threshold) {
          secondsAbove += weight;
        }
      }
    }
  };

  if (settings.intervalMinutes <= 3 || band.minutes.length === 0) {
    addPoints(band.seconds, SECONDS_STEP, from, now);
  } else {
    const minuteStart = band.minutes[band.minutes.length - 1].start;

    addPoints(band.minutes.slice(0, -1), MINUTE_STEP, from, minuteStart);
    addPoints(band.seconds, SECONDS_STEP, Math.max(from, minuteStart), now);
  }

  const coverage = covered / intervalLength;

  if (coverage < MIN_COVERAGE) {
    return {kind: 'too-little', coverage};
  }

  return {
    kind: 'data',
    average: weightedLoad / covered,
    secondsAbove,
    coverage,
  };
}

export function isAboveThreshold(result: BandLoadResult, threshold: number): boolean {
  return result.kind === 'data' && Math.round(result.average) > threshold;
}

export function assessNodeLoad(history: AirtimeLoadHistory | undefined, settings: LoadSettings): NodeLoadResult {
  if (history === undefined) {
    return {wifi24: noData(), wifi5: noData(), worst: noData(), highlighted: false};
  }

  const wifi24 = assessBandLoad(history.wifi24, history.uptime, settings);
  const wifi5 = assessBandLoad(history.wifi5, history.uptime, settings);
  let worst: BandLoadResult;

  if (wifi24.kind === 'data' && wifi5.kind === 'data') {
    worst = wifi24.average >= wifi5.average ? wifi24 : wifi5;
  } else if (wifi24.kind === 'data') {
    worst = wifi24;
  } else if (wifi5.kind === 'data') {
    worst = wifi5;
  } else if (wifi24.kind === 'too-little' && wifi5.kind === 'too-little') {
    worst = wifi24.coverage >= wifi5.coverage ? wifi24 : wifi5;
  } else if (wifi24.kind === 'too-little') {
    worst = wifi24;
  } else if (wifi5.kind === 'too-little') {
    worst = wifi5;
  } else {
    worst = wifi24;
  }

  return {
    wifi24,
    wifi5,
    worst,
    highlighted: isAboveThreshold(wifi24, settings.threshold) || isAboveThreshold(wifi5, settings.threshold),
  };
}
