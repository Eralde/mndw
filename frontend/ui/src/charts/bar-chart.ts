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
  buildBarAriaLabel,
  filterFinitePoints,
  fitCenteredLabels,
  fitValueTicks,
  formatClockTime,
  formatNumber,
  getNiceUpperLimit,
  measureTextWidths,
  probeLabelLineHeight,
  resolveChartColor,
  topInset,
  valueAxisInset,
} from './chart-utils.js';
import type {
  MndwChartColor,
  MndwChartPoint,
  MndwChartTimeFormatter,
  MndwChartTooltipContent,
  MndwChartTooltipContext,
  MndwChartTooltipFormatter,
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

export const MNDW_BAR_CHART_TAG = 'mndw-bar-chart';

interface TooltipState {
  left: number;
  top: number;
  anchorX: number;
  anchorY: number;
  chartWidth: number;
  bottomLimit: number;
  horizontalOffset: number;
  time: string;
  value: string;
  content?: MndwChartTooltipContent;
}

interface ChartSize {
  width: number;
  height: number;
}

export class MndwBarChart extends LitElement {
  public static override readonly shadowRootOptions: ShadowRootInit = {mode: 'open'};

  public static properties: PropertyDeclarations = {
    points: {attribute: false},
    valueDomain: {attribute: false},
    emptyLabel: {type: String, attribute: 'empty-label'},
    valueLabel: {type: String, attribute: 'value-label'},
    valueFormatter: {attribute: false},
    axisFormatter: {attribute: false},
    timeFormatter: {attribute: false},
    tooltipFormatter: {attribute: false},
    color: {type: String, reflect: true},
  };

  public static styles = [
    chartFrameStyles,
    css`
      [part='hover-band'] {
        fill: color-mix(in srgb, var(--mndw-text) 12%, transparent);
        opacity: 0;
        pointer-events: none;
      }

      [part='hover-band'][data-active] {
        opacity: 1;
      }

      .tooltip {
        min-width: 6.25rem;
      }

      svg {
        touch-action: pan-y;
      }
    `,
  ];

  declare public points: readonly MndwChartPoint[];
  declare public valueDomain: MndwChartValueDomain | undefined;
  declare public emptyLabel: string | undefined;
  declare public valueLabel: string | undefined;
  declare public valueFormatter: MndwChartValueFormatter;
  declare public axisFormatter: MndwChartValueFormatter | undefined;
  declare public timeFormatter: MndwChartTimeFormatter;
  declare public tooltipFormatter: MndwChartTooltipFormatter | undefined;
  declare public color: MndwChartColor;

  private tooltipState: TooltipState | null = null;
  private formatterErrorLogged = false;
  private hoverBand: d3.Selection<SVGRectElement, unknown, null, undefined> | null = null;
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
  private readonly frame = new ChartFrameController(
    this,
    (size): void => {
      this.drawChart(size);
    },
  );

  constructor() {
    super();

    this.points = [];
    this.valueDomain = undefined;
    this.valueFormatter = formatNumber;
    this.axisFormatter = undefined;
    this.timeFormatter = formatClockTime;
    this.color = 'accent';
    this.emptyLabelState = createLocalizedProperty<string | undefined>(this, 'emptyLabel', 'empty-label');
    this.valueLabelState = createLocalizedProperty<string | undefined>(this, 'valueLabel', 'value-label');
    this.ariaLabelState = createGeneratedAttribute(this, 'aria-label');
  }

  protected override render(): TemplateResult {
    const hasValidPoints = filterFinitePoints(this.points).length > 0;
    const tooltip = this.tooltipState;

    return renderChartFrame({
      hasContent: hasValidPoints,
      emptyLabel: this.emptyLabel ?? getMndwUiText('chart.empty'),
      tooltip,
      tooltipBody: tooltip === null
        ? ''
        : tooltip.content === undefined
        ? html`
          <div>${tooltip.time}</div>
          <div>${this.valueLabel ?? getMndwUiText('chart.values')}: <strong>${tooltip.value}</strong></div>
        `
        : html`
          <div>${tooltip.content.title ?? tooltip.time}</div>
          ${tooltip.content.rows.map((item) => html`<div>${item.label}: <strong>${item.value}</strong></div>`)}
        `,
    });
  }

  protected override willUpdate(changedProperties: Map<PropertyKey, unknown>): void {
    if (
      changedProperties.has('points')
      || changedProperties.has('valueDomain')
      || changedProperties.has('emptyLabel')
      || changedProperties.has('valueLabel')
      || changedProperties.has('valueFormatter')
      || changedProperties.has('axisFormatter')
      || changedProperties.has('timeFormatter')
      || changedProperties.has('tooltipFormatter')
      || changedProperties.has('color')
    ) {
      this.tooltipState = null;

      this.touchTooltip.detach();
    }
  }

  protected override updated(changedProperties: Map<PropertyKey, unknown>): void {
    if (
      changedProperties.has('points')
      || changedProperties.has('valueDomain')
      || changedProperties.has('emptyLabel')
      || changedProperties.has('valueLabel')
      || changedProperties.has('valueFormatter')
      || changedProperties.has('axisFormatter')
      || changedProperties.has('timeFormatter')
      || changedProperties.has('tooltipFormatter')
      || changedProperties.has('color')
      || this.frame.plotElement === null
    ) {
      this.updateAccessibilityLabel();
      this.drawChart();
    }

    this.updateTooltipPosition();
  }

  public override disconnectedCallback(): void {
    this.formatterErrorLogged = false;

    this.touchTooltip.detach();
    super.disconnectedCallback();
  }

  public override connectedCallback(): void {
    super.connectedCallback();
    this.touchTooltip.attach();
  }

  private updateAccessibilityLabel(): void {
    this.ariaLabelState.setGenerated(buildBarAriaLabel(
      this.points,
      this.valueLabel ?? getMndwUiText('chart.values'),
      this.emptyLabel ?? getMndwUiText('chart.empty'),
      this.valueFormatter,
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

    this.frame.observeContainer(container);
    this.frame.disconnectPlot();

    const hadTooltip = this.tooltipState !== null;

    this.tooltipState = null;

    this.touchTooltip.detach();

    if (hadTooltip) {
      this.requestUpdate();
    }

    const svgElement = container.querySelector<SVGSVGElement>('svg');
    const validPoints = filterFinitePoints(this.points).sort((first, second) => first.time - second.time);

    if (svgElement === null || validPoints.length === 0) {
      return;
    }

    const rect = container.getBoundingClientRect();
    const width = size?.width || rect.width || 400;
    const height = size?.height || rect.height || 200;
    const isSmall = width < 300;
    const right = isSmall ? 10 : 15;
    const maxValue = Math.max(...validPoints.map((point) => point.value), 1);
    const lowerLimit = this.valueDomain?.min ?? 0;
    const upperLimit = this.valueDomain?.max ?? getNiceUpperLimit(maxValue);
    const svg = d3.select(svgElement)
      .attr('width', width)
      .attr('height', height);

    svg.selectAll('*').remove();

    const lineHeight = probeLabelLineHeight(svgElement);
    const vertical = isSmall
      ? {top: topInset(15, lineHeight), bottom: 25}
      : {top: topInset(20, lineHeight), bottom: 30};
    const innerHeight = Math.max(height - vertical.top - vertical.bottom, 1);
    const yScale = d3.scaleLinear()
      .domain([lowerLimit, upperLimit])
      .range([innerHeight, 0]);
    const valueAxis = this.fitValueAxis(svg, yScale, lineHeight);
    const margin = {...vertical, right, left: valueAxis.inset};
    const innerWidth = Math.max(width - margin.left - margin.right, 1);
    const xScale = d3.scaleBand<string>()
      .domain(validPoints.map((_point, index) => String(index)))
      .range([0, innerWidth])
      .padding(0.15);
    const group = svg.append('g')
      .attr('transform', `translate(${margin.left}, ${margin.top})`);
    const grid = group.append('g')
      .attr('part', 'grid')
      .call(
        d3.axisLeft(yScale)
          .tickValues(valueAxis.tickValues)
          .tickSize(-innerWidth)
          .tickFormat(() => ''),
      );

    grid.select('.domain').remove();

    const yAxis = group.append('g')
      .attr('part', 'axis')
      .call(this.valueAxisGenerator(yScale, valueAxis.tickValues));

    yAxis.select('.domain').remove();

    const resolvedColor = resolveChartColor(this.color);

    const hoverBand = group.append('rect')
      .attr('part', 'hover-band')
      .attr('y', 0)
      .attr('height', innerHeight);

    this.hoverBand = hoverBand;

    for (const [index, point] of validPoints.entries()) {
      const barX = xScale(String(index)) ?? 0;

      group.append('rect')
        .attr('data-bar', 'true')
        .attr('data-color', resolvedColor)
        .attr('x', barX)
        .attr('y', yScale(point.value))
        .attr('width', xScale.bandwidth())
        .attr('height', yScale(lowerLimit) - yScale(point.value))
        .style('fill', `var(--mndw-${resolvedColor})`);
    }

    const tickCount = Math.min(validPoints.length, 5);
    const tickStep = Math.max(Math.ceil(validPoints.length / tickCount), 1);
    const tickIndices: number[] = [];

    for (let index = 0; index < validPoints.length && tickIndices.length < tickCount; index += tickStep) {
      tickIndices.push(index);
    }

    if (
      tickIndices[tickIndices.length - 1] !== validPoints.length - 1
      && validPoints.length > 1
    ) {
      tickIndices[tickIndices.length - 1] = validPoints.length - 1;
    }

    const xAxis = group.append('g')
      .attr('part', 'axis')
      .attr('transform', `translate(0, ${innerHeight})`);

    const timeLabels = xAxis.selectAll<SVGTextElement, number>('text')
      .data(tickIndices)
      .enter()
      .append('text')
      .attr('x', (index) => (xScale(String(index)) ?? 0) + xScale.bandwidth() / 2)
      .attr('dy', '1.2em')
      .style('text-anchor', 'middle')
      .text((index) => {
        const point = validPoints[index];

        return point === undefined ? '' : this.timeFormatter(point.time);
      });

    this.fitTimeLabels(
      timeLabels,
      {
        min: -margin.left + TIME_LABEL_EDGE_GAP,
        max: width - margin.left - TIME_LABEL_EDGE_GAP,
      },
    );

    const overlay = group.append('rect')
      .attr('width', innerWidth)
      .attr('height', innerHeight)
      .attr('fill', 'transparent')
      .style('cursor', 'crosshair');

    const updateTooltip = (event: PointerEvent): void => {
      const groupNode = group.node();

      if (groupNode === null) {
        return;
      }

      const [pointerX, pointerY] = d3.pointer(event, groupNode);

      if (pointerX < 0 || pointerX > innerWidth || pointerY < 0 || pointerY > innerHeight) {
        this.hideTooltip();

        return;
      }

      const step = xScale.step();
      const firstBarX = xScale(String(0)) ?? 0;
      const bandOffset = (step - xScale.bandwidth()) / 2;
      const index = Math.min(
        Math.max(Math.floor((pointerX - firstBarX + bandOffset) / step), 0),
        validPoints.length - 1,
      );
      const point = validPoints[index];

      if (point === undefined) {
        return;
      }

      const barX = xScale(String(index)) ?? 0;
      const bandWidth = step;
      const bandX = Math.max(0, barX - ((bandWidth - xScale.bandwidth()) / 2));

      hoverBand
        .attr('x', bandX)
        .attr('width', Math.min(bandWidth, innerWidth - bandX))
        .attr('data-active', '');

      const label = this.valueLabel ?? getMndwUiText('chart.values');
      const context: MndwChartTooltipContext = {
        time: point.time,
        samples: [{seriesId: 'value', label, value: point.value, time: point.time}],
      };
      const content = this.formatTooltip(context);

      if (content === null) {
        this.tooltipState = null;

        this.touchTooltip.detach();
        this.requestUpdate();

        return;
      }

      this.tooltipState = {
        left: pointerX + margin.left + 8,
        top: pointerY - 30,
        anchorX: pointerX + margin.left,
        anchorY: pointerY,
        chartWidth: width,
        bottomLimit: height,
        horizontalOffset: 8,
        time: this.timeFormatter(point.time),
        value: this.valueFormatter(point.value),
        ...(content === undefined ? {} : {content}),
      };

      this.requestUpdate();
    };

    this.showTooltipAtPointer = updateTooltip;

    overlay.on('pointerdown.chart', this.touchTooltip.pointerDown);
    overlay.on('pointermove.chart', this.touchTooltip.pointerMove);
    overlay.on('pointerleave.chart', this.touchTooltip.pointerLeave);
    overlay.on('pointercancel.chart', this.touchTooltip.pointerCancel);

    this.frame.setPlot(
      svgElement,
      (): void => {
        overlay.on('.chart', null);

        this.showTooltipAtPointer = null;
        this.hoverBand = null;
      },
    );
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
    lineHeight: number,
  ): {tickValues: number[]; inset: number} {
    const candidates = yScale.ticks(3);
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

  /**
   * Keeps the centered time labels inside `bounds` (plot coordinates of the SVG edges, less the edge gap) by sliding
   * the edge ones inward, then drops every label that would touch a kept neighbor.
   */
  private fitTimeLabels(
    labels: d3.Selection<SVGTextElement, number, SVGGElement, unknown>,
    bounds: {min: number; max: number},
  ): void {
    const nodes = labels.nodes();
    const kept = fitCenteredLabels(
      nodes.map((node) => Number(node.getAttribute('x'))),
      this.measureAxisLabels('time'),
      bounds,
      TIME_LABEL_GAP,
    );
    const keptIndices = new Set(kept.map((label) => label.index));

    for (const {index, center} of kept) {
      nodes[index]?.setAttribute('x', String(center));
    }

    for (const [index, node] of nodes.entries()) {
      if (!keptIndices.has(index)) {
        node.remove();
      }
    }
  }

  /** Widths of the rendered labels of one axis, in render order; the only DOM measurement of the chart. */
  protected measureAxisLabels(axis: 'value' | 'time'): number[] {
    const group = this.renderRoot.querySelectorAll('[part="axis"]')[axis === 'value' ? 0 : 1];

    return measureTextWidths([...group?.querySelectorAll('text') ?? []]);
  }

  private hideTooltip(): void {
    this.hoverBand?.attr('data-active', null);

    this.formatterErrorLogged = false;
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

    const top = Math.min(Math.max(state.anchorY - 30, 0), Math.max(0, state.bottomLimit - height));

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
    'mndw-bar-chart': MndwBarChart;
  }
}
