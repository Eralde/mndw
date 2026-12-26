import {describe, expect, it} from 'vitest';
import {setMndwUiLocale} from '../i18n.js';
import type {MndwChartColor, MndwChartSeries} from './chart-types.js';
import {
  buildBarAriaLabel,
  buildLineAriaLabel,
  filterFinitePoints,
  fitCenteredLabels,
  formatChartRange,
  formatNumber,
  formatSpeed,
  getNiceUpperLimit,
  getSpeedUpperLimit,
  keepNonOverlapping,
  measureTextWidths,
  normalizeChartSamples,
  resolveChartColor,
  resolveChartMax,
  resolveDomain,
  valueAxisInset,
} from './chart-utils.js';

describe('formatSpeed', () => {
  it('formats zero and scales units', () => {
    expect(formatSpeed(0)).toBe('0 b/s');
    expect(formatSpeed(500)).toBe('500 b/s');
    expect(formatSpeed(1500)).toBe('1.5 Kb/s');
    expect(formatSpeed(2_000_000)).toBe('2.0 Mb/s');
  });
});

describe('getSpeedUpperLimit', () => {
  it('floors at the minimum and rounds up by magnitude', () => {
    expect(getSpeedUpperLimit(0)).toBe(5000);
    expect(getSpeedUpperLimit(1234)).toBe(5000);
    expect(getSpeedUpperLimit(73000)).toBe(80000);
  });
});

describe('neutral chart defaults', () => {
  it('formats locale-aware numbers without a unit', () => {
    setMndwUiLocale('en');
    expect(formatNumber(1234.5)).toBe(new Intl.NumberFormat('en').format(1234.5));
    setMndwUiLocale('ru');
    expect(formatNumber(1234.5)).toBe(new Intl.NumberFormat('ru').format(1234.5));
    setMndwUiLocale('en');
  });

  it.each([
    [23, 25],
    [123456, 150000],
    [42, 50],
    [0, 1],
  ])('chooses a nice upper limit for %s without a speed floor', (max, expected) => {
    expect(getNiceUpperLimit(max)).toBe(expected);
  });
});

describe('filterFinitePoints', () => {
  it('filters invalid time and value fields without mutating input', () => {
    const points = [
      {time: 1000, value: 100},
      {time: Number.NaN, value: 200},
      {time: 3000, value: Number.POSITIVE_INFINITY},
    ];

    expect(filterFinitePoints(points)).toEqual([{time: 1000, value: 100}]);
    expect(points).toEqual([
      {time: 1000, value: 100},
      {time: Number.NaN, value: 200},
      {time: 3000, value: Number.POSITIVE_INFINITY},
    ]);
  });
});

describe('resolveDomain', () => {
  const points = [{time: 1000, value: 10}, {time: 3000, value: 30}];

  it('prefers a valid explicit domain', () => {
    expect(resolveDomain(points, {start: 0, end: 5000})).toEqual({start: 0, end: 5000});
  });

  it('derives a domain when explicit values are malformed or reversed', () => {
    expect(resolveDomain(points, {start: 4000, end: 1000})).toEqual({start: 1000, end: 3000});
    expect(resolveDomain(points, {start: Number.NaN, end: 5000})).toEqual({start: 1000, end: 3000});
  });

  it('returns null when no valid points exist', () => {
    expect(resolveDomain([{time: Number.NaN, value: 1}], undefined)).toBeNull();
  });
});

describe('accessibility fallback labels', () => {
  const series: MndwChartSeries[] = [
    {
      id: 'upload',
      label: 'Upload',
      color: 'accent',
      data: [
        {time: 1000, value: 100},
        {time: 2000, value: 200},
      ],
    },
  ];

  it('derives line labels from series labels', () => {
    expect(buildLineAriaLabel(series, 'No data')).toContain(
      'Upload: latest 200; range 100 to 200',
    );
  });

  it('derives bar labels from the supplied noun', () => {
    expect(buildBarAriaLabel(series[0]?.data ?? [], 'Values', 'No data')).toContain(
      'Values: latest 200; range 100 to 200',
    );
  });

  it('uses the empty label when bar data is invalid', () => {
    expect(buildBarAriaLabel([], 'Values', 'No data')).toBe('No data');
  });
});

describe('shared compact-chart utilities', () => {
  it('normalizes samples without losing time/value pairing', () => {
    expect(normalizeChartSamples([
      {time: 1000, value: 10},
      {time: 2000, value: Number.NaN},
      {time: Number.NaN, value: 30},
      {value: 40},
    ])).toEqual([
      {time: 1000, value: 10},
      {value: 40},
    ]);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('defaults invalid max %s to 100', (max) => {
    expect(resolveChartMax(max)).toBe(100);
  });

  it.each(
    [
      ['success', 'success'],
      ['not-a-chart-color', 'accent'],
    ] as const,
  )('resolves %s color to %s', (color, expected) => {
    expect(resolveChartColor(color as MndwChartColor)).toBe(expected);
  });

  it('formats a range with the supplied value formatter and label', () => {
    expect(formatChartRange([{value: 10}, {value: 30}], 'CPU', (value) => `${value}%`))
      .toBe('CPU: latest 30%; range 10% to 30%');
  });
});

describe('valueAxisInset', () => {
  it('fits the widest label plus tick and gap, never below the minimum', () => {
    const options = {tickSize: 6, gap: 4, min: 24};

    expect(valueAxisInset([30, 52.4], options)).toBe(63);
    expect(valueAxisInset([], options)).toBe(24);
    expect(valueAxisInset([5], options)).toBe(24);
  });
});

describe('keepNonOverlapping', () => {
  const extents = [{start: 0, end: 10}, {start: 12, end: 22}, {start: 14, end: 24}, {start: 30, end: 40}];

  it('keeps the first extent and each one that starts a gap past the last kept end', () => {
    expect(keepNonOverlapping(extents, 0)).toEqual([0, 1, 3]);
    expect(keepNonOverlapping(extents, 4)).toEqual([0, 2, 3]);
  });

  it('orders by start itself and returns indices into the input', () => {
    expect(keepNonOverlapping([...extents].reverse(), 0)).toEqual([3, 2, 0]);
  });

  it('never returns an empty array for a non-empty input', () => {
    expect(keepNonOverlapping([{start: 0, end: 10}], 4)).toEqual([0]);
    expect(keepNonOverlapping([], 4)).toEqual([]);
  });
});

describe('measureTextWidths', () => {
  const text = (advance: number, box: () => number): Element => {
    return {getComputedTextLength: () => advance, getBBox: () => ({width: box()})} as unknown as Element;
  };

  it('uses the wider of the advance length and the bounding box', () => {
    expect(measureTextWidths([text(80, () => 83), text(80, () => 79)])).toEqual([83, 80]);
  });

  it('falls back to the advance length when the box cannot be read, and to 0 without measuring', () => {
    const hidden = text(
      80,
      () => {
        throw new Error('not rendered');
      },
    );

    expect(measureTextWidths([hidden, {} as Element])).toEqual([80, 0]);
  });
});

describe('fitCenteredLabels', () => {
  it('slides edge labels inside the bounds, then drops labels that touch a kept neighbor', () => {
    const bounds = {min: 0, max: 100};

    expect(fitCenteredLabels([5, 95], [40, 40], bounds, 4)).toEqual([{index: 0, center: 20}, {index: 1, center: 80}]);
    expect(fitCenteredLabels([50, 60], [40, 40], bounds, 4)).toEqual([{index: 0, center: 50}]);
  });
});
