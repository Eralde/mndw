import {describe, expect, it} from 'vitest';
import {
  type AirtimeLoadHistory,
  type BandLoadHistory,
  type LoadPoint,
  type LoadSettings,
  assessBandLoad,
  assessNodeLoad,
  isAboveThreshold,
} from './airtime-load';

const DEFAULT_SETTINGS: LoadSettings = {threshold: 70, intervalMinutes: 3};

function points(start: number, count: number, step: number, load: number): LoadPoint[] {
  return Array.from(
    {length: count},
    (_value, index) => {
      return {start: start + index * step, load};
    },
  );
}

function band(seconds: readonly LoadPoint[] = [], minutes: readonly LoadPoint[] = []): BandLoadHistory {
  return {seconds, minutes};
}

function history(wifi24: BandLoadHistory, wifi5: BandLoadHistory, uptime: number | null = 60): AirtimeLoadHistory {
  return {uptime, wifi24, wifi5};
}

describe('assessBandLoad', () => {
  it.each([1, 2, 3])('weights the final partial 3-second bucket for %i minute', (intervalMinutes) => {
    const length = intervalMinutes * 60;
    const now = length + 1.5;
    const samples = points(0, length / 3 + 1, 3, 0);

    samples[samples.length - 1] = {start: length, load: 100};

    const result = assessBandLoad(band(samples), now, {threshold: 70, intervalMinutes});

    expect(result.kind).toBe('data');

    if (result.kind === 'data') {
      expect(result.average).toBeCloseTo(150 / length);
      expect(result.secondsAbove).toBeCloseTo(1.5);
      expect(result.coverage).toBeCloseTo(1);
    }
  });

  it.each([
    {intervalMinutes: 5, expected: (280 * 20) / 300},
    {intervalMinutes: 15, expected: (880 * 20) / 900},
    {intervalMinutes: 60, expected: (3580 * 20) / 3600},
  ])('merges full minutes with current seconds over $intervalMinutes minutes', ({intervalMinutes, expected}) => {
    const minuteStart = 6000;
    const minutes = points(minuteStart - 63 * 60, 64, 60, 20);

    minutes[minutes.length - 1] = {start: minuteStart, load: 100};

    const seconds = points(minuteStart, 7, 3, 0);

    const result = assessBandLoad(
      band(seconds, minutes),
      minuteStart + 20,
      {threshold: 70, intervalMinutes},
    );

    expect(result.kind).toBe('data');

    if (result.kind === 'data') {
      expect(result.average).toBeCloseTo(expected);
      expect(result.coverage).toBeCloseTo(1);
    }
  });

  it('weights the oldest minute by its overlap when the interval starts mid-minute', () => {
    const minuteStart = 6000;
    const minutes = points(minuteStart - 63 * 60, 64, 60, 20);

    minutes[minutes.length - 1] = {start: minuteStart, load: 100};
    // The oldest minute inside the interval runs 40 s, so its own load must
    // decide the average; counting it as a full minute would give 36.
    minutes[minutes.length - 6] = {start: minuteStart - 5 * 60, load: 100};

    const seconds = points(minuteStart, 7, 3, 0);

    const result = assessBandLoad(
      band(seconds, minutes),
      minuteStart + 20,
      {
        threshold: 70,
        intervalMinutes: 5,
      },
    );

    expect(result.kind).toBe('data');

    if (result.kind === 'data') {
      expect(result.average).toBeCloseTo((40 * 100 + 240 * 20) / 300);
      expect(result.coverage).toBeGreaterThanOrEqual(0.99);
    }
  });

  it('reports too little coverage after a reboot', () => {
    const result = assessBandLoad(
      band(points(4980, 14, 3, 40), points(4980, 1, 60, 40)),
      5020,
      DEFAULT_SETTINGS,
    );

    expect(result).toEqual({kind: 'too-little', coverage: 40 / 180});
  });

  it('reports too little coverage when minute history is missing for a long interval', () => {
    const result = assessBandLoad(
      band(points(9808, 64, 3, 40)),
      10000,
      {
        threshold: 70,
        intervalMinutes: 5,
      },
    );

    expect(result).toEqual({kind: 'too-little', coverage: 192 / 300});
  });

  it.each([
    {load: 70, above: false, secondsAbove: 0},
    {load: 70.4, above: false, secondsAbove: 60},
    {load: 70.5, above: true, secondsAbove: 60},
  ])('compares the rounded average at $load percent', ({load, above, secondsAbove}) => {
    const result = assessBandLoad(
      band(points(0, 20, 3, load)),
      60,
      {
        threshold: 70,
        intervalMinutes: 1,
      },
    );

    expect(result.kind).toBe('data');
    expect(isAboveThreshold(result, 70)).toBe(above);

    if (result.kind === 'data') {
      expect(result.secondsAbove).toBe(secondsAbove);
    }
  });

  it('uses the last bucket end as now when uptime is missing', () => {
    const samples = points(0, 20, 3, 40);
    const settings = {threshold: 70, intervalMinutes: 1};

    expect(assessBandLoad(band(samples), null, settings)).toEqual(
      assessBandLoad(band(samples), 60, settings),
    );
  });

  it('ignores buckets that start after now', () => {
    const samples = points(0, 22, 3, 10).map((point) => {
      return {...point, load: point.start >= 60 ? 100 : 10};
    });

    const result = assessBandLoad(
      band(samples),
      60,
      {
        threshold: 70,
        intervalMinutes: 1,
      },
    );

    expect(result).toEqual({kind: 'data', average: 10, secondsAbove: 0, coverage: 1});
  });

  it('returns no-data when the band has no points', () => {
    expect(assessBandLoad(band(), null, DEFAULT_SETTINGS)).toEqual({kind: 'no-data'});
  });
});

describe('assessNodeLoad', () => {
  it('chooses the higher average band and highlights when only 5 GHz is above threshold', () => {
    const result = assessNodeLoad(
      history(band(points(0, 20, 3, 50)), band(points(0, 20, 3, 80))),
      {threshold: 70, intervalMinutes: 1},
    );

    expect(result.worst).toEqual({kind: 'data', average: 80, secondsAbove: 60, coverage: 1});
    expect(result.highlighted).toBe(true);
    expect(isAboveThreshold(result.wifi24, 70)).toBe(false);
    expect(isAboveThreshold(result.wifi5, 70)).toBe(true);
  });

  it('uses the available band and returns no-data when both bands are empty or history is missing', () => {
    const settings = {threshold: 70, intervalMinutes: 1};
    const singleBand = assessNodeLoad(history(band(points(0, 20, 3, 20)), band()), settings);
    const empty = assessNodeLoad(history(band(), band()), settings);
    const missing = assessNodeLoad(undefined, settings);

    expect(singleBand.worst).toEqual(singleBand.wifi24);
    expect(empty).toEqual({wifi24: {kind: 'no-data'}, wifi5: {kind: 'no-data'}, worst: {kind: 'no-data'},
      highlighted: false});
    expect(missing).toEqual(empty);
  });
});
