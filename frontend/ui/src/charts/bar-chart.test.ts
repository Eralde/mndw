// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {setMndwUiLocale} from '../i18n.js';
import {defineComponents, reparentElement} from '../testing/index.js';
import {MNDW_BAR_CHART_TAG, MndwBarChart} from './bar-chart.js';
import {
  renderedLabels,
  resizeContainer,
  stubAxisWidths,
  stubLabelLineHeight,
  textExtent,
  tickTransforms,
  translateOf,
} from './chart-axis.test-support.js';

defineComponents([MNDW_BAR_CHART_TAG, MndwBarChart]);

afterEach(() => {
  setMndwUiLocale('en');

  document.body.innerHTML = '';

  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mount(markup = ''): Promise<MndwBarChart> {
  const element = document.createElement(MNDW_BAR_CHART_TAG);

  if (markup !== '') {
    element.innerHTML = markup;
  }

  document.body.append(element);
  await element.updateComplete;

  return element;
}

const tooltipText = (element: MndwBarChart): string | undefined => {
  return element.shadowRoot?.querySelector('[part="tooltip"]')?.textContent?.replace(/\s+/g, ' ').trim();
};

type ChartPointerEvent = 'pointerdown' | 'pointermove' | 'pointerup' | 'pointerleave' | 'pointercancel';

function dispatchPointer(target: Element, type: ChartPointerEvent, init: PointerEventInit = {}): void {
  // happy-dom's SVGPoint lacks matrixTransform. Keep local coordinates here;
  // Chromium e2e covers real SVG coordinate transforms.
  if (target instanceof SVGElement) {
    const svg = target.ownerSVGElement;
    const group = target.parentElement;

    if (svg !== null) {
      Object.defineProperty(
        svg,
        'createSVGPoint',
        {
          configurable: true,
          value: () => {
            const point = {
              ['x']: 0,
              ['y']: 0,
              matrixTransform() {
                return {['x']: Reflect.get(this, 'x'), ['y']: Reflect.get(this, 'y')};
              },
            };

            return point;
          },
        },
      );
    }

    if (group !== null) {
      Object.defineProperty(
        group,
        'getScreenCTM',
        {
          configurable: true,
          value: () => ({inverse: () => ({})}),
        },
      );
    }
  }

  target.dispatchEvent(new PointerEvent(type, {bubbles: true, composed: true, pointerType: 'mouse', ...init}));
}

const chartOverlay = (element: MndwBarChart): SVGRectElement => {
  const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

  if (overlay === null || overlay === undefined) {
    throw new Error('missing chart pointer overlay');
  }

  return overlay;
};

const tooltipIsVisible = (element: MndwBarChart): boolean => {
  return element.shadowRoot?.querySelector('[part="tooltip"]')?.hasAttribute('data-visible') ?? false;
};

const fivePoints = [1000, 2000, 3000, 4000, 5000].map((time) => ({time, value: time / 50}));

const points = [
  {time: 1000, value: 100},
  {time: 2000, value: 200},
];

// eslint-disable-next-line max-lines-per-function -- element behavior cases stay together.
describe('<mndw-bar-chart>', () => {
  it('does not set host attributes during custom-element construction', async () => {
    const element = document.createElement(MNDW_BAR_CHART_TAG);

    expect(element.hasAttribute('role')).toBe(false);

    document.body.append(element);
    await element.updateComplete;

    expect(element.getAttribute('role')).toBe('img');
  });

  it('defaults to the neutral Values label and empty state', async () => {
    const element = await mount();

    expect(element.valueLabel).toBe('Values');
    expect(element.getAttribute('role')).toBe('img');
    expect(element.getAttribute('aria-label')).toBe('No data available');
    expect(element.shadowRoot?.querySelector('[part="empty"]')?.textContent).toContain('No data available');
  });

  it('re-derives the empty-state aria-label when the locale changes', async () => {
    const element = await mount();

    expect(element.getAttribute('aria-label')).toBe('No data available');

    setMndwUiLocale('ru');
    await element.updateComplete;

    expect(element.getAttribute('aria-label')).toBe('Нет данных');
  });

  it('binds the documented hyphenated value-label attribute', async () => {
    const element = await mount('<span></span>');

    element.setAttribute('value-label', 'Throughput');
    await element.updateComplete;

    expect(element.valueLabel).toBe('Throughput');
    expect(element.getAttribute('aria-label')).toBe('No data available');

    element.points = points;
    await element.updateComplete;

    expect(element.getAttribute('aria-label')).toContain('Throughput: latest 200');
    expect(element.valueFormatter(1234.5)).toBe(new Intl.NumberFormat('en').format(1234.5));
  });

  it('uses an explicit value domain', async () => {
    const element = await mount();

    element.points = points;
    element.valueDomain = {min: 5, max: 10};
    await element.updateComplete;

    const labels = [...element.shadowRoot?.querySelectorAll('[part="axis"] text') ?? []]
      .map((node) => node.textContent);
    const numericLabels = labels.map(Number).filter(Number.isFinite);

    expect(labels).toContain('10');
    expect(numericLabels.every((label) => label >= 5)).toBe(true);
    expect(labels).not.toContain('0');
  });

  it('renders positional accent bars and timestamp labels', async () => {
    const element = await mount();

    element.points = points;
    await element.updateComplete;

    const bars = element.shadowRoot?.querySelectorAll('rect[data-bar]') ?? [];

    expect(bars).toHaveLength(2);
    expect(bars[0]?.getAttribute('data-color')).toBe('accent');
    expect(element.shadowRoot?.textContent).toMatch(/\d\d:\d\d:01/);
    expect(element.getAttribute('aria-label')).not.toMatch(/TX|RX|Traffic/);
  });

  it('shades the hovered bar column and clears the band on pointer leave', async () => {
    const element = await mount();

    element.points = points;
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 40, clientY: 30});
    await element.updateComplete;

    const band = element.shadowRoot?.querySelector<SVGRectElement>('[part="hover-band"]');

    expect(band).not.toBeNull();
    expect(band?.hasAttribute('data-active')).toBe(true);
    expect(String(MndwBarChart.styles)).toContain('color-mix(in srgb, var(--mndw-text) 12%, transparent)');

    dispatchPointer(overlay, 'pointerleave');
    await element.updateComplete;

    expect(band?.hasAttribute('data-active')).toBe(false);
  });

  it('uses the custom time and value formatters for chart surfaces', async () => {
    const element = await mount();

    element.timeFormatter = (time) => `T${time}`;
    element.valueFormatter = (value) => `${value.toFixed(1)} °C`;
    element.valueLabel = 'Temperature';
    element.points = [
      {time: 1000, value: 10},
      {time: 2000, value: 20},
    ];
    await element.updateComplete;

    expect(element.getAttribute('aria-label')).toContain('Temperature');
    expect(element.getAttribute('aria-label')).toContain('20.0 °C');
    expect([...element.shadowRoot?.querySelectorAll('[part="axis"] text') ?? []]
      .map((node) => node.textContent)).toContain('T2000');

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (!overlay) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 300, clientY: 100});
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.textContent).toContain('T2000');
    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.textContent).toContain('20.0 °C');
  });

  it('keeps the default tooltip text when no tooltip formatter is set', async () => {
    const element = await mount();

    element.timeFormatter = (time) => `T${time}`;
    element.valueFormatter = (value) => `V${value}`;
    element.valueLabel = 'Throughput';
    element.points = points;
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 300, clientY: 100});
    await element.updateComplete;

    expect(element.tooltipFormatter).toBeUndefined();
    expect(tooltipText(element)).toBe('T2000 Throughput: V200');
  });

  it('renders formatter rows and supplies the raw value sample', async () => {
    const element = await mount();
    let received:
      | {time: number; samples: readonly {seriesId: string; label: string; value: number; time: number}[]}
      | null = null;

    element.timeFormatter = (time) => `T${time}`;
    element.valueLabel = 'Throughput';
    element.points = points;
    element.tooltipFormatter = (context) => {
      received = context;

      return {rows: [{label: 'Rate', value: String(context.samples[0]?.value)}]};
    };
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 300, clientY: 100});
    await element.updateComplete;

    expect(received).toEqual({
      time: 2000,
      samples: [{seriesId: 'value', label: 'Throughput', value: 200, time: 2000}],
    });
    expect(tooltipText(element)).toBe('T2000 Rate: 200');
  });

  it('uses a custom formatter title', async () => {
    const element = await mount();

    element.points = points;
    element.tooltipFormatter = () => ({title: 'Traffic sample', rows: [{label: 'Rate', value: 'fast'}]});
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 300, clientY: 100});
    await element.updateComplete;

    expect(tooltipText(element)).toBe('Traffic sample Rate: fast');
  });

  it('renders formatter strings as text', async () => {
    const element = await mount();

    element.points = points;
    element.tooltipFormatter = () => ({title: '<i>title</i>', rows: [{label: '<b>x</b>', value: '<img>'}]});
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 300, clientY: 100});
    await element.updateComplete;

    const tooltip = element.shadowRoot?.querySelector('[part="tooltip"]');

    expect(tooltip?.textContent?.replace(/\s+/g, ' ').trim()).toBe('<i>title</i> <b>x</b>: <img>');
    expect(tooltip?.querySelector('i, b, img')).toBeNull();
  });

  it('hides only the tooltip when the formatter returns null', async () => {
    const element = await mount();

    element.points = points;
    element.tooltipFormatter = () => null;
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 300, clientY: 100});
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="tooltip"]')?.hasAttribute('data-visible')).toBe(false);
    expect(element.shadowRoot?.querySelector('[part="hover-band"]')?.hasAttribute('data-active')).toBe(true);
  });

  it('logs a formatter error once and falls back to the default tooltip', async () => {
    const element = await mount();
    const error = new Error('format failed');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    element.timeFormatter = (time) => `T${time}`;
    element.points = points;
    element.tooltipFormatter = () => {
      throw error;
    };
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (overlay === null || overlay === undefined) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 300, clientY: 100});
    await element.updateComplete;

    expect(consoleError).toHaveBeenCalledOnce();
    expect(consoleError).toHaveBeenCalledWith('Chart tooltip formatter failed', error);
    expect(tooltipText(element)).toBe('T2000 Values: 200');

    dispatchPointer(overlay, 'pointermove', {clientX: 300, clientY: 100});
    await element.updateComplete;
    expect(consoleError).toHaveBeenCalledOnce();

    dispatchPointer(overlay, 'pointerleave');
    dispatchPointer(overlay, 'pointermove', {clientX: 300, clientY: 100});
    await element.updateComplete;
    expect(consoleError).toHaveBeenCalledTimes(2);
  });

  it('measures tooltip bounds when placing a tall tooltip near the plot edge', async () => {
    const element = await mount();

    element.points = points;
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

    dispatchPointer(overlay, 'pointermove', {clientX: 300, clientY: 140});
    await element.updateComplete;

    const left = Number.parseFloat(tooltip.style.left);
    const top = Number.parseFloat(tooltip.style.top);

    expect(getBounds).toHaveBeenCalled();
    expect(left + 180).toBeLessThanOrEqual(400);
    expect(top + 130).toBeLessThanOrEqual(200);
  });

  it('uses the configured semantic color', async () => {
    const element = await mount();

    element.color = 'warning';
    element.points = [{time: 1000, value: 10}];
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('rect[data-color="warning"]')).not.toBeNull();
  });

  it('falls back to accent for an invalid runtime color', async () => {
    const element = await mount();

    element.color = 'not-a-chart-color' as never;
    element.points = [{time: 1000, value: 10}];
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('rect[data-color="accent"]')).not.toBeNull();
  });

  it('preserves an authored aria-label after data and locale changes', async () => {
    const element = document.createElement(MNDW_BAR_CHART_TAG);

    element.setAttribute('aria-label', 'CPU history');
    document.body.append(element);
    await element.updateComplete;

    element.points = points;
    await element.updateComplete;
    setMndwUiLocale('ru');
    await element.updateComplete;

    expect(element.getAttribute('aria-label')).toBe('CPU history');
  });

  it('ignores malformed points and renders the configured empty label', async () => {
    const element = await mount();

    element.setAttribute('empty-label', 'Nothing to display');

    element.points = [{time: Number.NaN, value: 1}];
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('svg')).toBeNull();
    expect(element.shadowRoot?.querySelector('[part="empty"]')?.textContent).toContain('Nothing to display');
  });

  it('does not expose a time domain property', async () => {
    const element = await mount();

    expect('domain' in element).toBe(false);
  });

  it('shows and clears a tooltip using local plot events', async () => {
    const element = await mount();

    element.points = points;
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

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
    expect(String(MndwBarChart.styles)).toContain('touch-action: pan-y');
  });

  it.each(['touch', 'pen'] as const)(
    'shows a %s tooltip on tap and keeps it after the finger lifts',
    async (pointerType) => {
      const element = await mount();

      element.timeFormatter = (time) => `T${time}`;
      element.points = points;
      await element.updateComplete;

      const overlay = chartOverlay(element);

      dispatchPointer(overlay, 'pointerdown', {pointerType, buttons: 1, clientX: 300, clientY: 100});
      await element.updateComplete;

      expect(tooltipText(element)).toBe('T2000 Values: 200');

      dispatchPointer(overlay, 'pointerup', {pointerType, clientX: 300, clientY: 100});
      dispatchPointer(overlay, 'pointerleave', {pointerType});
      await element.updateComplete;

      expect(tooltipText(element)).toBe('T2000 Values: 200');
    },
  );

  it('moves a touch tooltip only while the finger is down', async () => {
    const element = await mount();

    element.timeFormatter = (time) => `T${time}`;
    element.points = points;
    await element.updateComplete;

    const overlay = chartOverlay(element);

    dispatchPointer(overlay, 'pointerdown', {pointerType: 'touch', buttons: 1, clientX: 300, clientY: 100});
    await element.updateComplete;
    dispatchPointer(overlay, 'pointermove', {pointerType: 'touch', buttons: 1, clientX: 40, clientY: 30});
    await element.updateComplete;

    expect(tooltipText(element)).toBe('T1000 Values: 100');

    dispatchPointer(overlay, 'pointerup', {pointerType: 'touch'});
    dispatchPointer(overlay, 'pointermove', {pointerType: 'touch', buttons: 0, clientX: 300, clientY: 100});
    await element.updateComplete;

    expect(tooltipText(element)).toBe('T1000 Values: 100');
  });

  it('hides a touch tooltip on an outside tap and drops the outside listener on hide and disconnect', async () => {
    const addEventListener = vi.spyOn(document, 'addEventListener');
    const removeEventListener = vi.spyOn(document, 'removeEventListener');
    const element = await mount();

    element.points = points;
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

    element.points = points;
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

    element.points = points;
    await element.updateComplete;

    const overlay = chartOverlay(element);

    dispatchPointer(overlay, 'pointerdown', {pointerType: 'touch', buttons: 1, clientX: 100, clientY: 100});
    await element.updateComplete;
    dispatchPointer(overlay, 'pointercancel', {pointerType: 'touch'});
    await element.updateComplete;

    expect(tooltipIsVisible(element)).toBe(false);
  });

  it('clears a pinned touch tooltip when data changes and drops the outside listener', async () => {
    const addEventListener = vi.spyOn(document, 'addEventListener');
    const removeEventListener = vi.spyOn(document, 'removeEventListener');
    const element = await mount();

    element.points = points;
    await element.updateComplete;

    const overlay = chartOverlay(element);

    dispatchPointer(overlay, 'pointerdown', {pointerType: 'touch', buttons: 1, clientX: 300, clientY: 100});
    await element.updateComplete;

    const outsideListener = addEventListener.mock.calls.filter(([type]) => type === 'pointerdown').at(-1)?.[1];

    element.points = [...points, {time: 3000, value: 300}];
    await element.updateComplete;
    await element.updateComplete;

    expect(tooltipIsVisible(element)).toBe(false);
    expect(removeEventListener).toHaveBeenCalledWith('pointerdown', outsideListener, true);
  });

  it('detaches the overlay pointer handler on disconnect (no requestUpdate after removal)', async () => {
    const element = await mount();

    element.points = points;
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

  it('re-renders and re-observes the container after a disconnect/reconnect', async () => {
    type ObserverCallback = (entries: ResizeObserverEntry[]) => void;

    let callback: ObserverCallback = () => {
      throw new Error('stale resize observer callback');
    };
    let constructCount = 0;

    class TestResizeObserver {
      constructor(next: ObserverCallback) {
        constructCount += 1;
        callback = next;
      }
      public observe = vi.fn();
      public unobserve = vi.fn();
      public disconnect = vi.fn();
    }

    vi.stubGlobal('ResizeObserver', TestResizeObserver);

    const element = await mount();

    element.points = points;
    await element.updateComplete;
    expect(constructCount).toBe(1);

    // Clear the stale callback: the first observer's closure would still redraw the
    // reconnected element, so leaving it set lets broken code pass. Proving re-observation
    // requires a NEW observer to repopulate `callback`.
    element.remove();

    callback = () => {
      throw new Error('stale resize observer callback');
    };

    document.body.append(element);
    await element.updateComplete; // hostConnected requested an update; flush the redraw

    // Reconnect must have created a second observer (finding #3), and a resize through it
    // must reach drawChart — not through a stale first-mount observer.
    expect(constructCount).toBe(2);

    callback([{contentRect: {width: 321, height: 181}} as ResizeObserverEntry]);
    expect(element.shadowRoot?.querySelector('svg')?.getAttribute('width')).toBe('321');
  });

  it('uses observer dimensions and disconnects on teardown', async () => {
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

    element.points = points;
    await element.updateComplete;
    callback?.([{contentRect: {width: 299, height: 180}} as ResizeObserverEntry]);

    expect(element.shadowRoot?.querySelector('svg')?.getAttribute('width')).toBe('299');

    element.remove();
    expect(disconnect).toHaveBeenCalledOnce();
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

    element.points = points;
    await element.updateComplete;

    const overlay = element.shadowRoot?.querySelector<SVGRectElement>('svg rect[fill="transparent"]');

    if (!overlay) {
      throw new Error('missing chart pointer overlay');
    }

    dispatchPointer(overlay, 'pointermove', {clientX: 100, clientY: 100});
    await element.updateComplete;
    callback?.([{contentRect: {width: 299, height: 180}} as ResizeObserverEntry]);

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
    element.points = points;
    await element.updateComplete;

    expect(renderedLabels(element, 'value').length).toBeGreaterThan(0);
    expect(renderedLabels(element, 'value').every((node) => node.textContent?.startsWith('A'))).toBe(true);
    expect(element.getAttribute('aria-label')).toContain('V200');

    dispatchPointer(chartOverlay(element), 'pointermove', {clientX: 300, clientY: 100});
    await element.updateComplete;

    expect(tooltipText(element)).toContain('V200');
    expect(tooltipText(element)).not.toContain('A');

    element.axisFormatter = undefined;
    await element.updateComplete;

    expect(renderedLabels(element, 'value').every((node) => node.textContent?.startsWith('V'))).toBe(true);
  });

  it('leaves half a label line above the bars for the topmost value label', async () => {
    const element = await mount();

    stubLabelLineHeight(40);

    element.points = points;
    await element.updateComplete;

    const group = element.shadowRoot?.querySelector('svg > g');

    expect(Number(/translate\([\d.]+, ([\d.]+)\)/u.exec(group?.getAttribute('transform') ?? '')?.[1]))
      .toBeGreaterThanOrEqual(20);
  });

  it('leaves room for the widest measured value label left of the bars', async () => {
    const element = await mount();

    stubAxisWidths(element, {value: 100});

    element.points = points;
    await element.updateComplete;

    const group = element.shadowRoot?.querySelector('svg > g');

    expect(/translate\(([\d.]+),/u.exec(group?.getAttribute('transform') ?? '')?.[1]).toBe('110');
  });

  it('renders only value labels that are a line height apart, at least one', async () => {
    const element = await mount();

    stubAxisWidths(element, {value: 30});
    stubLabelLineHeight(30);

    element.valueDomain = {min: 0, max: 100};
    element.points = points;
    await element.updateComplete;
    resizeContainer(element, 320, 40);

    element.points = [...points];
    await element.updateComplete;

    const labels = renderedLabels(element, 'value');
    const tops = labels.map((node) => translateOf(node, 'y')).sort((first, second) => first - second);

    expect(labels.map((node) => node.textContent)).toContain('100');
    expect(tops.slice(1).every((top, index) => top - (tops[index] ?? 0) >= 30)).toBe(true);
    expect(tickTransforms(element.shadowRoot?.querySelector('[part="grid"]'))).toEqual(
      tickTransforms(element.shadowRoot?.querySelectorAll('[part="axis"]')[0]),
    );
  });

  it('renders only time labels that stay apart on a narrow chart', async () => {
    const element = await mount();

    stubAxisWidths(element, {value: 30, time: 40});

    element.points = fivePoints;
    await element.updateComplete;

    expect(renderedLabels(element, 'time')).toHaveLength(5);

    resizeContainer(element, 200, 133);

    element.points = [...fivePoints];
    await element.updateComplete;

    const extents = renderedLabels(element, 'time')
      .map((node) => textExtent(node, 40))
      .sort((first, second) => first.start - second.start);

    expect(extents.length).toBeGreaterThan(0);
    expect(extents.length).toBeLessThan(5);
    expect(extents.slice(1).every((extent, index) => extent.start - (extents[index]?.end ?? 0) >= 4)).toBe(true);
  });

  it('keeps time labels 1 px inside both SVG edges', async () => {
    const element = await mount();

    stubAxisWidths(element, {value: 30, time: 70});
    resizeContainer(element, 270, 150);

    element.points = fivePoints;
    await element.updateComplete;

    const groupTransform = element.shadowRoot?.querySelector('svg > g')?.getAttribute('transform') ?? '';
    const marginLeft = Number(/translate\(([\d.]+),/u.exec(groupTransform)?.[1]);
    const extents = renderedLabels(element, 'time')
      .map((node) => textExtent(node, 70))
      .sort((first, second) => first.start - second.start);

    expect(extents.length).toBeGreaterThan(1);
    expect(extents[0]?.start).toBeGreaterThanOrEqual(-marginLeft + 1);
    expect(extents[extents.length - 1]?.end).toBeLessThanOrEqual(270 - marginLeft - 1);
  });
});
