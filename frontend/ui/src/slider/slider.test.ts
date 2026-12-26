// @vitest-environment happy-dom
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {MNDW_FIELD_TAG, MndwField} from '../field/field.js';
import {defineComponents, mount, press, settle} from '../testing/index.js';
import {setMndwUiLocale} from '../i18n.js';
import {MNDW_SLIDER_TAG, MndwSlider} from './slider.js';

defineComponents(
  [MNDW_SLIDER_TAG, MndwSlider],
  [MNDW_FIELD_TAG, MndwField],
);

/** happy-dom lays nothing out, so the drag geometry comes from a stubbed track rect. */
function stubTrack(element: MndwSlider, left = 0, width = 200): void {
  const track = element.shadowRoot?.querySelector('[part="track"]');

  if (!track) {
    throw new Error('missing track');
  }

  track.getBoundingClientRect = (): DOMRect => new DOMRect(left, 0, width, 8);
}

async function pointer(
  element: MndwSlider,
  type: string,
  clientX: number,
  target: EventTarget = element,
): Promise<void> {
  target.dispatchEvent(
    new PointerEvent(type, {clientX, pointerId: 1, isPrimary: true, bubbles: true, composed: true, cancelable: true}),
  );
  await element.updateComplete;
}

function observeValueEvents(element: MndwSlider): [string, number][] {
  const seen: [string, number][] = [];

  for (const type of ['input', 'change']) {
    element.addEventListener(type, () => seen.push([type, element.value]));
  }

  return seen;
}

describe('<mndw-slider> semantics', () => {
  it('applies the documented defaults', async () => {
    const element = await mount('<mndw-slider></mndw-slider>', MNDW_SLIDER_TAG);

    expect(element.min).toBe(0);
    expect(element.max).toBe(100);
    expect(element.step).toBe(1);
    expect(element.value).toBe(0);
    expect(element.valueFormatter).toBeUndefined();
    expect(element.disabled).toBe(false);
    expect(element.required).toBe(false);
    expect(element.invalid).toBe(false);
    expect(element.name).toBe('');
  });

  it('starts at min when no value is authored', async () => {
    const element = await mount('<mndw-slider min="10" max="20"></mndw-slider>', MNDW_SLIDER_TAG);

    expect(element.value).toBe(10);
  });

  it('carries slider semantics and the tab stop on the host', async () => {
    const element = await mount('<mndw-slider value="30"></mndw-slider>', MNDW_SLIDER_TAG);

    expect(element.getAttribute('role')).toBe('slider');
    expect(element.getAttribute('aria-valuenow')).toBe('30');
    expect(element.getAttribute('aria-valuemin')).toBe('0');
    expect(element.getAttribute('aria-valuemax')).toBe('100');
    expect(element.getAttribute('aria-orientation')).toBe('horizontal');
    expect(element.getAttribute('aria-disabled')).toBe('false');
    expect(element.tabIndex).toBe(0);
  });

  it('omits aria-valuetext without a valueFormatter while keeping numeric output', async () => {
    const element = await mount('<mndw-slider value="30"></mndw-slider>', MNDW_SLIDER_TAG);

    expect(element.hasAttribute('aria-valuetext')).toBe(false);
    expect(element.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('30');

    element.valueFormatter = (value) => `${value} percent`;
    await element.updateComplete;

    expect(element.getAttribute('aria-valuetext')).toBe('30 percent');

    element.valueFormatter = undefined;
    await element.updateComplete;

    expect(element.hasAttribute('aria-valuetext')).toBe(false);
    expect(element.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('30');
  });

  it('keeps valueFormatter property-only', async () => {
    const element = await mount('<mndw-slider value="30"></mndw-slider>', MNDW_SLIDER_TAG);

    element.valueFormatter = (value) => `${value} percent`;
    await element.updateComplete;

    expect(element.hasAttribute('value-formatter')).toBe(false);
    expect(element.hasAttribute('valueFormatter')).toBe(false);
  });

  it('reflects configuration but never the value', async () => {
    const element = await mount('<mndw-slider value="30"></mndw-slider>', MNDW_SLIDER_TAG);

    element.min = 10;
    element.max = 50;
    element.step = 5;
    element.value = 25;
    await element.updateComplete;

    expect(element.getAttribute('min')).toBe('10');
    expect(element.getAttribute('max')).toBe('50');
    expect(element.getAttribute('step')).toBe('5');
    expect(element.getAttribute('value')).toBe('30');
  });

  it('exposes track, fill, thumb, and output parts', async () => {
    const element = await mount('<mndw-slider value="25"></mndw-slider>', MNDW_SLIDER_TAG);
    const root = element.shadowRoot;

    expect(root?.querySelector('[part="track"]')).not.toBeNull();
    expect(root?.querySelector('[part="fill"]')).not.toBeNull();
    expect(root?.querySelector('[part="thumb"]')).not.toBeNull();
    expect(root?.querySelector('[part="output"]')?.textContent?.trim()).toBe('25');
  });

  it('formats output and aria-valuetext after keyboard and programmatic changes', async () => {
    const element = await mount('<mndw-slider max="10" value="2"></mndw-slider>', MNDW_SLIDER_TAG);

    element.valueFormatter = (value) => `${value} dBm`;
    await element.updateComplete;

    const expectCurrentValue = async (value: number): Promise<void> => {
      await element.updateComplete;
      expect(element.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe(`${value} dBm`);
      expect(element.getAttribute('aria-valuetext')).toBe(`${value} dBm`);
    };

    await expectCurrentValue(2);

    await press(element, 'ArrowRight');
    await expectCurrentValue(3);

    await press(element, 'End');
    await expectCurrentValue(10);

    element.value = 6;

    await expectCurrentValue(6);
  });

  it('falls back to the numeric value when valueFormatter throws or returns a non-string', async () => {
    const element = await mount('<mndw-slider value="25"></mndw-slider>', MNDW_SLIDER_TAG);

    element.valueFormatter = () => {
      throw new Error('format failed');
    };
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('25');
    expect(element.getAttribute('aria-valuetext')).toBe('25');

    element.valueFormatter = (() => 25) as unknown as (value: number) => string;
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('25');
    expect(element.getAttribute('aria-valuetext')).toBe('25');
  });

  it('keeps no interactive descendant inside the shadow root', async () => {
    const element = await mount('<mndw-slider></mndw-slider>', MNDW_SLIDER_TAG);
    const root = element.shadowRoot;

    expect(root?.querySelector('button, input, a, [tabindex]')).toBeNull();
    expect(root?.querySelector('[part="output"]')?.getAttribute('aria-hidden')).toBe('true');
    expect(root?.querySelector('[part="track"]')?.hasAttribute('role')).toBe(false);
  });
});

describe('<mndw-slider> size', () => {
  it('reflects it and shrinks the row, track, and thumb only for sm', async () => {
    const element = await mount('<mndw-slider value="30"></mndw-slider>', MNDW_SLIDER_TAG);

    expect(element.getAttribute('size')).toBe('md');

    Reflect.set(element, 'size', 'sm');
    await element.updateComplete;

    expect(element.getAttribute('size')).toBe('sm');

    const {cssText} = MndwSlider.styles;

    expect(cssText).toContain(':host([size=\'sm\'])');
    expect(cssText).toContain('--_mndw-control-h: var(--mndw-control-h-sm)');
    expect(cssText).toContain('--_mndw-slider-track-h: 0.1875rem');
    expect(cssText).toContain('--_mndw-slider-thumb-size: 0.875rem');
    expect(cssText).toContain('height: var(--_mndw-slider-track-h, var(--mndw-slider-track-h))');
    expect(cssText).toContain('width: var(--_mndw-slider-thumb-size, var(--mndw-slider-thumb-size))');
    // The thumb is centred by a percentage offset from the track's middle, so it needs no size math.
    expect(cssText).toContain('top: 50%');
    expect(cssText).toContain('transform: translate(-50%, -50%)');

    Reflect.set(element, 'size', 'compact');
    await element.updateComplete;

    expect(element.getAttribute('size')).toBe('compact');
    expect(cssText).not.toContain(':host([size=\'compact\'])');
  });
});

describe('<mndw-slider> track fill', () => {
  it('fills the empty track with the border color, not from a surface token', () => {
    const {cssText} = MndwSlider.styles;
    const track = /\[part='track'\] \{[^}]*\}/.exec(cssText)?.[0] ?? '';

    expect(track).toContain('background: var(--mndw-border);');
    expect(track).not.toMatch(/background: var\(--mndw-surface/);
    expect(cssText).toContain('background: color-mix(in srgb, var(--mndw-border) 80%, var(--mndw-text))');
    // The invalid ring still comes from the shared field border variable.
    expect(track).toContain('var(--_mndw-field-border, transparent)');
  });
});

describe('<mndw-slider> value normalization', () => {
  it('clamps a value outside the range', async () => {
    const element = await mount('<mndw-slider min="10" max="20" value="99"></mndw-slider>', MNDW_SLIDER_TAG);

    expect(element.value).toBe(20);

    element.value = -5;
    await element.updateComplete;

    expect(element.value).toBe(10);
  });

  it('snaps to the step grid measured from min', async () => {
    const element = await mount('<mndw-slider min="1" max="21" step="5" value="8"></mndw-slider>', MNDW_SLIDER_TAG);

    expect(element.value).toBe(6);

    element.value = 14;
    await element.updateComplete;

    expect(element.value).toBe(16);
  });

  it('keeps fractional steps free of binary drift', async () => {
    const element = await mount('<mndw-slider min="0" max="1" step="0.1" value="0.3"></mndw-slider>', MNDW_SLIDER_TAG);

    expect(element.value).toBe(0.3);

    element.value = 0.7000001;
    await element.updateComplete;

    expect(element.value).toBe(0.7);
  });

  it('reaches max on a decimal step grid', async () => {
    const element = await mount(
      '<mndw-slider min="0" max="0.7" step="0.1" value="0.7"></mndw-slider>',
      MNDW_SLIDER_TAG,
    );

    expect(element.value).toBe(0.7);
  });

  it('rounds half steps up like a native range', async () => {
    const cases: [number, number][] = [[0.15, 0.2], [0.25, 0.3], [0.35, 0.4], [0.95, 1]];

    for (const [value, expected] of cases) {
      const element = await mount(
        `<mndw-slider min="0" max="1" step="0.1" value="${value}"></mndw-slider>`,
        MNDW_SLIDER_TAG,
      );

      expect(element.value, `value ${value}`).toBe(expected);
    }
  });

  it('rounds every half step up with a large min', async () => {
    const mins = [0, 10, 273.15, 1000, 100000, -273.15, 1234567];
    const steps = [0.1, 0.01, 0.0001];

    for (const min of mins) {
      for (const step of steps) {
        const element = await mount(
          `<mndw-slider min="${min}" max="${min + 100 * step}" step="${step}"></mndw-slider>`,
          MNDW_SLIDER_TAG,
        );

        for (let index = 0; index < 20; index += 1) {
          const value = min + (index + 0.5) * step;
          const expected = Number.parseFloat((min + (index + 1) * step).toPrecision(12));

          element.value = value;
          await element.updateComplete;

          expect(element.value, `min ${min}, step ${step}, value ${value}`).toBe(expected);
        }
      }
    }
  });

  it('keeps a value set to an on-grid max at max', async () => {
    const mins = [0, 10, 273.15, 1000, 100000, -10, -1, -273.15, -100000, 0.5, 1, 1e6, 1234567, 1e7, -1e7, 1e8, 1e9];
    const steps = [0.1, 0.01, 0.0001, 1, 2, 0.25, 0.3, 0.05, 0.001, 5, 0.000001];
    const counts = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 100, 1005, 2999];

    for (const min of mins) {
      for (const step of steps) {
        const element = await mount(
          `<mndw-slider min="${min}" max="${min}" step="${step}"></mndw-slider>`,
          MNDW_SLIDER_TAG,
        );

        for (const count of counts) {
          const max = Number.parseFloat((min + count * step).toPrecision(12));

          element.max = max;
          element.value = max;
          await element.updateComplete;

          expect(element.value, `min ${min}, step ${step}, count ${count}`).toBe(max);
        }
      }
    }
  });

  it('rounds a half step bound from a decimal attribute up', async () => {
    const element = await mount(
      '<mndw-slider min="10" max="11" step="0.0001" value="10.00005"></mndw-slider>',
      MNDW_SLIDER_TAG,
    );

    expect(element.value).toBe(10.0001);
  });

  it('keeps snapping values that are not half steps exactly as before', async () => {
    const cases: [value: number, min: number, step: number, expected: number][] = [
      [10.00004, 10, 0.0001, 10],
      [10.00006, 10, 0.0001, 10.0001],
      [0.44999999999999957, 0, 0.1, 0.5],
      [100000.14, 100000, 0.1, 100000.1],
      [100000.149, 100000, 0.1, 100000.1],
      [100000.151, 100000, 0.1, 100000.2],
      [100000.16, 100000, 0.1, 100000.2],
      [1000.184, 1000, 0.01, 1000.18],
      [1000.186, 1000, 0.01, 1000.19],
      [273.344, 273.15, 0.01, 273.34],
      [273.346, 273.15, 0.01, 273.35],
      [-0.66, -1, 0.1, -0.7],
    ];

    for (const [value, min, step, expected] of cases) {
      const element = await mount(
        `<mndw-slider min="${min}" max="${min + 1000 * step}" step="${step}" value="${value}"></mndw-slider>`,
        MNDW_SLIDER_TAG,
      );

      expect(element.value, `min ${min}, step ${step}, value ${value}`).toBe(expected);
    }
  });

  it('keeps off-grid snapping and integer steps unchanged', async () => {
    const offGrid = await mount('<mndw-slider min="0" max="1" step="0.1" value="0.34"></mndw-slider>', MNDW_SLIDER_TAG);
    const integer = await mount('<mndw-slider min="0" max="10" step="2" value="5"></mndw-slider>', MNDW_SLIDER_TAG);

    expect(offGrid.value).toBe(0.3);
    expect(integer.value).toBe(6);
  });

  it('stops below a max that is just below a grid value', async () => {
    const element = await mount(
      '<mndw-slider min="0" max="0.6999999999999" step="0.1" value="0.7"></mndw-slider>',
      MNDW_SLIDER_TAG,
    );

    expect(element.value).toBe(0.6);
  });

  it('stops at the last aligned step below max', async () => {
    const element = await mount('<mndw-slider min="0" max="10" step="3" value="10"></mndw-slider>', MNDW_SLIDER_TAG);

    expect(element.value).toBe(9);
  });

  it('snaps an off-grid max that rounds up down to the grid value below it', async () => {
    const cases: [min: number, step: number, max: number, expected: number][] = [
      [0, 3, 8, 6],
      [1e6, 0.000001, 1000000.0000055, 1000000],
      [1e9, 0.001, 1000000000.0065, 1000000000],
      [-1e7, 0.000001, -9999999.9999935, -10000000],
    ];

    for (const [min, step, max, expected] of cases) {
      const element = await mount(
        `<mndw-slider min="${min}" max="${max}" step="${step}" value="${max}"></mndw-slider>`,
        MNDW_SLIDER_TAG,
      );

      expect(element.value, `min ${min}, step ${step}, max ${max}`).toBe(expected);
    }
  });

  it('follows a constraint that moves past the current value', async () => {
    const element = await mount('<mndw-slider value="10"></mndw-slider>', MNDW_SLIDER_TAG);

    element.min = 40;
    await element.updateComplete;

    expect(element.value).toBe(40);

    element.max = 30;
    await element.updateComplete;

    expect(element.value).toBe(30);
  });

  it('falls back to the documented defaults for unparseable configuration', async () => {
    const element = await mount(
      '<mndw-slider min="low" max="high" step="none" value="mid"></mndw-slider>',
      MNDW_SLIDER_TAG,
    );

    expect(element.min).toBe(0);
    expect(element.max).toBe(100);
    expect(element.step).toBe(1);
    expect(element.value).toBe(0);
  });
});

describe('<mndw-slider> keyboard', () => {
  it('steps with the arrow keys and commits on the same keystroke', async () => {
    const element = await mount('<mndw-slider value="50"></mndw-slider>', MNDW_SLIDER_TAG);
    const inputs = vi.fn();
    const changes = vi.fn();
    const seen = observeValueEvents(element);

    element.addEventListener('input', inputs);
    element.addEventListener('change', changes);

    const right = await press(element, 'ArrowRight');

    expect(element.value).toBe(51);
    expect(right.defaultPrevented).toBe(true);
    expect(seen).toEqual([['input', 51], ['change', 51]]);

    await press(element, 'ArrowLeft');
    await press(element, 'ArrowUp');
    await press(element, 'ArrowDown');

    expect(element.value).toBe(50);
    expect(inputs).toHaveBeenCalledTimes(4);
    expect(changes).toHaveBeenCalledTimes(4);
    expect(seen).toEqual([51, 50, 51, 50].flatMap((value) => [['input', value], ['change', value]]));
  });

  it('does not dispatch prefixed value events', async () => {
    const element = await mount('<mndw-slider value="50"></mndw-slider>', MNDW_SLIDER_TAG);
    const seen: string[] = [];

    for (const type of ['mndwinput', 'mndwchange']) {
      element.addEventListener(type, () => seen.push(type));
    }

    await press(element, 'ArrowRight');

    expect(seen).toEqual([]);
  });

  it('jumps a tenth of the range with PageUp and PageDown', async () => {
    const element = await mount('<mndw-slider value="50"></mndw-slider>', MNDW_SLIDER_TAG);

    await press(element, 'PageUp');

    expect(element.value).toBe(60);

    await press(element, 'PageDown');

    expect(element.value).toBe(50);
  });

  it('never pages by less than a step', async () => {
    const element = await mount('<mndw-slider min="0" max="10" step="4" value="0"></mndw-slider>', MNDW_SLIDER_TAG);

    await press(element, 'PageUp');

    expect(element.value).toBe(4);
  });

  it('jumps to the bounds with Home and End', async () => {
    const element = await mount('<mndw-slider min="5" max="25" value="10"></mndw-slider>', MNDW_SLIDER_TAG);

    await press(element, 'End');

    expect(element.value).toBe(25);

    await press(element, 'Home');

    expect(element.value).toBe(5);
  });

  it('emits nothing when a keystroke cannot move the value', async () => {
    const element = await mount('<mndw-slider max="10" value="10"></mndw-slider>', MNDW_SLIDER_TAG);
    const inputs = vi.fn();
    const changes = vi.fn();

    element.addEventListener('input', inputs);
    element.addEventListener('change', changes);
    await press(element, 'ArrowRight');
    await press(element, 'End');

    expect(element.value).toBe(10);
    expect(inputs).not.toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();
  });

  it('ignores keys outside the slider matrix', async () => {
    const element = await mount('<mndw-slider value="50"></mndw-slider>', MNDW_SLIDER_TAG);
    const other = await press(element, 'a');

    expect(element.value).toBe(50);
    expect(other.defaultPrevented).toBe(false);
  });

  it('does not move while disabled and leaves the tab order', async () => {
    const element = await mount('<mndw-slider value="50" disabled></mndw-slider>', MNDW_SLIDER_TAG);
    const inputs = vi.fn();

    element.addEventListener('input', inputs);
    await press(element, 'ArrowRight');

    expect(element.value).toBe(50);
    expect(inputs).not.toHaveBeenCalled();
    expect(element.getAttribute('aria-disabled')).toBe('true');
    expect(element.tabIndex).toBe(-1);
  });

  it('stays disabled under a fieldset and recovers when it is released', async () => {
    const element = await mount('<mndw-slider value="50"></mndw-slider>', MNDW_SLIDER_TAG);

    element.formDisabledCallback(true);
    await element.updateComplete;
    await press(element, 'ArrowRight');

    expect(element.value).toBe(50);
    expect(element.getAttribute('aria-disabled')).toBe('true');

    element.formDisabledCallback(false);
    await element.updateComplete;
    await press(element, 'ArrowRight');

    expect(element.value).toBe(51);
  });

  it('emits nothing for a programmatic change', async () => {
    const element = await mount('<mndw-slider value="50"></mndw-slider>', MNDW_SLIDER_TAG);
    const inputs = vi.fn();
    const changes = vi.fn();

    element.addEventListener('input', inputs);
    element.addEventListener('change', changes);

    element.value = 70;
    await element.updateComplete;

    expect(inputs).not.toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();
  });

  it('normalizes an empty programmatic write to min without firing events', async () => {
    const element = await mount('<mndw-slider min="12" max="20"></mndw-slider>', MNDW_SLIDER_TAG);
    const seen = observeValueEvents(element);

    (element as unknown as {value: unknown}).value = '';
    await element.updateComplete;

    expect(element.value).toBe(element.min);
    expect(seen).toEqual([]);
  });
});

describe('<mndw-slider> pointer drag', () => {
  it('jumps on pointerdown and commits once on pointerup', async () => {
    const element = await mount('<mndw-slider value="0"></mndw-slider>', MNDW_SLIDER_TAG);
    const inputs = vi.fn();
    const changes = vi.fn();

    stubTrack(element);
    element.addEventListener('input', inputs);
    element.addEventListener('change', changes);

    await pointer(element, 'pointerdown', 50);

    expect(element.value).toBe(25);
    expect(inputs).toHaveBeenCalledTimes(1);
    expect(changes).not.toHaveBeenCalled();

    await pointer(element, 'pointerup', 50, window);

    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('tracks pointer moves and commits the final value once', async () => {
    const element = await mount('<mndw-slider value="0"></mndw-slider>', MNDW_SLIDER_TAG);
    const inputs = vi.fn();
    const changes = vi.fn();
    const seen = observeValueEvents(element);

    stubTrack(element);
    element.addEventListener('input', inputs);
    element.addEventListener('change', changes);

    await pointer(element, 'pointerdown', 20);
    await pointer(element, 'pointermove', 100, window);
    await pointer(element, 'pointermove', 100, window);
    await pointer(element, 'pointermove', 300, window);

    expect(element.value).toBe(100);
    expect(inputs).toHaveBeenCalledTimes(3);
    expect(seen).toEqual([
      ['input', 10],
      ['input', 50],
      ['input', 100],
    ]);

    await pointer(element, 'pointerup', 300, window);

    expect(changes).toHaveBeenCalledTimes(1);
    expect(seen.slice(-1)).toEqual([['change', 100]]);

    await pointer(element, 'pointermove', 20, window);

    expect(element.value).toBe(100);
  });

  it('commits on pointercancel', async () => {
    const element = await mount('<mndw-slider value="0"></mndw-slider>', MNDW_SLIDER_TAG);
    const changes = vi.fn();

    stubTrack(element);
    element.addEventListener('change', changes);

    await pointer(element, 'pointerdown', 80);
    await pointer(element, 'pointercancel', 80, window);

    expect(element.value).toBe(40);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('does not commit a drag that ends where it started', async () => {
    const element = await mount('<mndw-slider value="25"></mndw-slider>', MNDW_SLIDER_TAG);
    const changes = vi.fn();
    const seen = observeValueEvents(element);

    stubTrack(element);
    element.addEventListener('change', changes);

    await pointer(element, 'pointerdown', 50);
    await pointer(element, 'pointermove', 120, window);
    await pointer(element, 'pointermove', 50, window);
    await pointer(element, 'pointerup', 50, window);

    expect(element.value).toBe(25);
    expect(changes).not.toHaveBeenCalled();
    expect(seen.filter(([type]) => type === 'change')).toEqual([]);
  });

  it('ignores the pointer while disabled', async () => {
    const element = await mount('<mndw-slider value="0" disabled></mndw-slider>', MNDW_SLIDER_TAG);
    const inputs = vi.fn();

    stubTrack(element);
    element.addEventListener('input', inputs);

    await pointer(element, 'pointerdown', 100);
    await pointer(element, 'pointermove', 150, window);

    expect(element.value).toBe(0);
    expect(inputs).not.toHaveBeenCalled();
  });

  it('stops tracking a pointer once it is disconnected', async () => {
    const element = await mount('<mndw-slider value="0"></mndw-slider>', MNDW_SLIDER_TAG);

    stubTrack(element);
    await pointer(element, 'pointerdown', 50);

    element.remove();
    await pointer(element, 'pointermove', 150, window);

    expect(element.value).toBe(25);
  });
});

describe('<mndw-slider> form lifecycle', () => {
  it('resets to the value attribute', async () => {
    const element = await mount('<mndw-slider value="30"></mndw-slider>', MNDW_SLIDER_TAG);

    element.value = 70;
    await element.updateComplete;
    element.formResetCallback();
    await element.updateComplete;

    expect(element.value).toBe(30);
  });

  it('resets to min when no value was authored', async () => {
    const element = await mount('<mndw-slider min="5" max="25"></mndw-slider>', MNDW_SLIDER_TAG);

    element.value = 20;
    await element.updateComplete;
    element.formResetCallback();
    await element.updateComplete;

    expect(element.value).toBe(5);
  });

  it('restores submitted state', async () => {
    const element = await mount('<mndw-slider></mndw-slider>', MNDW_SLIDER_TAG);

    element.formStateRestoreCallback('42', 'restore');
    await element.updateComplete;

    expect(element.value).toBe(42);

    element.formStateRestoreCallback('not a number', 'restore');
    await element.updateComplete;

    expect(element.value).toBe(42);
  });

  it('accepts required without announcing or enforcing it', async () => {
    const element = await mount('<mndw-slider required></mndw-slider>', MNDW_SLIDER_TAG);

    expect(element.required).toBe(true);
    expect(element.hasAttribute('aria-required')).toBe(false);
  });
});

describe('<mndw-slider> inside <mndw-field>', () => {
  it('is labelled by the field, since a slider has no label source of its own', async () => {
    document.body.innerHTML = '<mndw-field label="Volume"><mndw-slider></mndw-slider></mndw-field>';

    const field = document.body.querySelector<MndwField>(MNDW_FIELD_TAG);
    const element = document.body.querySelector<MndwSlider>(MNDW_SLIDER_TAG);

    if (!field || !element) {
      throw new Error('missing field or slider');
    }

    await settle(element);

    const label = field.querySelector<HTMLLabelElement>('label.mndw-field__label');

    expect(label?.hidden).toBe(false);
    expect(label?.htmlFor).toBe(element.id);
    expect(element.id).not.toBe('');
  });
});

interface FakeInternals {
  values: (string | File | FormData | null)[];
  states: (string | File | FormData | null)[];
  flags: ValidityStateFlags;
  message: string;
  role: string | null;
  ariaValueNow: string | null;
  ariaValueMin: string | null;
  ariaValueMax: string | null;
  ariaValueText: string | null;
  ariaOrientation: string | null;
  labelledBy: Element[];
}

const INTERNALS_TAG = 'mndw-slider-internals-probe';
let latestInternals: FakeInternals | null = null;
let stubLabels: HTMLLabelElement[] = [];

function createFakeInternals(): ElementInternals & {record: FakeInternals} {
  const record: FakeInternals = {
    values: [],
    states: [],
    flags: {},
    message: '',
    role: null,
    ariaValueNow: null,
    ariaValueMin: null,
    ariaValueMax: null,
    ariaValueText: null,
    ariaOrientation: null,
    labelledBy: [],
  };

  return {
    record,
    states: new Set<string>(),
    get labels(): HTMLLabelElement[] {
      return stubLabels;
    },
    setFormValue(value: string | File | FormData | null, state?: string | File | FormData | null): void {
      record.values.push(value);
      record.states.push(state ?? null);
    },
    setValidity(flags: ValidityStateFlags, message = ''): void {
      record.flags = flags;
      record.message = message;
    },
    set role(value: string | null) {
      record.role = value;
    },
    set ariaValueNow(value: string | null) {
      record.ariaValueNow = value;
    },
    set ariaValueMin(value: string | null) {
      record.ariaValueMin = value;
    },
    set ariaValueMax(value: string | null) {
      record.ariaValueMax = value;
    },
    set ariaValueText(value: string | null) {
      record.ariaValueText = value;
    },
    set ariaOrientation(value: string | null) {
      record.ariaOrientation = value;
    },
    set ariaLabelledByElements(value: Element[]) {
      record.labelledBy = value;
    },
  } as unknown as ElementInternals & {record: FakeInternals};
}

// happy-dom 17 has no `HTMLElement.prototype.attachInternals`, so the form-value, role, and validity
// paths are covered against a stub for the duration of this block.
describe('<mndw-slider> against ElementInternals', () => {
  let previous: PropertyDescriptor | undefined;

  beforeAll(() => {
    if (!customElements.get(INTERNALS_TAG)) {
      customElements.define(
        INTERNALS_TAG,
        class extends MndwSlider {
          public reportValueForValidity(value: number): void {
            (this as unknown as {value: number}).value = value;

            (this as unknown as {syncValidity(): void}).syncValidity();
          }
        },
      );
    }
  });

  beforeEach(() => {
    stubLabels = [];
    previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'attachInternals');

    Object.defineProperty(
      HTMLElement.prototype,
      'attachInternals',
      {
        configurable: true,
        writable: true,
        value(): ElementInternals {
          const internals = createFakeInternals();

          latestInternals = internals.record;

          return internals;
        },
      },
    );
  });

  afterEach(() => {
    if (previous) {
      Object.defineProperty(HTMLElement.prototype, 'attachInternals', previous);
    } else {
      Reflect.deleteProperty(HTMLElement.prototype, 'attachInternals');
    }

    latestInternals = null;
    stubLabels = [];

    setMndwUiLocale('en');
  });

  it('always submits the stringified value', async () => {
    document.body.innerHTML = `<${INTERNALS_TAG} name="volume" value="30"></${INTERNALS_TAG}>`;

    const element = document.body.firstElementChild as MndwSlider;

    await element.updateComplete;

    expect(latestInternals?.values.at(-1)).toBe('30');
    expect(latestInternals?.states.at(-1)).toBe('30');

    element.value = 0;
    await element.updateComplete;

    expect(latestInternals?.values.at(-1)).toBe('0');
  });

  it('publishes its range and orientation through internals', async () => {
    document.body.innerHTML = `<${INTERNALS_TAG} min="5" max="25" value="10"></${INTERNALS_TAG}>`;

    const element = document.body.firstElementChild as MndwSlider;

    await element.updateComplete;

    expect(latestInternals?.role).toBe('slider');
    expect(latestInternals?.ariaValueNow).toBe('10');
    expect(latestInternals?.ariaValueMin).toBe('5');
    expect(latestInternals?.ariaValueMax).toBe('25');
    expect(latestInternals?.ariaOrientation).toBe('horizontal');
    expect(latestInternals?.ariaValueText).toBeNull();

    element.valueFormatter = (value) => `Value ${value} of twenty-five`;
    await element.updateComplete;

    expect(latestInternals?.ariaValueText).toBe('Value 10 of twenty-five');
  });

  it('sets no validity flag for a normal configuration, required included', async () => {
    document.body.innerHTML = `<${INTERNALS_TAG} required value="30"></${INTERNALS_TAG}>`;

    const element = document.body.firstElementChild as MndwSlider;

    await element.updateComplete;

    expect(Object.values(latestInternals?.flags ?? {}).includes(true)).toBe(false);
  });

  it('sets no validity flag for any grid value with a decimal step', async () => {
    const grids = [
      {min: 0, max: 10, step: 0.1, count: 100},
      {min: 0, max: 1, step: 0.0001, count: 10_000},
      {min: 10, max: 11, step: 0.0001, count: 10_000},
      {min: 273.15, max: 283.15, step: 0.01, count: 1000},
    ];

    for (const grid of grids) {
      document.body.innerHTML =
        `<${INTERNALS_TAG} min="${grid.min}" max="${grid.max}" step="${grid.step}"></${INTERNALS_TAG}>`;

      const element = document.body.firstElementChild as MndwSlider;
      const flagged: string[] = [];

      await element.updateComplete;

      for (let index = 0; index <= grid.count; index += 1) {
        element.value = grid.min + index * grid.step;
        await element.updateComplete;

        if (Object.values(latestInternals?.flags ?? {}).includes(true)) {
          flagged.push(`${grid.step} × ${index} (${element.value})`);
        }
      }

      expect(flagged).toEqual([]);
    }
  }, 30_000);

  it('reports rangeUnderflow when the configuration contradicts itself', async () => {
    document.body.innerHTML = `<${INTERNALS_TAG} min="50" max="10"></${INTERNALS_TAG}>`;

    const element = document.body.firstElementChild as MndwSlider;

    await element.updateComplete;

    expect(latestInternals?.flags.rangeUnderflow).toBe(true);

    element.max = 60;
    await element.updateComplete;

    expect(Object.values(latestInternals?.flags ?? {}).includes(true)).toBe(false);
  });

  it('localizes the validation message and its numbers when the locale changes', async () => {
    document.body.innerHTML = `<${INTERNALS_TAG} min="0.5" max="0.1"></${INTERNALS_TAG}>`;

    const element = document.body.firstElementChild as MndwSlider;

    await element.updateComplete;

    expect(latestInternals?.message).toBe('Value must be 0.5 or more.');

    setMndwUiLocale('ru');
    await element.updateComplete;

    expect(latestInternals?.message).toBe('Значение должно быть не меньше 0,5.');
  });

  it('keeps every fraction digit of the bound in the validation message', async () => {
    document.body.innerHTML = `<${INTERNALS_TAG} min="0.0001" max="0"></${INTERNALS_TAG}>`;

    const element = document.body.firstElementChild as MndwSlider;

    await element.updateComplete;

    expect(latestInternals?.flags.rangeUnderflow).toBe(true);
    expect(latestInternals?.message).toBe('Value must be 0.0001 or more.');

    setMndwUiLocale('ru');
    await element.updateComplete;

    expect(latestInternals?.message).toBe('Значение должно быть не меньше 0,0001.');
  });

  it('shows the step message for an off-grid value', async () => {
    document.body.innerHTML = `<${INTERNALS_TAG} min="0" max="1" step="0.1" value="0.3"></${INTERNALS_TAG}>`;

    const element = document.body.firstElementChild as MndwSlider & {
      reportValueForValidity(value: number): void;
    };

    await element.updateComplete;
    element.reportValueForValidity(0.35);

    // The assertion must run before the next Lit update: that update re-normalizes 0.35 to 0.4 and
    // clears the step flag this check just raised.
    expect(latestInternals?.flags.stepMismatch).toBe(true);
    expect(latestInternals?.message).toBe('Value must be a multiple of 0.1.');

    await element.updateComplete;
  });

  it('names itself from associated labels without mutating them', async () => {
    document.body.innerHTML = `<label id="external">Volume</label><${INTERNALS_TAG}></${INTERNALS_TAG}>`;

    const label = document.querySelector<HTMLLabelElement>('#external');
    const element = document.body.querySelector<MndwSlider>(INTERNALS_TAG);

    if (!label || !element) {
      throw new Error('missing label or slider');
    }

    await element.updateComplete;
    expect(latestInternals?.labelledBy).toEqual([]);

    stubLabels = [label];

    element.refreshAccessibleName();
    await element.updateComplete;

    expect(latestInternals?.labelledBy).toEqual([label]);
    expect(element.getAttribute('aria-labelledby')).toBe('external');
    expect(label.getAttribute('id')).toBe('external');
  });
});
