import {describe, expect, it} from 'vitest';
import type {ProjectedSeries, ProjectedSnapshot, TelemetryClock} from '@mndw/sdk';
import {
  type AvailableSeries,
  SERIES,
  chartBands,
  formatLegendValue,
  isOutdated,
  lastKnownValue,
  parseHiddenSeries,
  pointsSpan,
  shownSeries,
  supportedSeries,
  toggleSeries,
  unionValueDomain,
} from './series.js';

const series = (values: readonly (number | null)[], overrides: Partial<ProjectedSeries> = {}): ProjectedSeries => ({
  supported: true,
  unit: 'celsius',
  points: values.map((value, index) => ({time: (index + 1) * 1000, value: value ?? Number.NaN})),
  segments: [],
  bands: [],
  ...overrides,
});

const available = (id: 'cpu' | 'wifi24' | 'wifi5', data: ProjectedSeries): AvailableSeries => {
  const definition = SERIES.find((item) => item.id === id);

  if (definition === undefined) {
    throw new Error(`unknown series ${id}`);
  }

  return {...definition, data};
};

const clock = (overrides: Partial<TelemetryClock> = {}): TelemetryClock => ({
  state: 'anchored',
  historyEndMs: 3000,
  historyCurrent: true,
  replayPending: false,
  ...overrides,
});

const ids = (items: readonly {id: string}[]): string[] => items.map((item) => item.id);

describe('supportedSeries', () => {
  it('lists the supported keys in fixed order and treats a missing key as not supported', () => {
    const snapshot: ProjectedSnapshot = {
      keys: {
        temp_wifi5: series([40]),
        temp: series([50]),
        temp_wifi24: series([], {supported: false}),
      },
      gathering: {enabled: true},
      sessionConfigured: true,
    };

    expect(ids(supportedSeries(snapshot))).toEqual(['cpu', 'wifi5']);
    expect(supportedSeries(null)).toEqual([]);
  });
});

describe('shownSeries', () => {
  const supported = [{id: 'cpu'}, {id: 'wifi24'}, {id: 'wifi5'}] as const;

  it('is supported minus hidden, and falls back to every supported series when that is empty', () => {
    expect(ids(shownSeries(supported, ['wifi24']))).toEqual(['cpu', 'wifi5']);
    expect(ids(shownSeries(supported, ['cpu', 'wifi24', 'wifi5']))).toEqual(['cpu', 'wifi24', 'wifi5']);
    expect(ids(shownSeries([{id: 'cpu'}], ['cpu']))).toEqual(['cpu']);
  });
});

describe('toggleSeries', () => {
  const supported = [{id: 'cpu'}, {id: 'wifi24'}, {id: 'wifi5'}] as const;

  it('hides and shows a series', () => {
    expect(toggleSeries(supported, [], 'wifi24', false)).toEqual(['wifi24']);
    expect(toggleSeries(supported, ['wifi24', 'wifi5'], 'wifi24', true)).toEqual(['wifi5']);
  });

  it('never hides the last shown series, also when the hidden set already covers everything', () => {
    expect(toggleSeries(supported, ['cpu', 'wifi24'], 'wifi5', false)).toEqual(['cpu', 'wifi24']);
    expect(toggleSeries(supported, ['cpu', 'wifi24', 'wifi5'], 'cpu', false)).toEqual(['cpu']);
  });

  it('keeps the choice for a series that is not supported now', () => {
    expect(toggleSeries([{id: 'cpu'}, {id: 'wifi5'}], ['wifi24'], 'wifi5', false)).toEqual(['wifi24', 'wifi5']);
  });
});

describe('parseHiddenSeries', () => {
  it('keeps known ids in fixed order and ignores anything else', () => {
    expect(parseHiddenSeries('["wifi5","bogus","cpu"]')).toEqual(['cpu', 'wifi5']);
    expect(parseHiddenSeries(null)).toEqual([]);
    expect(parseHiddenSeries('not json')).toEqual([]);
    expect(parseHiddenSeries('{"cpu":true}')).toEqual([]);
  });
});

describe('lastKnownValue and formatLegendValue', () => {
  it('takes the last known value in the range and writes whole degrees, or a dash', () => {
    expect(lastKnownValue(series([40, 41.6, null]))).toBe(41.6);
    expect(lastKnownValue(series([null, null]))).toBeNull();
    expect(formatLegendValue(41.6)).toBe('42°C');
    expect(formatLegendValue(null)).toBe('—');
  });
});

describe('isOutdated', () => {
  it('is outdated when the newest known point is older than the newest slot', () => {
    expect(isOutdated(series([40, 41, 42]), clock())).toBe(false);
    expect(isOutdated(series([40, 41, null]), clock())).toBe(true);
    expect(isOutdated(series([null, null, null]), clock())).toBe(true);
  });

  it('is never outdated while the history is not current or has no clock', () => {
    expect(isOutdated(series([40, null, null]), clock({historyCurrent: false}))).toBe(false);
    expect(isOutdated(series([40, null, null]), clock({historyEndMs: null}))).toBe(false);
    expect(isOutdated(series([40, null, null]), undefined)).toBe(false);
  });
});

describe('chart inputs', () => {
  it('unions the value domains of the shown series', () => {
    const shown = [
      available('cpu', series([1], {valueDomain: {min: 30, max: 60}})),
      available('wifi5', series([1], {valueDomain: {min: 20, max: 50}})),
      available('wifi24', series([1])),
    ];

    expect(unionValueDomain(shown)).toEqual({min: 20, max: 60});
    expect(unionValueDomain([available('cpu', series([1]))])).toBeUndefined();
  });

  it('draws the band only for one line, in that line\'s color', () => {
    const band = {id: 'range-0', data: [{time: 1000, min: 1, max: 2}], color: 'accent' as const};
    const cpu = available('cpu', series([1], {bands: [band]}));
    const wifi = available('wifi24', series([1], {bands: [band]}));

    expect(chartBands([cpu])).toEqual([band]);
    expect(chartBands([wifi])).toEqual([{...band, color: 'success'}]);
    expect(chartBands([cpu, wifi])).toEqual([]);
  });

  it('spans the points of every shown series', () => {
    const shown = [available('cpu', series([1, 2])), available('wifi5', series([1, 2, 3]))];

    expect(pointsSpan(shown)).toEqual({start: 1000, end: 3000});
    expect(pointsSpan([available('cpu', series([1]))])).toBeUndefined();
  });
});
