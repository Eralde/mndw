import type {
  MndwChartColor,
  MndwChartDomain,
  MndwChartPoint,
  MndwChartSample,
  MndwChartSeries,
  MndwChartValueFormatter,
} from './chart-types.js';
import {getMndwUiLocale} from '../i18n.js';

export const MIN_Y_AXIS_UPPER_LIMIT = 5000;

/** d3's default inner tick length; the value-axis inset adds it to the widest label. */
export const AXIS_TICK_SIZE = 6;
/** Space kept between the widest value label and the chart edge (covers d3's 3 px tick padding). */
export const AXIS_LABEL_GAP = 4;
/** Smallest value-axis inset: also leaves room for half of the first centered time label. */
export const MIN_VALUE_AXIS_INSET = 24;
/** Gap kept between two neighboring time labels. */
export const TIME_LABEL_GAP = 4;
/** One `micro` line at a 16 px root, used when the computed line height is not a number. */
const FALLBACK_LABEL_LINE_HEIGHT = 16;

export const formatSpeed = (value: number): string => {
  if (value === 0) {
    return '0 b/s';
  }

  const abs = Math.abs(value);
  const units = ['b/s', 'Kb/s', 'Mb/s', 'Gb/s'];
  let unitIndex = 0;
  let scaled = abs;

  while (scaled >= 1000 && unitIndex < units.length - 1) {
    scaled /= 1000;
    unitIndex += 1;
  }

  return `${unitIndex === 0 ? scaled : scaled.toFixed(1)} ${units[unitIndex]}`;
};

export const getSpeedUpperLimit = (speed: number): number => {
  if (!Number.isFinite(speed) || speed <= 0) {
    return MIN_Y_AXIS_UPPER_LIMIT;
  }

  const power = String(Math.floor(speed)).length - 1;
  const multiplier = Math.pow(10, power);
  const limit = Math.ceil(speed / multiplier) * multiplier;

  return Math.max(limit, MIN_Y_AXIS_UPPER_LIMIT);
};

export const formatNumber: MndwChartValueFormatter = (value) => {
  return new Intl.NumberFormat(getMndwUiLocale()).format(value);
};

export const getNiceUpperLimit = (max: number): number => {
  if (!Number.isFinite(max) || max <= 0) {
    return 1;
  }

  const magnitude = Math.pow(10, Math.floor(Math.log10(max)));
  const scaled = max / magnitude;
  const multiplier = [1, 1.5, 2, 2.5, 5, 10].find((candidate) => candidate >= scaled) ?? 10;
  const limit = multiplier * magnitude;

  return Number.isFinite(limit) ? limit : max;
};

/** Formats an epoch-ms timestamp as a local `HH:MM:SS` clock label for compact chart axes. */
export const formatClockTime = (epochMs: number): string => {
  const date = new Date(epochMs);
  const pad = (value: number): string => String(value).padStart(2, '0');

  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
};

export const defaultPercentFormatter: MndwChartValueFormatter = (value) => `${Math.round(value)}%`;

export const resolveChartMax = (max: number): number => Number.isFinite(max) && max > 0 ? max : 100;

const CHART_COLORS: readonly MndwChartColor[] = ['accent', 'success', 'warning', 'muted'];

export const resolveChartColor = (color: MndwChartColor): MndwChartColor => {
  return CHART_COLORS.includes(color) ? color : 'accent';
};

export const normalizeChartSamples = (samples: readonly MndwChartSample[]): MndwChartSample[] => {
  return samples.flatMap((sample) => {
    if (!Number.isFinite(sample.value) || (sample.time !== undefined && !Number.isFinite(sample.time))) {
      return [];
    }

    return sample.time === undefined
      ? [{value: sample.value}]
      : [{time: sample.time, value: sample.value}];
  });
};

export const filterFinitePoints = (points: readonly MndwChartPoint[]): MndwChartPoint[] => {
  return points.filter((point) => Number.isFinite(point.time) && Number.isFinite(point.value));
};

export const splitFinitePoints = (points: readonly MndwChartPoint[]): MndwChartPoint[][] => {
  const result: MndwChartPoint[][] = [];
  let segment: MndwChartPoint[] = [];

  for (const point of points) {
    if (!Number.isFinite(point.time) || !Number.isFinite(point.value)) {
      if (segment.length > 0) {
        result.push(segment);
        segment = [];
      }

      continue;
    }

    segment.push(point);
  }

  if (segment.length > 0) {
    result.push(segment);
  }

  return result;
};

export const resolveDomain = (
  points: readonly MndwChartPoint[],
  explicit: MndwChartDomain | undefined,
): MndwChartDomain | null => {
  if (
    explicit !== undefined
    && Number.isFinite(explicit.start)
    && Number.isFinite(explicit.end)
    && explicit.start < explicit.end
  ) {
    return {start: explicit.start, end: explicit.end};
  }

  const validPoints = filterFinitePoints(points);

  if (validPoints.length === 0) {
    return null;
  }

  return {
    start: Math.min(...validPoints.map((point) => point.time)),
    end: Math.max(...validPoints.map((point) => point.time)),
  };
};

export const formatChartRange = (
  samples: readonly MndwChartSample[],
  label: string,
  formatter: MndwChartValueFormatter,
): string | null => {
  const validSamples = normalizeChartSamples(samples);

  if (validSamples.length === 0) {
    return null;
  }

  const allTimed = validSamples.every((sample) => sample.time !== undefined);
  const latest = allTimed
    ? validSamples.reduce((current, sample) => {
      if (current.time === undefined || sample.time === undefined) {
        return current;
      }

      return sample.time > current.time ? sample : current;
    })
    : validSamples[validSamples.length - 1];
  const min = Math.min(...validSamples.map((sample) => sample.value));
  const max = Math.max(...validSamples.map((sample) => sample.value));

  if (latest === undefined) {
    return null;
  }

  return `${label}: latest ${formatter(latest.value)}; range ${formatter(min)} to ${formatter(max)}`;
};

export const buildLineAriaLabel = (
  series: readonly MndwChartSeries[],
  emptyLabel: string,
  formatter: MndwChartValueFormatter = formatNumber,
  valueLabel?: string,
): string => {
  const segments = series
    .map((item) => formatChartRange(item.data, item.label ?? item.id, formatter))
    .filter((segment): segment is string => segment !== null);

  if (segments.length === 0) {
    return emptyLabel;
  }

  const prefix = valueLabel === undefined ? 'Chart. ' : `Chart. ${valueLabel}: `;

  return `${prefix}${segments.join('; ')}`;
};

export const buildBarAriaLabel = (
  points: readonly MndwChartPoint[],
  valueLabel: string,
  emptyLabel: string,
  formatter: MndwChartValueFormatter = formatNumber,
): string => {
  return formatChartRange(points, valueLabel, formatter) ?? emptyLabel;
};

const isDirectPointer = (event: PointerEvent): boolean => {
  return event.pointerType === 'touch' || event.pointerType === 'pen';
};

export interface ChartTouchTooltipOptions {
  /** The chart host; pointerdowns inside its subtree count as inside the chart. */
  readonly host: HTMLElement;
  /** True while the chart tooltip is rendered. */
  readonly hasTooltip: () => boolean;
  /** Shows or moves the tooltip, using the same path as a mouse move. */
  readonly showAt: (event: PointerEvent) => void;
  /** Hides the tooltip and clears the replay position. */
  readonly hide: () => void;
}

/**
 * Touch and pen tooltip lifecycle shared by the charts: a tap or drag within the plot shows and
 * moves the tooltip, it stays after the finger lifts, an outside tap or a canceled gesture hides
 * it. Mouse pointers keep hovering: move shows, leave hides.
 */
export class ChartTouchTooltip {
  private outsideListener: ((event: PointerEvent) => void) | null = null;

  constructor(private readonly options: ChartTouchTooltipOptions) {}

  public readonly pointerDown = (event: PointerEvent): void => {
    if (!isDirectPointer(event)) {
      return;
    }

    this.options.showAt(event);
    this.syncOutsideListener();
  };

  public readonly pointerMove = (event: PointerEvent): void => {
    // Direct pointers only move the cursor while the finger or pen is down; touch emits no
    // hover moves, and pen hover must not move a pinned tooltip.
    if (isDirectPointer(event) && event.buttons === 0) {
      return;
    }

    this.options.showAt(event);

    if (isDirectPointer(event)) {
      this.syncOutsideListener();
    }
  };

  public readonly pointerLeave = (event: PointerEvent): void => {
    // Touch and pen emit pointerleave after pointerup; keep the tooltip until a tap elsewhere.
    if (isDirectPointer(event)) {
      return;
    }

    this.hide();
  };

  public readonly pointerCancel = (event: PointerEvent): void => {
    if (isDirectPointer(event)) {
      this.hide();
    }
  };

  public detach(): void {
    if (this.outsideListener === null) {
      return;
    }

    this.options.host.ownerDocument.removeEventListener('pointerdown', this.outsideListener, true);
    this.outsideListener = null;
  }

  private hide(): void {
    this.detach();
    this.options.hide();
  }

  private syncOutsideListener(): void {
    if (!this.options.hasTooltip()) {
      this.detach();

      return;
    }

    if (this.outsideListener !== null) {
      return;
    }

    this.outsideListener = (event: PointerEvent): void => {
      if (event.composedPath().includes(this.options.host)) {
        return;
      }

      this.hide();
    };
    // Capture phase so a tooltip pinned by touch also clears when the tap outside stops bubbling.
    this.options.host.ownerDocument.addEventListener('pointerdown', this.outsideListener, true);
  }
}

export interface ValueAxisInsetOptions {
  readonly tickSize: number;
  readonly gap: number;
  readonly min: number;
}

/** Space left of the plot for value labels: the widest label, the tick and a gap, never below `min`. */
export const valueAxisInset = (labelWidths: readonly number[], options: ValueAxisInsetOptions): number => {
  return Math.max(options.min, Math.ceil(Math.max(0, ...labelWidths) + options.tickSize + options.gap));
};

export interface LabelExtent {
  readonly start: number;
  readonly end: number;
}

/**
 * Picks the labels to draw so that none overlaps: the extent with the smallest `start` is kept, then every
 * extent that starts at least `gap` past the end of the last kept one. Returns the kept input indices in
 * `start` order; never empty for a non-empty input.
 */
export const keepNonOverlapping = (extents: readonly LabelExtent[], gap: number): number[] => {
  const ordered = extents
    .map((extent, index) => ({extent, index}))
    .sort((first, second) => first.extent.start - second.extent.start);
  const kept: number[] = [];
  let lastEnd = Number.NEGATIVE_INFINITY;

  for (const {extent, index} of ordered) {
    if (kept.length === 0 || extent.start >= lastEnd + gap) {
      kept.push(index);
      lastEnd = extent.end;
    }
  }

  return kept;
};

/**
 * Indices of the ticks to draw on a value axis `lineHeight` pixels per label. Only labelled ticks compete for
 * space; the topmost labelled tick always stays. Unlabelled ticks (a hidden zero) stay as plain grid lines.
 */
export const fitValueTicks = (
  ticks: readonly number[],
  toY: (value: number) => number,
  lineHeight: number,
  isLabelled: (value: number) => boolean = () => true,
): number[] => {
  const labelled = ticks.flatMap((tick, index) => isLabelled(tick) ? [index] : []);
  const extents = labelled.map((index) => {
    const y = toY(ticks[index] ?? 0);

    return {start: y - lineHeight / 2, end: y + lineHeight / 2};
  });
  const kept = new Set(keepNonOverlapping(extents, 0).map((position) => labelled[position]));

  return ticks.flatMap((tick, index) => !isLabelled(tick) || kept.has(index) ? [index] : []);
};

const readBoxWidth = (node: Partial<SVGTextContentElement>): number => {
  try {
    return typeof node.getBBox === 'function' ? node.getBBox().width : 0;
  } catch {
    // Some engines throw for text that is not rendered (a chart drawn while hidden).
    return 0;
  }
};

/**
 * Rendered width of each SVG text; 0 where the environment cannot measure (no layout). The larger of the
 * advance length and the bounding box is used: Firefox draws the box 1-2 px wider than the advance length.
 */
export const measureTextWidths = (nodes: readonly Element[]): number[] => {
  return nodes.map((node) => {
    const measurable = node as Partial<SVGTextContentElement>;
    const advance = typeof measurable.getComputedTextLength === 'function' ? measurable.getComputedTextLength() : 0;

    return Math.max(advance, readBoxWidth(measurable));
  });
};

export interface CenteredLabel {
  /** Index into the input arrays. */
  readonly index: number;
  /** Center after sliding the label inside the bounds. */
  readonly center: number;
}

/**
 * Fits centered labels into a row: each center is slid so the label's box stays inside `bounds` (a label wider
 * than the bounds is centered on them), then labels closer than `gap` to a kept neighbor are dropped. Returns the
 * kept labels in left-to-right order; never empty for a non-empty input.
 */
export const fitCenteredLabels = (
  centers: readonly number[],
  widths: readonly number[],
  bounds: {readonly min: number; readonly max: number},
  gap: number,
): CenteredLabel[] => {
  const slid = centers.map((center, index) => {
    const half = (widths[index] ?? 0) / 2;

    return Math.max(bounds.min + half, Math.min(center, bounds.max - half));
  });
  const kept = keepNonOverlapping(
    slid.map((center, index) => ({start: center - (widths[index] ?? 0) / 2, end: center + (widths[index] ?? 0) / 2})),
    gap,
  );

  return kept.map((index) => ({index, center: slid[index] ?? 0}));
};

/** Computed line height of an axis label in pixels. */
const readLabelLineHeight = (label: Element): number => {
  const height = Number.parseFloat(getComputedStyle(label).lineHeight);

  return Number.isFinite(height) && height > 0 ? height : FALLBACK_LABEL_LINE_HEIGHT;
};

/**
 * Line height of an axis label, read off a one-label probe in the axis part so the CSS role decides it. The probe
 * is removed again.
 */
export const probeLabelLineHeight = (svg: SVGSVGElement): number => {
  const group = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'g');
  const label = svg.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'text');

  group.setAttribute('part', 'axis');
  group.append(label);
  svg.append(group);

  const height = readLabelLineHeight(label);

  group.remove();

  return height;
};

/** The topmost value label is centered on the top tick, so the plot needs half a label line above it. */
export const topInset = (base: number, labelHeight: number): number => Math.max(base, Math.ceil(labelHeight / 2));
