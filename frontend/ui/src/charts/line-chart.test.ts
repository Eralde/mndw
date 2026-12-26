// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {setMndwUiLocale} from '../i18n.js';
import {defineComponents, reparentElement} from '../testing/index.js';
import {
  renderedLabels,
  resizeContainer,
  stubAxisWidths,
  stubLabelLineHeight,
  textExtent,
  tickTransforms,
  translateOf,
} from './chart-axis.test-support.js';
import {MNDW_LINE_CHART_TAG, MndwLineChart} from './line-chart.js';

defineComponents([MNDW_LINE_CHART_TAG, MndwLineChart]);

afterEach(() => {
  setMndwUiLocale('en');

  document.body.innerHTML = '';

  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(): Promise<MndwLineChart> {
  const element = document.createElement(MNDW_LINE_CHART_TAG);

  document.body.append(element);
  await element.updateComplete;

  return element;
}

const tooltipText = (element: MndwLineChart): string | undefined => {
  return element.shadowRoot?.querySelector('[part="tooltip"]')?.textContent?.replace(/\s+/g, ' ').trim();
};

type ChartPointerEvent = 'pointerdown' | 'pointermove' | 'pointerup' | 'pointerleave' | 'pointercancel';

const dispatchPointer = (target: Element, type: ChartPointerEvent, init: PointerEventInit = {}): void => {
  target.dispatchEvent(new PointerEvent(type, {bubbles: true, composed: true, pointerType: 'mouse', ...init}));
};

const chartOverlay = (element: MndwLineChart): SVGRectElement => {
  const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

  if (overlay === null || overlay === undefined) {
    throw new Error('missing chart pointer overlay');
  }

  return overlay;
};

const tooltipIsVisible = (element: MndwLineChart): boolean => {
  return element.shadowRoot?.querySelector('[part="tooltip"]')?.hasAttribute('data-visible') ?? false;
};

const valueAxisGroup = (element: MndwLineChart): Element | undefined => {
  return element.shadowRoot?.querySelector('[part="axis"]:not([data-frame-axis="time"])') ?? undefined;
};

const valueAxisLabels = (element: MndwLineChart): string[] => {
  return [...valueAxisGroup(element)?.querySelectorAll('.tick text') ?? []].map((node) => node.textContent ?? '');
};

const gridLineCount = (element: MndwLineChart): number => {
  return element.shadowRoot?.querySelectorAll('[part="grid"] .tick').length ?? 0;
};

const uploadSeries = {
  id: 'upload',
  label: 'Upload',
  color: 'accent' as const,
  fill: true,
  data: [
    {time: 1000, value: 100},
    {time: 2000, value: 200},
  ],
};

const downloadSeries = {
  id: 'download',
  label: 'Download',
  color: 'success' as const,
  data: [
    {time: 1000, value: 50},
    {time: 2000, value: 150},
  ],
};

const temperatureSeries = {
  id: 'temperature',
  label: 'Temperature',
  color: 'warning' as const,
  data: [
    {time: 1000, value: 10},
    {time: 2000, value: 20},
  ],
};

// Redraws at a container height that leaves the requested plot height (the overlay's height).
const resizeToPlotHeight = async (element: MndwLineChart, plotHeight: number): Promise<void> => {
  resizeContainer(element, 320, 100);

  element.series = [{...uploadSeries}];
  await element.updateComplete;

  resizeContainer(element, 320, plotHeight + 100 - Number(chartOverlay(element).getAttribute('height')));

  element.series = [{...uploadSeries}];
  await element.updateComplete;
};

// eslint-disable-next-line max-lines-per-function -- element behavior cases stay together.
describe('<mndw-line-chart>', () => {
  it('does not set host attributes during custom-element construction', async () => {
    const element = document.createElement(MNDW_LINE_CHART_TAG);

    expect(element.hasAttribute('role')).toBe(false);

    document.body.append(element);
    await element.updateComplete;

    expect(element.getAttribute('role')).toBe('img');
  });

  it('renders an empty accessible state by default', async () => {
    const element = await mount();

    expect(element.getAttribute('role')).toBe('img');
    expect(element.shadowRoot?.querySelector('[part="empty"]')?.textContent).toContain('No data available');
    expect(element.getAttribute('aria-label')).toBe('No data available');
  });

  it('updates generated empty labels with the UI locale', async () => {
    const element = await mount();

    setMndwUiLocale('ru');
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="empty"]')?.textContent).toContain('Нет данных');
    expect(element.getAttribute('aria-label')).toBe('Нет данных');
  });

  it('preserves an explicit aria-label', async () => {
    const element = document.createElement(MNDW_LINE_CHART_TAG);

    element.setAttribute('aria-label', 'Interface chart');
    document.body.append(element);
    await element.updateComplete;

    expect(element.getAttribute('aria-label')).toBe('Interface chart');
  });

  it('generates generic labels from series data', async () => {
    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;

    expect(element.getAttribute('aria-label')).toContain('Upload: latest 200');
    expect(element.valueFormatter(1234.5)).toBe(new Intl.NumberFormat('en').format(1234.5));
    expect(element.getAttribute('aria-label')).not.toMatch(/TX|RX|Traffic/);
  });

  it('uses caller formatters in axes, tooltip, and generated accessibility text', async () => {
    const element = await mount();

    element.valueLabel = 'Temperature';
    element.valueFormatter = (value) => `${value.toFixed(1)} °C`;
    element.timeFormatter = (time) => `T${time}`;
    element.series = [temperatureSeries];
    await element.updateComplete;

    expect(element.getAttribute('aria-label')).toContain('Temperature');
    expect(element.getAttribute('aria-label')).toContain('20.0 °C');
    expect([...element.shadowRoot?.querySelectorAll('[part="axis"] text') ?? []]
      .map((node) => node.textContent)).toContain('10.0 °C');

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (!overlay) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 340, clientY: 100});
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.textContent).toContain('T2000');
    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.textContent).toContain('20.0 °C');
  });

  it('keeps the default tooltip text when no tooltip formatter is set', async () => {
    const element = await mount();

    element.domain = {start: 1000, end: 2000};
    element.timeFormatter = (time) => `T${time}`;
    element.valueFormatter = (value) => `V${value}`;
    element.series = [
      uploadSeries,
      downloadSeries,
      {id: 'invalid', color: 'muted', data: [{time: Number.NaN, value: 500}]},
    ];
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 340, clientY: 100});
    await element.updateComplete;

    expect(element.tooltipFormatter).toBeUndefined();
    expect(tooltipText(element)).toBe('T2000 Upload: V200Download: V150');
  });

  it('renders formatter rows and supplies raw samples for every valid series', async () => {
    const element = await mount();
    let received:
      | {time: number; samples: readonly {seriesId: string; label: string; value: number; time: number}[]}
      | null = null;

    element.domain = {start: 1000, end: 2000};
    element.timeFormatter = (time) => `T${time}`;
    element.series = [
      uploadSeries,
      downloadSeries,
      {id: 'invalid', color: 'muted', data: [{time: Number.NaN, value: 500}]},
    ];
    element.tooltipFormatter = (context) => {
      received = context;

      return {
        rows: [{label: 'Combined', value: String(context.samples.reduce((sum, sample) => sum + sample.value, 0))}],
      };
    };
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 340, clientY: 100});
    await element.updateComplete;

    const tooltip = element.shadowRoot?.querySelector<HTMLElement>('[part="tooltip"]');

    expect(received).toMatchObject({
      time: 2000,
      samples: [
        {seriesId: 'upload', label: 'Upload', value: 200, time: 2000},
        {seriesId: 'download', label: 'Download', value: 150, time: 2000},
      ],
    });
    expect(tooltip?.textContent?.replace(/\s+/g, ' ').trim()).toBe('T2000 Combined: 350');
    expect(tooltip?.children).toHaveLength(2);
  });

  it('uses a custom formatter title', async () => {
    const element = await mount();

    element.domain = {start: 1000, end: 2000};
    element.series = [uploadSeries];
    element.tooltipFormatter = () => ({title: 'Upload details', rows: [{label: 'Rate', value: 'fast'}]});
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 340, clientY: 100});
    await element.updateComplete;

    expect(tooltipText(element)).toBe('Upload details Rate: fast');
  });

  it('renders formatter strings as text', async () => {
    const element = await mount();

    element.domain = {start: 1000, end: 2000};
    element.series = [uploadSeries];
    element.tooltipFormatter = () => ({title: '<i>title</i>', rows: [{label: '<b>x</b>', value: '<img>'}]});
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 340, clientY: 100});
    await element.updateComplete;

    const tooltip = element.shadowRoot?.querySelector('[part="tooltip"]');

    expect(tooltip?.textContent?.replace(/\s+/g, ' ').trim()).toBe('<i>title</i> <b>x</b>: <img>');
    expect(tooltip?.querySelector('i, b, img')).toBeNull();
  });

  it('hides only the tooltip when the formatter returns null', async () => {
    const element = await mount();

    element.domain = {start: 1000, end: 2000};
    element.series = [uploadSeries];
    element.tooltipFormatter = () => null;
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 340, clientY: 100});
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.hasAttribute('data-visible')).toBe(false);
    expect(element.shadowRoot?.querySelector('line[stroke-dasharray="2,2"]')?.getAttribute('style')).not.toContain(
      'display: none',
    );
  });

  it('logs a formatter error once and falls back to the default tooltip', async () => {
    const element = await mount();
    const error = new Error('format failed');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    element.domain = {start: 1000, end: 2000};
    element.timeFormatter = (time) => `T${time}`;
    element.series = [uploadSeries];
    element.tooltipFormatter = () => {
      throw error;
    };
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 340, clientY: 100});
    await element.updateComplete;

    expect(consoleError).toHaveBeenCalledOnce();
    expect(consoleError).toHaveBeenCalledWith('Chart tooltip formatter failed', error);
    expect(tooltipText(element)).toBe('T2000 Upload: 200');

    dispatchPointer(overlay, 'pointermove', {clientX: 330, clientY: 100});
    await element.updateComplete;
    expect(consoleError).toHaveBeenCalledOnce();

    dispatchPointer(overlay, 'pointerleave');
    dispatchPointer(overlay, 'pointermove', {clientX: 340, clientY: 100});
    await element.updateComplete;
    expect(consoleError).toHaveBeenCalledTimes(2);
  });

  it('measures tooltip bounds when placing a tall tooltip near the plot edge', async () => {
    const element = await mount();

    element.domain = {start: 1000, end: 2000};
    element.series = [uploadSeries];
    element.tooltipFormatter = () => ({
      rows: Array.from({length: 6}, (_, index) => ({label: `Row ${index}`, value: 'value'})),
    });
    await element.updateComplete;

    const tooltip = element.shadowRoot?.querySelector<HTMLElement>('[part="tooltip"]');

    if (tooltip === null || tooltip === undefined) {
      throw new Error('missing chart tooltip');
    }

    const getBounds = vi.spyOn(tooltip, 'getBoundingClientRect').mockReturnValue({
      // eslint-disable-next-line id-blacklist -- DOMRect field required by getBoundingClientRect
      x: 0,
      y: 0,
      width: 180,
      height: 130,
      top: 0,
      right: 180,
      bottom: 130,
      left: 0,
      toJSON: () => ({}),
    });
    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 340, clientY: 169});
    await element.updateComplete;

    const left = Number.parseFloat(tooltip.style.left);
    const top = Number.parseFloat(tooltip.style.top);

    expect(getBounds).toHaveBeenCalled();
    expect(left + 180).toBeLessThanOrEqual(400);
    expect(top + 130).toBeLessThanOrEqual(170);
  });

  it('preserves an authored aria-label after data and locale changes', async () => {
    const element = document.createElement(MNDW_LINE_CHART_TAG);

    element.setAttribute('aria-label', 'CPU history');
    document.body.append(element);
    await element.updateComplete;

    element.series = [uploadSeries];
    await element.updateComplete;
    setMndwUiLocale('ru');
    await element.updateComplete;

    expect(element.getAttribute('aria-label')).toBe('CPU history');
  });

  it('renders line and optional area paths with token roles', async () => {
    const element = await mount();

    element.series = [uploadSeries, downloadSeries];
    element.domain = {start: 0, end: 3000};
    await element.updateComplete;

    const paths = element.shadowRoot?.querySelectorAll('path[data-color]') ?? [];
    const svg = element.shadowRoot?.querySelector('svg');

    expect(svg).not.toBeNull();
    expect(paths).toHaveLength(3);
    expect(svg?.querySelector('[part="grid"]')).not.toBeNull();
    expect(svg?.querySelector('[part="axis"]')).not.toBeNull();
    expect(paths[0]?.getAttribute('data-color')).toBe('accent');
    expect(paths[2]?.getAttribute('data-color')).toBe('success');
  });

  it('renders bands and leaves invalid points as line gaps', async () => {
    const element = await mount();

    element.series = [{
      ...uploadSeries,
      fill: false,
      data: [{time: 1000, value: 10}, {time: 2000, value: Number.NaN}, {time: 3000, value: 20}],
    }];
    element.bands = [{
      id: 'cpu-range',
      color: 'accent',
      data: [{time: 1000, min: 5, max: 15}, {time: 3000, min: 15, max: 25}],
    }];
    element.valueDomain = {min: 0, max: 100};
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('path[data-band="cpu-range"]')).not.toBeNull();
    expect(element.shadowRoot?.querySelectorAll('path[data-color="accent"]')).toHaveLength(2);
  });

  it('aligns horizontal grid lines with the plot area', async () => {
    const element = await mount();

    element.series = [uploadSeries];
    element.domain = {start: 0, end: 3000};
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="grid"]')?.getAttribute('transform')).toBe(
      `translate(${chartOverlay(element).getAttribute('x')}, 0)`,
    );
  });

  it('uses valueTicks for grid lines and value labels at every width', async () => {
    const element = await mount();
    const container = element.shadowRoot?.querySelector<HTMLElement>('.container');

    if (container === null || container === undefined) {
      throw new Error('missing chart container');
    }

    element.valueFormatter = (value) => `v${value}`;
    element.valueDomain = {min: 0, max: 100};
    element.valueTicks = 5;
    element.series = [uploadSeries];
    await element.updateComplete;

    expect(gridLineCount(element)).toBe(6);
    expect(valueAxisLabels(element)).toEqual(['v0', 'v20', 'v40', 'v60', 'v80', 'v100']);

    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 180));

    element.series = [{...uploadSeries}];
    await element.updateComplete;

    expect(gridLineCount(element)).toBe(6);
    expect(valueAxisLabels(element)).toEqual(['v0', 'v20', 'v40', 'v60', 'v80', 'v100']);
  });

  it('keeps the existing axes and inset when frame mode is off', async () => {
    const element = await mount();

    element.valueDomain = {min: 0, max: 100};
    element.series = [uploadSeries];
    await element.updateComplete;

    expect(element.frame).toBe(false);
    expect(element.hasAttribute('frame')).toBe(false);
    expect(element.shadowRoot?.querySelector('[part="frame"]')).toBeNull();
    expect(gridLineCount(element)).toBeGreaterThan(0);
    expect(valueAxisLabels(element).length).toBeGreaterThan(0);
    expect(Number(chartOverlay(element).getAttribute('x'))).toBeGreaterThan(0);
  });

  it('reflects the frame property and attribute', async () => {
    const element = await mount();

    element.frame = true;
    await element.updateComplete;

    expect(element.hasAttribute('frame')).toBe(true);

    element.removeAttribute('frame');
    await element.updateComplete;

    expect(element.frame).toBe(false);
  });

  it('ignores value ticks and the value axis in frame mode', async () => {
    const element = await mount();

    element.setAttribute('frame', '');
    element.setAttribute('value-ticks', '5');
    element.setAttribute('value-axis', '');

    element.series = [uploadSeries];
    await element.updateComplete;

    expect(element.frame).toBe(true);
    expect(element.valueTicks).toBe(5);
    expect(element.valueAxis).toBe(true);
    expect(element.shadowRoot?.querySelector('[part="frame"]')).not.toBeNull();
    expect(element.shadowRoot?.querySelector('[part="frame"]')?.getAttribute('style')).toContain(
      'stroke: var(--mndw-border)',
    );
    expect(element.shadowRoot?.querySelector('[part="frame"]')?.getAttribute('style')).toContain(
      'stroke-dasharray: 6,4',
    );
    expect(element.shadowRoot?.querySelector('[part="grid"]')).toBeNull();
    expect(valueAxisGroup(element)).toBeUndefined();
    expect(valueAxisLabels(element)).toEqual([]);
  });

  it('formats the frame maximum on its top line and leaves a matching gap', async () => {
    const element = await mount();

    resizeContainer(element, 320, 180);
    stubLabelLineHeight(16);
    stubAxisWidths(element, {frame: 40, time: 40});

    element.frame = true;
    element.valueFormatter = (value) => `V${value}`;
    element.axisFormatter = (value) => `A${value}`;
    element.valueDomain = {min: 0, max: 100};
    element.series = [uploadSeries];
    await element.updateComplete;

    const label = element.shadowRoot?.querySelector('[part="frame-label"] text');
    const borderPath = element.shadowRoot?.querySelector('[part="frame"]')?.getAttribute('d');
    const gap = borderPath === null || borderPath === undefined
      ? null
      : /M([\d.]+),([\d.]+)H([\d.]+)M([\d.]+),([\d.]+)H([\d.]+)/u.exec(borderPath);

    if (label === null || label === undefined || gap === null) {
      throw new Error('missing frame label or its split top border');
    }

    const labelX = Number(label.getAttribute('x'));
    const gapStart = Number(gap[3]);
    const gapEnd = Number(gap[4]);

    expect(label.textContent).toBe('A100');
    expect(label.getAttribute('y')).toBe(gap[2]);
    expect(Number(label.getAttribute('y'))).toBeGreaterThan(0);
    expect(label.getAttribute('dominant-baseline')).toBe('middle');
    expect(label.getAttribute('style')).toContain('fill: var(--mndw-text-subtle)');
    expect(Number(gap[1])).toBe(0.5);
    expect(gapStart).toBe(labelX - 4);
    expect(gapEnd - labelX - 4).toBe(40);
    expect(gapEnd - gapStart).toBe(48);

    element.axisFormatter = undefined;
    element.valueDomain = undefined;
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="frame-label"] text')?.textContent).toBe('V200');
  });

  it('aligns frame time labels with the edges and removes baseline ticks', async () => {
    const element = await mount();

    resizeContainer(element, 320, 180);
    stubAxisWidths(element, {frame: 30, time: 60});

    element.frame = true;
    element.domain = {start: 1000, end: 2000};
    element.timeFormatter = (time) => time === 1000 ? 'First' : 'Last';
    element.series = [uploadSeries];
    await element.updateComplete;

    const axis = element.shadowRoot?.querySelector('[data-frame-axis="time"]');
    const labels = renderedLabels(element, 'time');
    const first = labels[0];
    const last = labels[1];

    if (axis === null || axis === undefined || first === undefined || last === undefined) {
      throw new Error('missing frame time axis labels');
    }

    expect(first.getAttribute('text-anchor')).toBe('start');
    expect(last.getAttribute('text-anchor')).toBe('end');
    expect(textExtent(first, 60).start).toBeCloseTo(0.5);
    expect(textExtent(last, 60).end).toBeCloseTo(319.5);
    expect(axis.querySelector('.domain')).toBeNull();
    expect(axis.querySelectorAll('.tick line')).toHaveLength(0);
  });

  it('falls back to the default tick count for invalid valueTicks', async () => {
    const element = await mount();

    element.valueDomain = {min: 0, max: 100};
    element.series = [uploadSeries];
    await element.updateComplete;

    const defaultLabels = valueAxisLabels(element);

    for (const invalid of [0, Number.NaN]) {
      element.valueTicks = invalid;
      await element.updateComplete;

      expect(valueAxisLabels(element), `valueTicks=${invalid}`).toEqual(defaultLabels);
    }
  });

  it('draws the value axis line only when valueAxis is enabled', async () => {
    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;

    const hiddenDomain = valueAxisGroup(element)?.querySelector('.domain');

    if (hiddenDomain === null || hiddenDomain === undefined) {
      throw new Error('missing value axis domain');
    }

    expect(getComputedStyle(hiddenDomain).display).toBe('none');

    element.valueAxis = true;
    await element.updateComplete;

    const visibleDomain = valueAxisGroup(element)?.querySelector('.domain');

    if (visibleDomain === null || visibleDomain === undefined) {
      throw new Error('missing value axis domain');
    }

    expect(element.hasAttribute('value-axis')).toBe(true);
    expect(getComputedStyle(visibleDomain).display).not.toBe('none');
  });

  it('keeps the cursor line from intercepting plot hover events', async () => {
    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('line[stroke-dasharray="2,2"]')?.getAttribute('pointer-events')).toBe(
      'none',
    );
  });

  it('ignores malformed points and returns to the empty state when no valid data remains', async () => {
    const element = await mount();

    element.series = [{
      ...uploadSeries,
      data: [
        {time: Number.NaN, value: 100},
        {time: 2000, value: Number.POSITIVE_INFINITY},
      ],
    }];
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('svg')).toBeNull();
    expect(element.shadowRoot?.querySelector('[part="empty"]')?.textContent).toContain('No data available');
  });

  it('shows and clears a tooltip using plot-local pointer events', async () => {
    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;

    const svg = element.shadowRoot?.querySelector('svg');
    const overlay = svg?.querySelector<SVGRectElement>('rect[fill="transparent"]');

    if (!overlay) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 100, clientY: 100});
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.hasAttribute('data-visible')).toBe(true);

    dispatchPointer(overlay, 'pointerleave');
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.hasAttribute('data-visible')).toBe(false);
  });

  it('reserves vertical page scrolling for touch gestures over the plot', () => {
    expect(String(MndwLineChart.styles)).toContain('touch-action: pan-y');
  });

  it.each(['touch', 'pen'] as const)(
    'shows a %s tooltip on tap and keeps it after the finger lifts',
    async (pointerType) => {
      const element = await mount();

      element.domain = {start: 1000, end: 2000};
      element.timeFormatter = (time) => `T${time}`;
      element.series = [uploadSeries];
      await element.updateComplete;

      const overlay = chartOverlay(element);

      dispatchPointer(overlay, 'pointerdown', {pointerType, buttons: 1, clientX: 340, clientY: 100});
      await element.updateComplete;

      expect(tooltipText(element)).toBe('T2000 Upload: 200');

      dispatchPointer(overlay, 'pointerup', {pointerType, clientX: 340, clientY: 100});
      dispatchPointer(overlay, 'pointerleave', {pointerType});
      await element.updateComplete;

      expect(tooltipText(element)).toBe('T2000 Upload: 200');
    },
  );

  it('moves a touch tooltip only while the finger is down', async () => {
    const element = await mount();

    // 62 + tick 6 + gap 4 puts the plot's left edge at 72, which the pointer positions below assume.
    stubAxisWidths(element, {value: 62});

    element.domain = {start: 1000, end: 2000};
    element.timeFormatter = (time) => `T${time}`;
    element.series = [uploadSeries];
    await element.updateComplete;

    const overlay = chartOverlay(element);

    dispatchPointer(overlay, 'pointerdown', {pointerType: 'touch', buttons: 1, clientX: 340, clientY: 100});
    await element.updateComplete;
    dispatchPointer(overlay, 'pointermove', {pointerType: 'touch', buttons: 1, clientX: 100, clientY: 100});
    await element.updateComplete;

    expect(tooltipText(element)).toBe('T1104 Upload: 100');

    dispatchPointer(overlay, 'pointerup', {pointerType: 'touch'});
    dispatchPointer(overlay, 'pointermove', {pointerType: 'touch', buttons: 0, clientX: 340, clientY: 100});
    await element.updateComplete;

    expect(tooltipText(element)).toBe('T1104 Upload: 100');
  });

  it('hides a touch tooltip on an outside tap and drops the outside listener on hide and disconnect', async () => {
    const addEventListener = vi.spyOn(document, 'addEventListener');
    const removeEventListener = vi.spyOn(document, 'removeEventListener');
    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;

    const overlay = chartOverlay(element);
    const outside = document.createElement('button');

    document.body.append(outside);

    dispatchPointer(overlay, 'pointerdown', {pointerType: 'touch', buttons: 1, clientX: 100, clientY: 100});
    await element.updateComplete;

    const outsideListener = addEventListener.mock.calls.filter(([type]) => type === 'pointerdown').at(-1)?.[1];

    expect(outsideListener).toBeTypeOf('function');
    expect(tooltipIsVisible(element)).toBe(true);

    dispatchPointer(outside, 'pointerdown', {pointerType: 'touch'});
    await element.updateComplete;

    expect(tooltipIsVisible(element)).toBe(false);
    expect(removeEventListener).toHaveBeenCalledWith('pointerdown', outsideListener, true);

    dispatchPointer(overlay, 'pointerdown', {pointerType: 'touch', buttons: 1, clientX: 100, clientY: 100});
    await element.updateComplete;

    const reconnectedListener = addEventListener.mock.calls.filter(([type]) => type === 'pointerdown').at(-1)?.[1];

    element.remove();
    expect(removeEventListener).toHaveBeenCalledWith('pointerdown', reconnectedListener, true);
  });

  it('restores outside-tap dismissal for a pinned tooltip after re-parenting', async () => {
    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;

    const overlay = chartOverlay(element);
    const outside = document.createElement('button');

    document.body.append(outside);
    dispatchPointer(overlay, 'pointerdown', {pointerType: 'touch', buttons: 1, clientX: 100, clientY: 100});
    await element.updateComplete;
    dispatchPointer(overlay, 'pointerup', {pointerType: 'touch'});
    dispatchPointer(overlay, 'pointerleave', {pointerType: 'touch'});
    await element.updateComplete;

    expect(tooltipIsVisible(element)).toBe(true);

    reparentElement(element);
    dispatchPointer(outside, 'pointerdown', {pointerType: 'touch'});
    await element.updateComplete;

    expect(tooltipIsVisible(element)).toBe(false);
  });

  it('hides a touch tooltip when the browser cancels the gesture', async () => {
    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;

    const overlay = chartOverlay(element);

    dispatchPointer(overlay, 'pointerdown', {pointerType: 'touch', buttons: 1, clientX: 100, clientY: 100});
    await element.updateComplete;
    dispatchPointer(overlay, 'pointercancel', {pointerType: 'touch'});
    await element.updateComplete;

    expect(tooltipIsVisible(element)).toBe(false);
  });

  it('replays a pinned touch tooltip after a data redraw', async () => {
    const element = await mount();

    element.domain = {start: 1000, end: 2000};
    element.timeFormatter = (time) => `T${time}`;
    element.series = [uploadSeries];
    await element.updateComplete;

    const overlay = chartOverlay(element);

    dispatchPointer(overlay, 'pointerdown', {pointerType: 'touch', buttons: 1, clientX: 340, clientY: 100});
    dispatchPointer(overlay, 'pointerup', {pointerType: 'touch'});
    await element.updateComplete;
    element.series = [downloadSeries];
    await element.updateComplete;
    await element.updateComplete;

    expect(tooltipText(element)).toBe('T2000 Download: 150');
  });

  it('detaches the overlay pointer handler on disconnect (no requestUpdate after removal)', async () => {
    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (!overlay) {
      throw new Error('missing chart pointer overlay');
    }

    element.remove();

    const requestUpdate = vi.spyOn(element, 'requestUpdate');

    dispatchPointer(overlay, 'pointermove', {clientX: 100, clientY: 100});

    expect(requestUpdate).not.toHaveBeenCalled();
  });

  it('updates the tooltip when data changes while the pointer remains over the plot', async () => {
    const addEventListener = vi.spyOn(window, 'addEventListener');
    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;

    dispatchPointer(chartOverlay(element), 'pointermove', {clientX: 100, clientY: 100});
    await element.updateComplete;
    element.series = [downloadSeries];
    await element.updateComplete;
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.hasAttribute('data-visible')).toBe(true);
    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.textContent).toContain('Download');
    expect(addEventListener.mock.calls.some(([type]) => type === 'pointermove')).toBe(false);
  });

  it('resizes through ResizeObserver and tears down observer and plot listeners', async () => {
    type ObserverCallback = (entries: ResizeObserverEntry[]) => void;

    let callback: ObserverCallback | undefined;
    const disconnect = vi.fn();

    class TestResizeObserver {
      constructor(nextCallback: ObserverCallback) {
        callback = nextCallback;
      }

      public observe = vi.fn();
      public unobserve = vi.fn();
      public disconnect = disconnect;
    }

    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;
    callback?.([{contentRect: {width: 320, height: 180}} as ResizeObserverEntry]);

    expect(element.shadowRoot?.querySelector('svg')?.getAttribute('width')).toBe('320');

    const overlay = chartOverlay(element);

    element.remove();
    expect(disconnect).toHaveBeenCalledOnce();
    dispatchPointer(overlay, 'pointermove', {clientX: 100, clientY: 100});
    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.hasAttribute('data-visible')).toBe(false);
  });

  it('keeps tooltip rendering valid when a resize redraw follows hover', async () => {
    type ObserverCallback = (entries: ResizeObserverEntry[]) => void;

    let callback: ObserverCallback | undefined;

    class TestResizeObserver {
      constructor(nextCallback: ObserverCallback) {
        callback = nextCallback;
      }

      public observe = vi.fn();
      public unobserve = vi.fn();
      public disconnect = vi.fn();
    }

    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const element = await mount();

    element.series = [uploadSeries];
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (!overlay) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 100, clientY: 100});
    await element.updateComplete;
    callback?.([{contentRect: {width: 320, height: 180}} as ResizeObserverEntry]);

    const refreshedOverlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (refreshedOverlay !== null && refreshedOverlay !== undefined) {
      dispatchPointer(refreshedOverlay, 'pointermove', {clientX: 100, clientY: 100});
    }

    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.hasAttribute('data-visible')).toBe(true);
  });

  it('formats value-axis ticks with axisFormatter and keeps valueFormatter elsewhere', async () => {
    const element = await mount();

    element.valueFormatter = (value) => `V${value}`;
    element.axisFormatter = (value) => `A${value}`;
    element.valueDomain = {min: 0, max: 200};
    element.series = [uploadSeries];
    await element.updateComplete;

    expect(valueAxisLabels(element).length).toBeGreaterThan(0);
    expect(valueAxisLabels(element).every((label) => label.startsWith('A'))).toBe(true);
    expect(valueAxisLabels(element)).toContain('A0');
    expect(element.getAttribute('aria-label')).toContain('V200');

    dispatchPointer(chartOverlay(element), 'pointermove', {clientX: 340, clientY: 100});
    await element.updateComplete;

    expect(tooltipText(element)).toContain('V200');
    expect(tooltipText(element)).not.toContain('A');

    element.axisFormatter = undefined;
    await element.updateComplete;

    expect(valueAxisLabels(element).every((label) => label.startsWith('V'))).toBe(true);
  });

  it('leaves half a label line above the plot for the topmost value label', async () => {
    const element = await mount();

    stubLabelLineHeight(40);

    element.series = [uploadSeries];
    await element.updateComplete;

    expect(Number(chartOverlay(element).getAttribute('y'))).toBeGreaterThanOrEqual(20);
  });

  it('leaves room for the widest measured value label left of the plot', async () => {
    const element = await mount();

    stubAxisWidths(element, {value: 100});

    element.series = [uploadSeries];
    await element.updateComplete;

    expect(Number(chartOverlay(element).getAttribute('x'))).toBe(110);
  });

  it.each([40, 20, 10])('renders only value labels that fit a %i px plot, at least one', async (plotHeight) => {
    const element = await mount();

    stubAxisWidths(element, {value: 30});
    stubLabelLineHeight(16);

    element.valueDomain = {min: 0, max: 100};
    element.valueTicks = 4;
    element.series = [uploadSeries];
    await element.updateComplete;
    await resizeToPlotHeight(element, plotHeight);

    const labels = renderedLabels(element, 'value');
    const tops = labels.map((node) => translateOf(node, 'y')).sort((first, second) => first - second);

    expect(labels.length).toBeGreaterThan(0);
    expect(labels.map((node) => node.textContent)).toContain('100');
    expect(tops.slice(1).every((top, index) => top - (tops[index] ?? 0) >= 16)).toBe(true);
    expect(tickTransforms(element.shadowRoot?.querySelector('[part="grid"]'))).toEqual(
      tickTransforms(valueAxisGroup(element)),
    );
  });

  it('drops time labels that would overlap on a narrow chart', async () => {
    const element = await mount();

    stubAxisWidths(element, {value: 30, time: 80});

    element.domain = {start: 0, end: 3000};
    element.series = [uploadSeries];
    await element.updateComplete;

    expect(renderedLabels(element, 'time')).toHaveLength(2);

    resizeContainer(element, 125, 133);

    element.series = [{...uploadSeries}];
    await element.updateComplete;

    expect(renderedLabels(element, 'time')).toHaveLength(1);
  });

  it('keeps both time labels inside the chart when they are wider than the value inset', async () => {
    const element = await mount();

    stubAxisWidths(element, {value: 10, time: 70});

    element.domain = {start: 0, end: 3000};
    element.series = [uploadSeries];
    await element.updateComplete;
    resizeContainer(element, 200, 133);

    element.series = [{...uploadSeries}];
    await element.updateComplete;

    const extents = renderedLabels(element, 'time').map((node) => textExtent(node, 70));

    expect(extents).toHaveLength(2);
    expect(extents.every((extent) => extent.start >= 1 && extent.end <= 199)).toBe(true);

    // The tick marks stay on the two domain ends (the plot's edges); only the labels slid.
    const overlay = chartOverlay(element);
    const plotStart = Number(overlay.getAttribute('x'));
    const plotEnd = plotStart + Number(overlay.getAttribute('width'));
    const tickXs = tickTransforms(element.shadowRoot?.querySelectorAll('[part="axis"]')[1])
      .map((transform) => Number(/translate\(([-\d.]+)/u.exec(transform ?? '')?.[1]));

    expect(tickXs).toHaveLength(2);
    expect(Math.abs((tickXs[0] ?? 0) - plotStart)).toBeLessThanOrEqual(0.5);
    expect(Math.abs((tickXs[1] ?? 0) - plotEnd)).toBeLessThanOrEqual(0.5);
  });
});
