// @vitest-environment happy-dom
import {afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {MNDW_FIELD_TAG, MNDW_LABEL_CHANGE_EVENT, MndwField} from '../field/field.js';
import {MndwBeforeChangeEvent} from '../forms/before-change.js';
import {clearSelection, pointerClick, pointerDown, selectText} from '../forms/selection-click.test-support.js';
import {defineComponents, mount, reparentElement, settle} from '../testing/index.js';
import {MNDW_CHECKBOX_TAG, MndwCheckbox} from './checkbox.js';
import {MNDW_ICON_TAG, MndwIcon} from '../icon/icon.js';

defineComponents([MNDW_CHECKBOX_TAG, MndwCheckbox], [MNDW_ICON_TAG, MndwIcon], [MNDW_FIELD_TAG, MndwField]);

function box(element: MndwCheckbox): HTMLElement {
  const found = element.shadowRoot?.querySelector<HTMLElement>('[part="box"]');

  if (!found) {
    throw new Error('missing checkbox box');
  }

  return found;
}

describe('<mndw-checkbox>', () => {
  it('renders unchecked by default', async () => {
    const element = await mount('<mndw-checkbox>Show offline</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    expect(element.checked).toBe(false);
    expect(element.getAttribute('aria-checked')).toBe('false');
  });

  it('reflects size and shrinks the box and mark only for sm', async () => {
    const element = await mount('<mndw-checkbox>Show offline</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    expect(element.getAttribute('size')).toBe('md');

    Reflect.set(element, 'size', 'sm');
    await element.updateComplete;

    expect(element.getAttribute('size')).toBe('sm');

    const cssText = MndwCheckbox.styles.cssText;

    expect(cssText).toContain(':host([size=\'sm\'])');
    expect(cssText).toContain('--_mndw-checkbox-size: 1.125rem');
    expect(cssText).toContain('--_mndw-checkbox-size: 1rem');
    expect(cssText).toMatch(
      /:host\(\[size='sm'\]\[indeterminate\]\)\s+\[part='mark'\]\s*\{[^}]*width: 0\.5rem;/,
    );
    expect(cssText).toContain('gap: var(--mndw-space-1)');
    expect(cssText).toContain('width: var(--_mndw-checkbox-size)');

    Reflect.set(element, 'size', 'compact');
    await element.updateComplete;

    expect(element.getAttribute('size')).toBe('compact');
    expect(cssText).not.toContain(':host([size=\'compact\'])');
  });

  it('dispatches mndwlabelchange when slotted label text changes', async () => {
    const element = await mount('<mndw-checkbox>Show offline</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const listener = vi.fn();

    element.addEventListener(MNDW_LABEL_CHANGE_EVENT, listener);

    const text = element.firstChild;

    if (!text) {
      throw new Error('missing slotted label text');
    }

    text.textContent = 'Show offline devices';
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('reflects the checked attribute for external styling', async () => {
    const element = await mount('<mndw-checkbox checked>On</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    expect(element.checked).toBe(true);
    expect(element.hasAttribute('checked')).toBe(true);
    expect(element.getAttribute('aria-checked')).toBe('true');
  });

  it('reports indeterminate as mixed', async () => {
    const element = await mount('<mndw-checkbox indeterminate>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    expect(element.getAttribute('aria-checked')).toBe('mixed');
  });

  it('restores checked from its authored attribute and clears indeterminate', async () => {
    const element = await mount('<mndw-checkbox>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    element.checked = true;
    element.indeterminate = true;

    element.formResetCallback();
    await element.updateComplete;

    expect(element.checked).toBe(false);
    expect(element.indeterminate).toBe(false);
  });

  it('restores checkbox state without changing its value', async () => {
    const element = await mount('<mndw-checkbox value="wifi6">Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    element.formStateRestoreCallback('indeterminate', 'restore');
    await element.updateComplete;

    expect(element.checked).toBe(false);
    expect(element.indeterminate).toBe(true);
    expect(element.value).toBe('wifi6');
  });

  it('exposes box, mark, and label parts', async () => {
    const element = await mount('<mndw-checkbox>Show offline</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    expect(element.shadowRoot?.querySelector('[part="box"]')).not.toBeNull();
    expect(element.shadowRoot?.querySelector('[part="mark"]')).not.toBeNull();
    expect(element.shadowRoot?.querySelector('slot[part="label"]')).not.toBeNull();

    expect(element.shadowRoot?.querySelector('[part="mark"] mndw-icon')?.getAttribute('name')).toBe('check');
  });

  it('uses only existing mndw token names', () => {
    const cssText = String(MndwCheckbox.styles);

    expect(cssText).toContain('--mndw-text');
    expect(cssText).toContain('--mndw-border');
    expect(cssText).toContain('--mndw-surface');
    expect(cssText).toContain('--mndw-accent');
    expect(cssText).not.toContain('--mndw-color-');
  });

  it('scopes shared typography to the host and focus ring to the checkbox box', () => {
    const cssText = String(MndwCheckbox.styles);

    expect(cssText).toMatch(/:host\s*\{[\s\S]*font: var\(--mndw-type-body\)/);
    expect(cssText).toMatch(/:host\(:focus-visible\)\s*\{\s*outline:\s*none;/);
    expect(cssText).toMatch(
      /:host\(:focus-visible\)\s+\[part='box'\]\s*\{[^}]*outline:\s*var\(--mndw-focus-w\)/u,
    );
  });

  it('reveals the mark from the reflected checked attribute, not the box aria-checked', () => {
    const cssText = String(MndwCheckbox.styles);

    // The box is aria-hidden and never carries aria-checked, so the checked visuals
    // must key off the host's reflected attributes or the mark stays hidden.
    expect(cssText).toContain(':host([checked]:not([indeterminate])) [part=\'mark\']');
    expect(cssText).toContain(':host([indeterminate]) [part=\'mark\']');
    expect(cssText).not.toContain('[part=\'box\'][aria-checked');
  });

  it('keeps the mark out of flow and toggles only visibility so the box baseline is stable', () => {
    const cssText = String(MndwCheckbox.styles);

    // Box establishes the containing block for the absolutely positioned mark.
    expect(cssText).toMatch(/\[part='box'\]\s*\{[^}]*position: relative;/);

    // Mark is always block, out of flow, and centered — never display:none, which is
    // the toggle that shifted the box baseline.
    expect(cssText).toMatch(/\[part='mark'\]\s*\{[^}]*position: absolute;/);
    expect(cssText).toMatch(/\[part='mark'\]\s*\{[^}]*display: block;/);
    expect(cssText).toContain('top: 50%');
    expect(cssText).toContain('left: 50%');
    expect(cssText).toContain('translate(-50%, -50%)');
    expect(cssText).not.toContain('display: none');

    // Default hidden, revealed by visibility in checked and indeterminate states.
    expect(cssText).toMatch(/\[part='mark'\]\s*\{[^}]*visibility: hidden;/);
    expect(cssText).toMatch(
      /:host\(\[checked\]:not\(\[indeterminate\]\)\)\s+\[part='mark'\]\s*\{[^}]*visibility: visible;/,
    );
    expect(cssText).toMatch(
      /:host\(\[indeterminate\]\)\s+\[part='mark'\]\s*\{[^}]*visibility: visible;/,
    );

    // Indeterminate keeps its bar dimensions.
    expect(cssText).toMatch(
      /:host\(\[indeterminate\]\)\s+\[part='mark'\]\s*\{[^}]*width: 0\.5625rem;[^}]*height: 0\.125rem;/,
    );
  });

  it('uses pointer cursor for the label and not-allowed when disabled', () => {
    const cssText = String(MndwCheckbox.styles);

    expect(cssText).toContain('[part=\'label\']');
    expect(cssText).toContain('cursor: pointer');
    expect(cssText).toContain(':host([disabled]) [part=\'label\']');
    expect(cssText).toContain('cursor: not-allowed');
  });

  it('leaves the label text selectable, but not the box or the asterisk', () => {
    const cssText = MndwCheckbox.styles.cssText;
    const hostRule = /:host\s*\{([^}]*)\}/u.exec(cssText)?.[1] ?? '';
    const boxRule = /\[part='box'\]\s*\{([^}]*)\}/u.exec(cssText)?.[1] ?? '';
    const requiredRule = /\[part='required'\]\s*\{([^}]*)\}/u.exec(cssText)?.[1] ?? '';

    expect(hostRule).not.toContain('user-select');
    expect(hostRule).toContain('cursor: pointer;');
    expect(boxRule).toContain('user-select: none;');
    expect(requiredRule).toContain('user-select: none;');
  });

  it('does not toggle on the click that ends a drag over its label, and toggles on the next plain click', async () => {
    const element = await mount('<mndw-checkbox>Guest network</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const beforeChange = vi.fn();
    const changes = vi.fn();

    element.addEventListener('mndwbeforechange', beforeChange);
    element.addEventListener('change', changes);

    pointerDown(element, 10, 10);
    selectText(element.firstChild as Text, 0, 5);
    pointerClick(element, 60, 10);
    await element.updateComplete;

    expect(element.checked).toBe(false);
    expect(beforeChange).not.toHaveBeenCalled();
    expect(changes).not.toHaveBeenCalled();

    clearSelection();
    pointerDown(element, 10, 10);
    pointerClick(element, 10, 10);
    await element.updateComplete;

    expect(element.checked).toBe(true);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('toggles on click and emits native change', async () => {
    const element = await mount('<mndw-checkbox>Toggle</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const onChange = vi.fn();

    element.addEventListener('change', onChange);
    box(element).click();
    await element.updateComplete;

    expect(element.checked).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('fires native input and change with the committed state', async () => {
    const element = await mount('<mndw-checkbox indeterminate>Toggle</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const seen: [string, EventTarget | null, boolean, boolean][] = [];

    for (const type of ['input', 'change']) {
      element.addEventListener(
        type,
        (event) => seen.push([type, event.target, element.checked, element.indeterminate]),
      );
    }

    element.click();

    expect(seen).toEqual([
      ['input', element, true, false],
      ['change', element, true, false],
    ]);
  });

  it('does not dispatch prefixed value events', async () => {
    const element = await mount('<mndw-checkbox>Toggle</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const seen: string[] = [];

    for (const type of ['mndwinput', 'mndwchange']) {
      element.addEventListener(type, () => seen.push(type));
    }

    box(element).click();

    expect(seen).toEqual([]);
  });

  it('fires no native event for programmatic writes, reset, or disabled interaction', async () => {
    const element = await mount('<mndw-checkbox>Toggle</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const seen: string[] = [];

    for (const type of ['input', 'change']) {
      element.addEventListener(type, () => seen.push(type));
    }

    element.checked = true;
    await element.updateComplete;
    element.formResetCallback();

    element.disabled = true;
    await element.updateComplete;
    element.click();

    expect(seen).toEqual([]);
  });

  it('exposes checkbox semantics on the host and makes its shadow box presentational', async () => {
    const element = await mount('<mndw-checkbox>Toggle</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    expect(element.getAttribute('role')).toBe('checkbox');
    expect(element.getAttribute('aria-checked')).toBe('false');
    expect(element.getAttribute('tabindex')).toBe('0');
    expect(box(element).getAttribute('role')).toBeNull();
    expect(box(element).getAttribute('tabindex')).toBeNull();
  });

  it('exposes form lifecycle callbacks', async () => {
    const element = await mount('<mndw-checkbox checked>Toggle</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    expect(typeof element.formResetCallback).toBe('function');
    expect(typeof element.formStateRestoreCallback).toBe('function');
    expect(typeof element.formDisabledCallback).toBe('function');
  });

  it('emits a composed event that escapes the shadow root', async () => {
    const element = await mount('<mndw-checkbox>Toggle</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const onChange = vi.fn();

    document.body.addEventListener('input', onChange);
    box(element).click();

    expect(onChange).toHaveBeenCalledTimes(1);
  });

  it('toggles on Space and clears indeterminate', async () => {
    const element = await mount('<mndw-checkbox indeterminate>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    element.dispatchEvent(new KeyboardEvent('keydown', {key: ' ', bubbles: true}));
    await element.updateComplete;

    expect(element.checked).toBe(true);
    expect(element.indeterminate).toBe(false);
  });

  it('does not toggle or consume Enter', async () => {
    const element = await mount('<mndw-checkbox>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const event = new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true});

    element.dispatchEvent(event);
    await element.updateComplete;

    expect(element.checked).toBe(false);
    expect(event.defaultPrevented).toBe(false);
  });

  it('ignores interaction when disabled', async () => {
    const element = await mount('<mndw-checkbox disabled>Off</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const onChange = vi.fn();

    element.addEventListener('change', onChange);
    box(element).click();
    await element.updateComplete;

    expect(element.checked).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('is form-associated', () => {
    expect(MndwCheckbox.formAssociated).toBe(true);
  });

  it('reflects name to the attribute so form submission finds it', async () => {
    const element = await mount('<mndw-checkbox>Toggle</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    element.name = 'show-offline';
    await element.updateComplete;

    expect(element.getAttribute('name')).toBe('show-offline');
  });

  it('survives an environment with no attachInternals', async () => {
    // happy-dom 17 has no HTMLElement.prototype.attachInternals; this asserts the guard
    // rather than a shim, so the code path under test is the one that ships.
    const element = await mount('<mndw-checkbox>Toggle</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    expect(() => box(element).click()).not.toThrow();
  });
});

describe('<mndw-checkbox> re-parenting', () => {
  it('restores the label slot listener without a child update', async () => {
    const element = await mount('<mndw-checkbox><span>Enable radio</span></mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const labelChanges = vi.fn();
    const label = element.querySelector('span');

    if (!label) {
      throw new Error('missing slotted label');
    }

    element.addEventListener(MNDW_LABEL_CHANGE_EVENT, labelChanges);
    reparentElement(element);
    await element.updateComplete;
    label.setAttribute('slot', 'other');
    await settle(element, 2);

    expect(labelChanges).toHaveBeenCalled();
  });
});

// The guarded branch above is what happy-dom exercises by default, which means the branch
// real browsers take would otherwise ship untested. These install a minimal ElementInternals
// for the duration of the block so the `internals` path is covered too.
describe('<mndw-checkbox> with ElementInternals available', () => {
  const TAG = 'mndw-checkbox-internals-probe';
  const setFormValue = vi.fn();
  const states = new Set<string>();
  let ariaChecked: string | null = null;

  beforeAll(() => {
    Object.defineProperty(
      HTMLElement.prototype,
      'attachInternals',
      {
        configurable: true,
        writable: true,
        value(): ElementInternals {
          return {
            setFormValue,
            states,
            setValidity(): void {},
            get ariaChecked(): string | null {
              return ariaChecked;
            },
            set ariaChecked(value: string | null) {
              ariaChecked = value;
            },
          } as unknown as ElementInternals;
        },
      },
    );

    // A second registration under a fresh tag: the class captures `internals` in its
    // constructor, and the original tag's constructor already ran without the stub.
    if (!customElements.get(TAG)) {
      customElements.define(TAG, class extends MndwCheckbox {});
    }
  });

  afterAll(() => {
    Reflect.deleteProperty(HTMLElement.prototype, 'attachInternals');
  });

  beforeEach(() => {
    setFormValue.mockClear();
    states.clear();

    ariaChecked = null;
  });

  async function mountProbe(html: string): Promise<MndwCheckbox> {
    document.body.innerHTML = html;

    const element = document.body.firstElementChild as MndwCheckbox;

    await element.updateComplete;

    return element;
  }

  it('reports no form value while unchecked', async () => {
    await mountProbe(`<${TAG}></${TAG}>`);

    expect(setFormValue).toHaveBeenCalledWith(null, expect.any(String));
  });

  it('reports the value once checked', async () => {
    const element = await mountProbe(`<${TAG} value="offline"></${TAG}>`);

    setFormValue.mockClear();

    element.checked = true;
    await element.updateComplete;

    expect(setFormValue).toHaveBeenCalledWith('offline', expect.any(String));
  });

  it('defaults the submitted value to "on"', async () => {
    const element = await mountProbe(`<${TAG} checked></${TAG}>`);

    expect(element.value).toBe('on');
    expect(setFormValue).toHaveBeenCalledWith('on', expect.any(String));
  });

  it('clears the form value when unchecked again', async () => {
    const element = await mountProbe(`<${TAG} checked></${TAG}>`);

    setFormValue.mockClear();

    element.checked = false;
    await element.updateComplete;

    expect(setFormValue).toHaveBeenCalledWith(null, expect.any(String));
  });

  it('synchronizes checked state to ElementInternals', async () => {
    const element = await mountProbe(`<${TAG}></${TAG}>`);

    element.checked = true;
    await element.updateComplete;

    expect(ariaChecked).toBe('true');
    expect(states.has('checked')).toBe(true);
  });

  it('reports mixed state without the checked state', async () => {
    await mountProbe(`<${TAG} indeterminate></${TAG}>`);

    expect(ariaChecked).toBe('mixed');
    expect(states.has('checked')).toBe(false);
  });
});

describe('<mndw-checkbox> mndwbeforechange', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fires once per click and Space with the next value, before the flip, cancelable and non-bubbling', async () => {
    const element = await mount('<mndw-checkbox>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const order: string[] = [];
    const shape: [boolean, boolean, boolean][] = [];

    element.addEventListener(
      'mndwbeforechange',
      (event) => {
        order.push(`before:${element.checked}:${element.getAttribute('aria-checked')}`);
        shape.push([event instanceof MndwBeforeChangeEvent && event.checked, event.cancelable, event.bubbles]);
      },
    );
    element.addEventListener('input', () => order.push(`input:${element.checked}`));
    element.addEventListener('change', () => order.push(`change:${element.checked}`));

    box(element).click();
    await element.updateComplete;
    element.dispatchEvent(new KeyboardEvent('keydown', {key: ' ', bubbles: true, cancelable: true}));
    await element.updateComplete;

    expect(order).toEqual([
      'before:false:false',
      'input:true',
      'change:true',
      'before:true:true',
      'input:false',
      'change:false',
    ]);
    expect(shape).toEqual([[true, true, false], [false, true, false]]);
  });

  it('keeps checked, indeterminate, and aria-checked when canceled, and fires no input or change', async () => {
    const element = await mount('<mndw-checkbox indeterminate>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const native = vi.fn();
    const seen: boolean[] = [];

    element.addEventListener(
      'mndwbeforechange',
      (event) => {
        seen.push((event as MndwBeforeChangeEvent).checked);
        event.preventDefault();
      },
    );
    element.addEventListener('input', native);
    element.addEventListener('change', native);

    box(element).click();

    const space = new KeyboardEvent('keydown', {key: ' ', bubbles: true, cancelable: true});

    element.dispatchEvent(space);
    await element.updateComplete;

    expect(seen).toEqual([true, true]);
    expect(element.checked).toBe(false);
    expect(element.indeterminate).toBe(true);
    expect(element.getAttribute('aria-checked')).toBe('mixed');
    expect(native).not.toHaveBeenCalled();
    expect(space.defaultPrevented).toBe(true);
  });

  it('clears indeterminate only when the change is applied', async () => {
    const element = await mount('<mndw-checkbox indeterminate>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    element.addEventListener(
      'mndwbeforechange',
      (event) => {
        event.preventDefault();

        void Promise.resolve().then(() => {
          element.indeterminate = false;
          element.checked = (event as MndwBeforeChangeEvent).checked;
        });
      },
    );
    box(element).click();
    await element.updateComplete;

    expect(element.getAttribute('aria-checked')).toBe('mixed');

    await Promise.resolve();
    await element.updateComplete;

    expect(element.checked).toBe(true);
    expect(element.indeterminate).toBe(false);
    expect(element.getAttribute('aria-checked')).toBe('true');
  });

  it('fires nothing while disabled, by attribute or by an ancestor fieldset', async () => {
    const element = await mount('<mndw-checkbox disabled>Off</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const before = vi.fn();

    element.addEventListener('mndwbeforechange', before);
    box(element).click();
    element.dispatchEvent(new KeyboardEvent('keydown', {key: ' ', bubbles: true}));

    element.disabled = false;

    element.formDisabledCallback(true);
    await element.updateComplete;
    box(element).click();
    element.dispatchEvent(new KeyboardEvent('keydown', {key: ' ', bubbles: true}));

    expect(before).not.toHaveBeenCalled();
    expect(element.checked).toBe(false);
  });

  it('ignores a repeated Space keydown but still consumes it', async () => {
    const element = await mount('<mndw-checkbox>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const before = vi.fn();
    const repeat = new KeyboardEvent('keydown', {key: ' ', repeat: true, bubbles: true, cancelable: true});

    element.addEventListener('mndwbeforechange', before);
    element.dispatchEvent(repeat);
    await element.updateComplete;

    expect(repeat.defaultPrevented).toBe(true);
    expect(before).not.toHaveBeenCalled();
    expect(element.checked).toBe(false);
  });

  it('does not fire for programmatic writes, reset, or form state restore', async () => {
    const element = await mount('<mndw-checkbox>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const before = vi.fn();

    element.addEventListener('mndwbeforechange', before);

    element.checked = true;
    element.indeterminate = true;

    element.formResetCallback();
    element.formStateRestoreCallback('indeterminate', 'restore');
    await element.updateComplete;

    expect(before).not.toHaveBeenCalled();
  });

  it('logs when preventDefault is called after dispatch finished, and the change has happened', async () => {
    const element = await mount('<mndw-checkbox>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let captured: Event | undefined;

    element.addEventListener(
      'mndwbeforechange',
      (event) => {
        captured = event;
      },
    );
    box(element).click();
    await element.updateComplete;
    captured?.preventDefault();

    expect(element.checked).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain('<mndw-checkbox>');
  });

  it('applies the value it announced when a listener writes checked without canceling', async () => {
    const element = await mount('<mndw-checkbox>Some</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    element.addEventListener(
      'mndwbeforechange',
      () => {
        element.checked = true;
      },
    );
    box(element).click();
    await element.updateComplete;

    expect(element.checked).toBe(true);
  });
});

describe('<mndw-checkbox> required mark', () => {
  const marks = (root: ParentNode): HTMLElement[] =>
    [...root.querySelectorAll<HTMLElement>('.mndw-field__required, mndw-checkbox')].flatMap((node) =>
      node.localName === 'mndw-checkbox'
        ? [...(node.shadowRoot?.querySelectorAll<HTMLElement>('[part="required"]') ?? [])]
        : [node]
    ).filter((node) => !node.hidden && node.closest('[hidden]') === null);

  it.each([
    ['required with text', '<mndw-checkbox required>Agree</mndw-checkbox>', 1],
    ['not required', '<mndw-checkbox>Agree</mndw-checkbox>', 0],
    ['required without text', '<mndw-checkbox required aria-label="Agree"></mndw-checkbox>', 0],
    ['required with only white space', '<mndw-checkbox required aria-label="Agree">  \n </mndw-checkbox>', 0],
    [
      'in a required field, named by the field',
      '<mndw-field label="Agree" required><mndw-checkbox></mndw-checkbox></mndw-field>',
      1,
    ],
    [
      'in a required field, with text of its own',
      '<mndw-field label="Terms" required><mndw-checkbox>Agree</mndw-checkbox></mndw-field>',
      1,
    ],
  ])('draws %s once at most, never twice', async (_name, markup, expected) => {
    document.body.innerHTML = markup;

    const element = document.body.querySelector<MndwCheckbox>('mndw-checkbox');

    await element?.updateComplete;
    await settle(element as MndwCheckbox, 2);

    expect(marks(document.body)).toHaveLength(expected);
  });

  it('hides the mark from assistive technology and keeps it out of the label slot', async () => {
    const element = await mount('<mndw-checkbox required>Agree</mndw-checkbox>', MNDW_CHECKBOX_TAG);
    const mark = element.shadowRoot?.querySelector('[part="required"]');

    expect(mark?.getAttribute('aria-hidden')).toBe('true');
    expect(mark?.closest('slot')).toBeNull();
    expect(element.getAttribute('aria-required')).toBe('true');
  });

  it('follows required and the text', async () => {
    const element = await mount('<mndw-checkbox>Agree</mndw-checkbox>', MNDW_CHECKBOX_TAG);

    element.required = true;

    await settle(element);

    expect(element.shadowRoot?.querySelector('[part="required"]')).not.toBeNull();

    element.textContent = '';

    await settle(element, 2);

    expect(element.shadowRoot?.querySelector('[part="required"]')).toBeNull();
  });

  it('draws the mark in the danger color', () => {
    expect(MndwCheckbox.styles.cssText).toMatch(/\[part='required'\]\s*\{[^}]*color: var\(--mndw-danger\);/u);
  });
});
