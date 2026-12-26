import {LitElement, type PropertyDeclarations, type TemplateResult, css, html} from 'lit';
import * as d3 from 'd3';
import type {NumberValue} from 'd3';
import {
  AXIS_LABEL_GAP,
  AXIS_TICK_SIZE,
  ChartTouchTooltip,
  MIN_VALUE_AXIS_INSET,
  TIME_LABEL_EDGE_GAP,
  TIME_LABEL_GAP,
  buildLineAriaLabel,
  filterFinitePoints,
  fitCenteredLabels,
  fitValueTicks,
  formatClockTime,
  formatNumber,
  getNiceUpperLimit,
  measureTextWidths,
  probeLabelLineHeight,
  resolveDomain,
  splitFinitePoints,
  topInset,
  valueAxisInset,
} from './chart-utils.js';
import type {
  MndwChartBand,
  MndwChartBandPoint,
  MndwChartColor,
  MndwChartDomain,
  MndwChartPoint,
  MndwChartSeries,
  MndwChartTimeFormatter,
  MndwChartTooltipContent,
  MndwChartTooltipContext,
  MndwChartTooltipFormatter,
  MndwChartTooltipSample,
  MndwChartValueDomain,
  MndwChartValueFormatter,
} from './chart-types.js';
import {ChartFrameController} from './chart-frame-controller.js';
import {chartFrameStyles, measureChartTooltip, renderChartFrame} from './chart-frame.js';
import {getMndwUiText} from '../i18n.js';
import {LocaleController} from '../locale-controller.js';
import {
  type GeneratedAttributeState,
  type LocalizedPropertyState,
  createGeneratedAttribute,
  createLocalizedProperty,
} from '../localized-property.js';

export const MNDW_LINE_CHART_TAG = 'mndw-line-chart';

interface TooltipSeriesValue {
  label: string;
  value: string;
}

interface TooltipState {
  left: number;
  top: number;
  anchorX: number;
  anchorY: number;
  chartWidth: number;
  topMin: number;
  bottomLimit: number;
  horizontalOffset: number;
  time: string;
  values: TooltipSeriesValue[];
  content?: MndwChartTooltipContent;
}

interface ChartSize {
  width: number;
  height: number;
}

const colorVariable = (color: MndwChartColor): string => {
  return `var(--mndw-${color})`;
};

const pointerPosition = (event: PointerEvent, element: SVGSVGElement): [number, number] => {
  const rect = element.getBoundingClientRect();

  return [event.clientX - rect.left, event.clientY - rect.top];
};

const resolveValueTicks = (value: number | undefined): number | undefined => {
  return value === undefined || !Number.isFinite(value) || value < 1 ? undefined : value;
};

const FRAME_LABEL_GAP = AXIS_LABEL_GAP;
const FRAME_LABEL_INSET = FRAME_LABEL_GAP * 2;
const FRAME_EDGE_INSET = 0.5;

export class MndwLineChart extends LitElement {
  public static override readonly shadowRootOptions: ShadowRootInit = {mode: 'open'};

  public static properties: PropertyDeclarations = {
    series: {attribute: false},
    bands: {attribute: false},
    domain: {attribute: false},
    valueDomain: {attribute: false},
    valueTicks: {type: Number, attribute: 'value-ticks'},
    valueAxis: {type: Boolean, attribute: 'value-axis', reflect: true},
    frame: {type: Boolean, reflect: true},
    emptyLabel: {type: String, attribute: 'empty-label'},
    valueLabel: {type: String, attribute: 'value-label'},
    valueFormatter: {attribute: false},
    axisFormatter: {attribute: false},
    timeFormatter: {attribute: false},
    tooltipFormatter: {attribute: false},
  };

  public static styles = [
    chartFrameStyles,
    css`
      .tooltip {
        min-width: 7.5rem;
      }

      svg {
        touch-action: pan-y;
      }
    `,
  ];

  declare public series: readonly MndwChartSeries[];
  declare public bands: readonly MndwChartBand[];
  declare public domain: MndwChartDomain | undefined;
  declare public valueDomain: MndwChartValueDomain | undefined;
  declare public valueTicks: number | undefined;
  declare public valueAxis: boolean;
  declare public frame: boolean;
  declare public emptyLabel: string | undefined;
  declare public valueLabel: string | undefined;
  declare public valueFormatter: MndwChartValueFormatter;
  declare public axisFormatter: MndwChartValueFormatter | undefined;
  declare public timeFormatter: MndwChartTimeFormatter;
  declare public tooltipFormatter: MndwChartTooltipFormatter | undefined;

  private tooltipState: TooltipState | null = null;
  private lastPointerPosition: [number, number] | null = null;
  private formatterErrorLogged = false;
  private cursorLine: d3.Selection<SVGLineElement, unknown, null, undefined> | null = null;
  private showTooltipAtPointer: ((event: PointerEvent) => void) | null = null;
  private readonly touchTooltip = new ChartTouchTooltip({
    host: this,
    hasTooltip: (): boolean => this.tooltipState !== null,
    showAt: (event): void => {
      this.showTooltipAtPointer?.(event);
    },
    hide: (): void => {
      this.hideTooltip();
    },
  });
  private readonly emptyLabelState: LocalizedPropertyState<string | undefined>;
  private readonly valueLabelState: LocalizedPropertyState<string | undefined>;
  private readonly ariaLabelState: GeneratedAttributeState;
  private readonly localeController = new LocaleController(
    this,
    {
      applyLocale: (): void => {
        this.applyLocale();
      },
    },
  );
  private readonly frameController = new ChartFrameController(
    this,
    (size): void => {
      this.drawChart(size);
    },
  );

  constructor() {
    super();

    this.series = [];
    this.bands = [];
    this.domain = undefined;
    this.valueTicks = undefined;
    this.valueAxis = false;
    this.frame = false;
    this.valueFormatter = formatNumber;
    this.axisFormatter = undefined;
    this.timeFormatter = formatClockTime;
    this.emptyLabelState = createLocalizedProperty<string | undefined>(this, 'emptyLabel', 'empty-label');
    this.valueLabelState = createLocalizedProperty<string | undefined>(this, 'valueLabel', 'value-label');
    this.ariaLabelState = createGeneratedAttribute(this, 'aria-label');
  }

  protected override render(): TemplateResult {
    const validSeries = this.series.some((item) => filterFinitePoints(item.data).length > 0)
      || this.bands.some((item) => item.data.length > 0);
    const tooltip = this.tooltipState;

    return renderChartFrame({
      hasContent: validSeries,
      emptyLabel: this.emptyLabel ?? getMndwUiText('chart.empty'),
      tooltip,
      tooltipBody: tooltip === null
        ? ''
        : tooltip.content === undefined
        ? html`
          <div>${tooltip.time}</div>
          ${tooltip.values.map((item) => html`<div>${item.label}: <strong>${item.value}</strong></div>`)}
        `
        : html`
          <div>${tooltip.content.title ?? tooltip.time}</div>
          ${tooltip.content.rows.map((item) => html`<div>${item.label}: <strong>${item.value}</strong></div>`)}
        `,
    });
  }

  protected override willUpdate(changedProperties: Map<PropertyKey, unknown>): void {
    if (
      changedProperties.has('series')
      || changedProperties.has('bands')
      || changedProperties.has('domain')
      || changedProperties.has('valueDomain')
      || changedProperties.has('valueTicks')
      || changedProperties.has('valueAxis')
      || changedProperties.has('frame')
      || changedProperties.has('emptyLabel')
      || changedProperties.has('valueLabel')
      || changedProperties.has('valueFormatter')
      || changedProperties.has('axisFormatter')
      || changedProperties.has('timeFormatter')
      || changedProperties.has('tooltipFormatter')
    ) {
      const hasValidSeries = this.series.some((item) => filterFinitePoints(item.data).length > 0)
        || this.bands.some((item) => item.data.length > 0);

      if (this.lastPointerPosition === null || !hasValidSeries) {
        this.tooltipState = null;
      }

      if (!hasValidSeries) {
        this.lastPointerPosition = null;

        this.touchTooltip.detach();
      }
    }
  }

  protected override updated(changedProperties: Map<PropertyKey, unknown>): void {
    if (
      changedProperties.has('series')
      || changedProperties.has('bands')
      || changedProperties.has('domain')
      || changedProperties.has('valueDomain')
      || changedProperties.has('valueTicks')
      || changedProperties.has('valueAxis')
      || changedProperties.has('frame')
      || changedProperties.has('emptyLabel')
      || changedProperties.has('valueLabel')
      || changedProperties.has('valueFormatter')
      || changedProperties.has('axisFormatter')
      || changedProperties.has('timeFormatter')
      || changedProperties.has('tooltipFormatter')
      || this.frameController.plotElement === null
    ) {
      this.updateAccessibilityLabel();
      this.drawChart();
    }

    this.updateTooltipPosition();
  }

  public override disconnectedCallback(): void {
    this.lastPointerPosition = null;
    this.formatterErrorLogged = false;

    this.touchTooltip.detach();
    super.disconnectedCallback();
  }

  public override connectedCallback(): void {
    super.connectedCallback();
    this.touchTooltip.attach();
  }

  private updateAccessibilityLabel(): void {
    this.ariaLabelState.setGenerated(buildLineAriaLabel(
      this.series,
      this.emptyLabel ?? getMndwUiText('chart.empty'),
      this.valueFormatter,
      this.valueLabelState.dirty ? this.valueLabel : undefined,
    ));
  }

  private applyLocale(): void {
    this.emptyLabelState.setGenerated(getMndwUiText('chart.empty'));
    this.valueLabelState.setGenerated(getMndwUiText('chart.values'));
  }

  // eslint-disable-next-line max-lines-per-function -- D3 rendering keeps chart geometry local.
  private drawChart(size?: ChartSize): void {
    const container = this.renderRoot.querySelector<HTMLElement>('.container');

    if (container === null) {
      return;
    }

    this.frameController.observeContainer(container);
    this.frameController.disconnectPlot();

    const svgElement = container.querySelector<SVGSVGElement>('svg');
    const validSeries = this.series.filter((item) => filterFinitePoints(item.data).length > 0);
    const validBands = this.bands.filter((item) => item.data.length > 0);

    if (svgElement === null || (validSeries.length === 0 && validBands.length === 0)) {
      return;
    }

    const rect = container.getBoundingClientRect();
    const width = size?.width || rect.width || 400;
    const height = size?.height || rect.height || 200;
    const isSmall = width < 400;
    const frameMode = this.frame;
    const right = isSmall ? 40 : 60;
    const allPoints = validSeries.length > 0
      ? validSeries.flatMap((item) => filterFinitePoints(item.data))
      : validBands.flatMap((item) => item.data.map((point) => ({time: point.time, value: point.max})));
    const resolvedDomain = resolveDomain(allPoints, this.domain);

    if (resolvedDomain === null) {
      return;
    }

    const maxValue = Math.max(...allPoints.map((point) => point.value), 1);
    const lowerLimit = this.valueDomain?.min ?? 0;
    const upperLimit = this.valueDomain?.max ?? getNiceUpperLimit(maxValue);
    const svg = d3.select(svgElement)
      .attr('width', width)
      .attr('height', height);

    svg.selectAll('*').remove();

    const lineHeight = probeLabelLineHeight(svgElement);
    const vertical = isSmall
      ? {top: topInset(6, lineHeight), bottom: 22}
      : {top: topInset(10, lineHeight), bottom: 30};
    const yScale = d3.scaleLinear()
      .domain([lowerLimit, upperLimit])
      .range([Math.max(height - vertical.bottom, vertical.top + 1), vertical.top]);
    const valueTicks = resolveValueTicks(this.valueTicks) ?? (isSmall ? 2 : 4);
    const valueAxis = frameMode
      ? {tickValues: [], inset: FRAME_EDGE_INSET}
      : this.fitValueAxis(svg, yScale, valueTicks, lineHeight);
    const padding = frameMode
      ? {...vertical, right: FRAME_EDGE_INSET, left: FRAME_EDGE_INSET}
      : {...vertical, right, left: valueAxis.inset};
    const xScale = d3.scaleTime()
      .domain([new Date(resolvedDomain.start), new Date(resolvedDomain.end)])
      .range([padding.left, Math.max(width - padding.right, padding.left + 1)]);

    const lineGenerator = d3.line<MndwChartPoint>()
      .x((point) => xScale(point.time))
      .y((point) => yScale(point.value))
      .curve(d3.curveMonotoneX);
    const areaGenerator = d3.area<MndwChartPoint>()
      .x((point) => xScale(point.time))
      .y0(yScale(lowerLimit))
      .y1((point) => yScale(point.value))
      .curve(d3.curveMonotoneX);

    for (const item of validSeries) {
      const color = colorVariable(item.color);
      const segments = item.segments?.map((segment) => filterFinitePoints(segment.data))
        ?? splitFinitePoints(item.data);

      for (const segment of segments.filter((candidate) => candidate.length > 0)) {
        if (item.fill) {
          svg.append('path')
            .attr('data-color', item.color)
            .style('fill', `color-mix(in srgb, ${color} 15%, transparent)`)
            .attr('d', areaGenerator(segment));
        }

        svg.append('path')
          .attr('data-color', item.color)
          .style('fill', 'none')
          .style('stroke', color)
          .attr('stroke-width', 2)
          .attr('d', lineGenerator(segment));
      }
    }

    for (const band of validBands) {
      const bandArea = d3.area<MndwChartBandPoint>()
        .x((point) => xScale(point.time))
        .y0((point) => yScale(point.min))
        .y1((point) => yScale(point.max))
        .curve(d3.curveMonotoneX);

      svg.append('path')
        .attr('data-band', band.id)
        .style('fill', `color-mix(in srgb, ${colorVariable(band.color)} 15%, transparent)`)
        .attr('d', bandArea(band.data));
    }

    if (frameMode) {
      this.drawFrame(svg, width, padding.top, height - padding.bottom, upperLimit);
    } else {
      svg.append('g')
        .attr('part', 'grid')
        .attr('transform', `translate(${padding.left}, 0)`)
        .call(
          d3.axisLeft(yScale)
            .tickValues(valueAxis.tickValues)
            .tickFormat(() => '')
            .tickSize(-(width - padding.left - padding.right)),
        );

      svg.append('g')
        .attr('part', 'axis')
        .attr('data-value-axis', this.valueAxis ? '' : null)
        .attr('transform', `translate(${padding.left}, 0)`)
        .call(this.valueAxisGenerator(yScale, valueAxis.tickValues));
    }

    const timeTicks = xScale.domain();
    const timeAxis = d3.axisBottom(xScale)
      .tickValues(timeTicks)
      .tickFormat((value: Date | NumberValue) => {
        const epochMs = value instanceof Date ? value.getTime() : value.valueOf();

        return this.timeFormatter(epochMs);
      });

    if (frameMode) {
      timeAxis.tickSize(0);
    }

    const xAxis = svg.append('g')
      .attr('part', 'axis')
      .attr('data-frame-axis', frameMode ? 'time' : null)
      .attr('transform', `translate(0, ${height - padding.bottom})`)
      .call(timeAxis);
    // Keep endpoint labels within the SVG and drop one when they cannot fit without overlap.
    const timeCenters = timeTicks.map((tick) => xScale(tick));
    const keptTimeLabels = fitCenteredLabels(
      timeCenters,
      this.measureAxisLabels('time'),
      {min: TIME_LABEL_EDGE_GAP, max: width - TIME_LABEL_EDGE_GAP},
      TIME_LABEL_GAP,
    );

    xAxis.selectAll<SVGGElement, unknown>('.tick').each((_tick, index, ticks) => {
      const kept = keptTimeLabels.find((label) => label.index === index);

      if (kept === undefined) {
        ticks[index]?.remove();
      } else if (frameMode) {
        const edge = index === 0 ? padding.left : width - padding.right;
        const tickPosition = Math.round(timeCenters[index] ?? 0);
        const text = ticks[index]?.querySelector('text');

        text?.setAttribute('x', String(edge - tickPosition));
        text?.setAttribute('text-anchor', index === 0 ? 'start' : 'end');
      } else {
        // Only the label slides; the tick mark stays on the domain end it labels.
        ticks[index]?.querySelector('text')?.setAttribute('x', String(kept.center - (timeCenters[index] ?? 0)));
      }
    });

    if (frameMode) {
      xAxis.select('.domain').remove();
      xAxis.selectAll('.tick line').remove();
    }

    const overlay = svg.append('rect')
      .attr('x', padding.left)
      .attr('y', padding.top)
      .attr('width', Math.max(width - padding.left - padding.right, 1))
      .attr('height', Math.max(height - padding.top - padding.bottom, 1))
      .attr('fill', 'transparent')
      .style('cursor', 'crosshair');

    const cursorLine = svg.append('line')
      .style('stroke', 'var(--mndw-text-subtle)')
      .attr('pointer-events', 'none')
      .attr('stroke-width', 1)
      .attr('stroke-dasharray', '2,2')
      .attr('y1', padding.top)
      .attr('y2', height - padding.bottom)
      .style('display', 'none');

    this.cursorLine = cursorLine;

    const updateTooltipAtPosition = (pointerX: number, pointerY: number): void => {
      if (
        pointerX < padding.left
        || pointerX > width - padding.right
        || pointerY < padding.top
        || pointerY > height - padding.bottom
      ) {
        this.hideTooltip();

        return;
      }

      this.lastPointerPosition = [pointerX, pointerY];

      const hoverTime = xScale.invert(pointerX);
      const samples: MndwChartTooltipSample[] = validSeries.map((item) => {
        const points = filterFinitePoints(item.data);
        const closest = points.reduce((current, point) => {
          return Math.abs(point.time - hoverTime.getTime()) < Math.abs(current.time - hoverTime.getTime())
            ? point
            : current;
        });

        return {
          seriesId: item.id,
          label: item.label ?? item.id,
          value: closest.value,
          time: closest.time,
        };
      });
      const values = samples.map((sample) => ({
        label: sample.label,
        value: this.valueFormatter(sample.value),
      }));

      cursorLine
        .style('display', null)
        .attr('x1', pointerX)
        .attr('x2', pointerX);

      const context: MndwChartTooltipContext = {time: hoverTime.getTime(), samples};
      const content = this.formatTooltip(context);

      if (content === null) {
        this.tooltipState = null;

        this.touchTooltip.detach();
        this.requestUpdate();

        return;
      }

      this.tooltipState = {
        left: pointerX + 12,
        top: pointerY - 30,
        anchorX: pointerX,
        anchorY: pointerY,
        chartWidth: width,
        topMin: padding.top,
        bottomLimit: height - padding.bottom,
        horizontalOffset: 12,
        time: this.timeFormatter(hoverTime.getTime()),
        values,
        ...(content === undefined ? {} : {content}),
      };

      this.requestUpdate();
    };

    const updateTooltip = (event: PointerEvent): void => {
      const [pointerX, pointerY] = pointerPosition(event, svgElement);

      updateTooltipAtPosition(pointerX, pointerY);
    };

    this.showTooltipAtPointer = updateTooltip;

    overlay.on('pointerdown.chart', this.touchTooltip.pointerDown);
    overlay.on('pointermove.chart', this.touchTooltip.pointerMove);
    overlay.on('pointerleave.chart', this.touchTooltip.pointerLeave);
    overlay.on('pointercancel.chart', this.touchTooltip.pointerCancel);

    this.frameController.setPlot(
      svgElement,
      (): void => {
        overlay.on('.chart', null);

        this.showTooltipAtPointer = null;
        this.cursorLine = null;
      },
    );

    if (this.lastPointerPosition !== null) {
      updateTooltipAtPosition(...this.lastPointerPosition);
    }
  }

  private valueAxisGenerator(
    yScale: d3.ScaleLinear<number, number>,
    tickValues: readonly number[],
  ): d3.Axis<NumberValue> {
    const format = this.axisFormatter ?? this.valueFormatter;

    return d3.axisLeft(yScale)
      .tickValues(tickValues)
      .tickFormat((value: NumberValue) => format(value.valueOf()));
  }

  /**
   * Draws the candidate value ticks off to the side, measures them, and returns the ticks that fit one label
   * line each with the inset the widest kept label needs.
   */
  private fitValueAxis(
    svg: d3.Selection<SVGSVGElement, unknown, null, undefined>,
    yScale: d3.ScaleLinear<number, number>,
    preferredTicks: number,
    lineHeight: number,
  ): {tickValues: number[]; inset: number} {
    const candidates = yScale.ticks(preferredTicks);
    const probe = svg.append('g')
      .attr('part', 'axis')
      .call(this.valueAxisGenerator(yScale, candidates));
    const widths = this.measureAxisLabels('value');

    probe.remove();

    const kept = fitValueTicks(candidates, yScale, lineHeight);

    return {
      tickValues: kept.map((index) => candidates[index] ?? 0),
      inset: valueAxisInset(
        kept.map((index) => widths[index] ?? 0),
        {
          tickSize: AXIS_TICK_SIZE,
          gap: AXIS_LABEL_GAP,
          min: MIN_VALUE_AXIS_INSET,
        },
      ),
    };
  }

  private drawFrame(
    svg: d3.Selection<SVGSVGElement, unknown, null, undefined>,
    width: number,
    top: number,
    bottom: number,
    upperLimit: number,
  ): void {
    const left = FRAME_EDGE_INSET;
    const right = Math.max(width - FRAME_EDGE_INSET, left + 1);
    const labelX = left + FRAME_LABEL_INSET;

    svg.append('g')
      .attr('part', 'frame-label')
      .append('text')
      .attr('x', labelX)
      .attr('y', top)
      .attr('dominant-baseline', 'middle')
      .style('fill', 'var(--mndw-text-subtle)')
      .style('font', 'var(--mndw-type-micro)')
      .text((this.axisFormatter ?? this.valueFormatter)(upperLimit));

    const labelWidth = this.measureAxisLabels('frame')[0] ?? 0;
    const gapStart = Math.max(left, labelX - FRAME_LABEL_GAP);
    const gapEnd = Math.min(right, labelX + labelWidth + FRAME_LABEL_GAP);

    svg.append('path')
      .attr('part', 'frame')
      .attr('d', `M${left},${top}H${gapStart}M${gapEnd},${top}H${right}V${bottom}H${left}V${top}`)
      .style('fill', 'none')
      .style('stroke', 'var(--mndw-border)')
      .style('stroke-width', 'var(--mndw-border-w)')
      .style('stroke-dasharray', '6,4')
      .style('stroke-linecap', 'round')
      .style('stroke-linejoin', 'round');
  }

  /** Widths of the rendered labels of one axis, in render order; the only DOM measurement of the chart. */
  protected measureAxisLabels(axis: 'value' | 'time' | 'frame'): number[] {
    const group = axis === 'frame'
      ? this.renderRoot.querySelector('[part="frame-label"]')
      : this.frame && axis === 'time'
      ? this.renderRoot.querySelector('[part="axis"][data-frame-axis="time"]')
      : this.renderRoot.querySelectorAll('[part="axis"]')[axis === 'value' ? 0 : 1];

    return measureTextWidths([...group?.querySelectorAll('text') ?? []]);
  }

  private hideTooltip(): void {
    this.lastPointerPosition = null;
    this.formatterErrorLogged = false;

    this.cursorLine?.style('display', 'none');

    this.tooltipState = null;

    this.touchTooltip.detach();
    this.requestUpdate();
  }

  private updateTooltipPosition(): void {
    const tooltip = this.renderRoot.querySelector<HTMLElement>('[part="tooltip"][data-visible]');
    const state = this.tooltipState;

    if (tooltip === null || state === null) {
      return;
    }

    const {width, height} = measureChartTooltip(tooltip);
    let left = state.anchorX + state.horizontalOffset;

    if (left + width > state.chartWidth) {
      left = state.anchorX - width - state.horizontalOffset;
    }

    left = Math.max(0, Math.min(left, state.chartWidth - width));

    const maxTop = Math.max(state.topMin, state.bottomLimit - height);
    const top = Math.min(Math.max(state.anchorY - 30, state.topMin), maxTop);

    if (left === state.left && top === state.top) {
      return;
    }

    this.tooltipState = {...state, left, top};
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  }

  private formatTooltip(context: MndwChartTooltipContext): MndwChartTooltipContent | null | undefined {
    const formatter = this.tooltipFormatter;

    if (formatter === undefined) {
      return undefined;
    }

    try {
      const content = formatter(context);

      this.formatterErrorLogged = false;

      return content;
    } catch (error) {
      if (!this.formatterErrorLogged) {
        console.error('Chart tooltip formatter failed', error);

        this.formatterErrorLogged = true;
      }

      return undefined;
    }
  }
}

declare global {
  // eslint-disable-next-line @typescript-eslint/naming-convention -- augmenting a DOM lib interface
  interface HTMLElementTagNameMap {
    'mndw-line-chart': MndwLineChart;
  }
}
