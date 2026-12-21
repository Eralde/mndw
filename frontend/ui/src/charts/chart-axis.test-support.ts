import {vi} from 'vitest';

export type AxisKind = 'value' | 'time' | 'frame';

interface MeasuringChart {
  measureAxisLabels: (axis: AxisKind) => number[];
}

/** Axis label nodes: frame mode has one tagged time axis and a separate frame label. */
export const axisTexts = (element: HTMLElement, axis: AxisKind): Element[] => {
  if (axis === 'frame') {
    return [...element.shadowRoot?.querySelectorAll('[part="frame-label"] text') ?? []];
  }

  const frameTimeAxis = element.shadowRoot?.querySelector('[part="axis"][data-frame-axis="time"]');

  if (axis === 'value' && frameTimeAxis !== null && frameTimeAxis !== undefined) {
    return [];
  }

  const group = axis === 'time' && frameTimeAxis !== null && frameTimeAxis !== undefined
    ? frameTimeAxis
    : element.shadowRoot?.querySelectorAll('[part="axis"]')[axis === 'value' ? 0 : 1];

  return [...group?.querySelectorAll('text') ?? []];
};

export const renderedLabels = (element: HTMLElement, axis: AxisKind): Element[] => {
  return axisTexts(element, axis).filter((node) => node.textContent !== '');
};

/** happy-dom has no layout: widths come from the test, empty labels measure 0 like in a browser. */
export const stubAxisWidths = (element: HTMLElement, widths: Partial<Record<AxisKind, number>>): void => {
  vi.spyOn(element as unknown as MeasuringChart, 'measureAxisLabels').mockImplementation((axis) => {
    return axisTexts(element, axis).map((node) => node.textContent === '' ? 0 : widths[axis] ?? 0);
  });
};

export const stubLabelLineHeight = (pixels: number): void => {
  const real = globalThis.getComputedStyle.bind(globalThis);

  vi.spyOn(globalThis, 'getComputedStyle').mockImplementation((target, pseudo) => {
    if (target.localName !== 'text') {
      return real(target, pseudo);
    }

    // The component only parses the number, so the unit is left off.
    const lineHeight = String(pixels);

    return {lineHeight, getPropertyValue: () => lineHeight} as unknown as CSSStyleDeclaration;
  });
};

export const translateOf = (node: Element, axis: 'x' | 'y'): number => {
  const match = /translate\(([-\d.]+)[, ]+([-\d.]+)\)/u.exec(node.parentElement?.getAttribute('transform') ?? '');

  return Number(match?.[axis === 'x' ? 1 : 2] ?? 0);
};

export const resizeContainer = (element: HTMLElement, width: number, height: number): void => {
  const container = element.shadowRoot?.querySelector<HTMLElement>('.container');

  if (container === null || container === undefined) {
    throw new Error('missing chart container');
  }

  vi.spyOn(container, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, height));
};

export const tickTransforms = (root: ParentNode | null | undefined): (string | null)[] => {
  return [...root?.querySelectorAll('.tick') ?? []].map((node) => node.getAttribute('transform'));
};

/** Horizontal extent of a label of the given width, from its tick offset, `x` and `text-anchor`. */
export const textExtent = (node: Element, width: number): {start: number; end: number} => {
  const anchorX = translateOf(node, 'x') + Number(node.getAttribute('x') ?? 0);
  const anchor = node.getAttribute('text-anchor')
    || (node instanceof SVGElement ? node.style.getPropertyValue('text-anchor') : '')
    || node.closest('[text-anchor]')?.getAttribute('text-anchor')
    || 'start';
  const start = anchor === 'middle' ? anchorX - width / 2 : anchor === 'end' ? anchorX - width : anchorX;

  return {start, end: start + width};
};
