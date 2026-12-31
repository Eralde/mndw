// @vitest-environment happy-dom
import {afterEach, beforeAll, beforeEach, describe, expect, it, vi} from 'vitest';
import {MNDW_FIELD_TAG, MndwField} from '../field/field.js';
import {MndwBeforeChangeEvent} from '../forms/before-change.js';
import {clearSelection, pointerClick, pointerDown, selectText} from '../forms/selection-click.test-support.js';
import {defineComponents, mount, press, settle} from '../testing/index.js';
import {MNDW_SWITCH_TAG, MndwSwitch} from './switch.js';

defineComponents(
  [MNDW_SWITCH_TAG, MndwSwitch],
  [MNDW_FIELD_TAG, MndwField],
);

describe('<mndw-switch> style tokens', () => {
  it('inherits overridable track dimensions from design tokens', () => {
    const cssText = MndwSwitch.styles.cssText;
    const hostRule = /:host\s*\{([^}]*)\}/u.exec(cssText)?.[1] ?? '';

    expect(hostRule).toContain('--_mndw-switch-w: var(--mndw-switch-w)');
    expect(hostRule).toContain('--_mndw-switch-h: var(--mndw-switch-h)');
    expect(hostRule).not.toContain('--mndw-switch-w:');
    expect(hostRule).not.toContain('--mndw-switch-h:');
  });
});

describe('<mndw-switch> semantics', () => {
  it('applies the documented defaults', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);

    expect(element.checked).toBe(false);
    expect(element.value).toBe('on');
    expect(element.disabled).toBe(false);
    expect(element.required).toBe(false);
    expect(element.invalid).toBe(false);
    expect(element.name).toBe('');
  });

  it('reflects size and shrinks the small track', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);

    expect(element.getAttribute('size')).toBe('md');

    Reflect.set(element, 'size', 'sm');
    await element.updateComplete;

    expect(element.getAttribute('size')).toBe('sm');

    const cssText = MndwSwitch.styles.cssText;

    expect(cssText).toContain(':host([size=\'sm\'])');
    expect(cssText).toContain('--_mndw-switch-w: 1.875rem');
    expect(cssText).toContain('--_mndw-switch-h: 1rem');
    expect(cssText).toContain('width: calc(var(--_mndw-switch-h) - 0.5rem)');
    expect(cssText).toContain('transform: translateX(var(--_mndw-switch-travel))');
    expect(cssText).toContain('gap: var(--mndw-space-1)');

    Reflect.set(element, 'size', 'compact');
    await element.updateComplete;

    expect(element.getAttribute('size')).toBe('compact');
    expect(cssText).not.toContain(':host([size=\'compact\'])');
  });

  it('keeps the inline layout unless a row layout is asked for, and reflects it', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);

    expect(element.layout).toBe('inline');
    expect(element.getAttribute('layout')).toBe('inline');

    const row = await mount('<mndw-switch layout="settings-row"></mndw-switch>', MNDW_SWITCH_TAG);

    expect(row.layout).toBe('settings-row');

    row.layout = 'inline';
    await row.updateComplete;

    expect(row.getAttribute('layout')).toBe('inline');
  });

  it('sizes the checked thumb travel from the track content box at every size', () => {
    const cssText = MndwSwitch.styles.cssText;
    const hostRule = /:host\s*\{([^}]*)\}/u.exec(cssText)?.[1] ?? '';
    const smRule = /:host\(\[size='sm'\]\)\s*\{([^}]*)\}/u.exec(cssText)?.[1] ?? '';

    // happy-dom has no layout and does not resolve custom properties from shadow styles, so assert
    // the cascade contract: one border-corrected formula on :host, with no size-specific override.
    expect(hostRule).toContain('--_mndw-switch-travel: calc(');
    expect(hostRule).toContain(
      'var(--_mndw-switch-w) - var(--_mndw-switch-h) + 0.25rem - 2 * var(--mndw-border-w)',
    );
    expect(smRule).not.toContain('--_mndw-switch-travel');
  });

  it('carries switch semantics and the tab stop on the host', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);

    expect(element.getAttribute('role')).toBe('switch');
    expect(element.getAttribute('aria-checked')).toBe('false');
    expect(element.getAttribute('aria-disabled')).toBe('false');
    expect(element.tabIndex).toBe(0);
  });

  it('reflects checked and announces it', async () => {
    const element = await mount('<mndw-switch checked></mndw-switch>', MNDW_SWITCH_TAG);

    expect(element.checked).toBe(true);
    expect(element.getAttribute('aria-checked')).toBe('true');

    element.checked = false;
    await element.updateComplete;

    expect(element.hasAttribute('checked')).toBe(false);
    expect(element.getAttribute('aria-checked')).toBe('false');
  });

  it('reflects value as configuration', async () => {
    const element = await mount('<mndw-switch value="dark"></mndw-switch>', MNDW_SWITCH_TAG);

    expect(element.value).toBe('dark');

    element.value = 'light';
    await element.updateComplete;

    expect(element.getAttribute('value')).toBe('light');
  });

  it('exposes track, thumb, and label parts', async () => {
    const element = await mount('<mndw-switch>Dark theme</mndw-switch>', MNDW_SWITCH_TAG);
    const root = element.shadowRoot;

    expect(root?.querySelector('[part="track"]')).not.toBeNull();
    expect(root?.querySelector('[part="thumb"]')).not.toBeNull();
    expect(root?.querySelector('slot[part="label"]')).not.toBeNull();
  });

  it('keeps no interactive descendant inside the shadow root', async () => {
    const element = await mount('<mndw-switch>Dark theme</mndw-switch>', MNDW_SWITCH_TAG);
    const root = element.shadowRoot;

    expect(root?.querySelector('button, input, a, [tabindex]')).toBeNull();
    expect(root?.querySelector('[part="track"]')?.getAttribute('aria-hidden')).toBe('true');
    expect(root?.querySelector('[part="track"]')?.hasAttribute('role')).toBe(false);
  });
});

describe('<mndw-switch> interaction', () => {
  it('toggles on click and reports the new state', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const changes = vi.fn();

    element.addEventListener('change', changes);
    element.click();
    await element.updateComplete;

    expect(element.checked).toBe(true);
    expect(element.getAttribute('aria-checked')).toBe('true');
    expect(changes).toHaveBeenCalledTimes(1);

    element.click();
    await element.updateComplete;

    expect(element.checked).toBe(false);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('fires native input and change for click, Enter, and Space', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const seen: [string, EventTarget | null, boolean][] = [];

    for (const type of ['input', 'change']) {
      element.addEventListener(type, (event) => seen.push([type, event.target, element.checked]));
    }

    element.click();
    await press(element, 'Enter');
    await press(element, ' ');

    expect(seen).toEqual([
      ['input', element, true],
      ['change', element, true],
      ['input', element, false],
      ['change', element, false],
      ['input', element, true],
      ['change', element, true],
    ]);
  });

  it('does not dispatch prefixed value events', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const seen: string[] = [];

    for (const type of ['mndwinput', 'mndwchange']) {
      element.addEventListener(type, () => seen.push(type));
    }

    element.click();

    expect(seen).toEqual([]);
  });

  it('fires no native event for programmatic writes, reset, or disabled interaction', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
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

  it('toggles on Space and Enter and consumes the keystroke', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const changes = vi.fn();

    element.addEventListener('change', changes);

    const space = await press(element, ' ');

    expect(element.checked).toBe(true);
    expect(space.defaultPrevented).toBe(true);

    const enter = await press(element, 'Enter');

    expect(element.checked).toBe(false);
    expect(enter.defaultPrevented).toBe(true);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('ignores other keys', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);

    await press(element, 'a');

    expect(element.checked).toBe(false);
  });

  it('does not toggle while disabled and leaves the tab order', async () => {
    const element = await mount('<mndw-switch disabled></mndw-switch>', MNDW_SWITCH_TAG);
    const changes = vi.fn();

    element.addEventListener('change', changes);
    element.click();
    await press(element, ' ');

    expect(element.checked).toBe(false);
    expect(changes).not.toHaveBeenCalled();
    expect(element.getAttribute('aria-disabled')).toBe('true');
    expect(element.tabIndex).toBe(-1);
  });

  it('does not toggle on the click that ends a drag over its label, and toggles on the next plain click', async () => {
    const element = await mount('<mndw-switch>Guest network</mndw-switch>', MNDW_SWITCH_TAG);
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

  it('leaves the label text selectable and keeps the pointer cursor', () => {
    const cssText = MndwSwitch.styles.cssText;
    const hostRule = /:host\s*\{([^}]*)\}/u.exec(cssText)?.[1] ?? '';
    const trackRule = /\[part='track'\]\s*\{([^}]*)\}/u.exec(cssText)?.[1] ?? '';
    const overlayRule = [...cssText.matchAll(/:host::after\s*\{([^}]*)\}/gu)].at(-1)?.[1] ?? '';

    expect(hostRule).not.toContain('user-select');
    expect(hostRule).toContain('cursor: pointer;');
    expect(trackRule).toContain('user-select: none;');
    // The tap area is painted above the label unless it is sent behind it, and the pointer then never reaches the text.
    expect(overlayRule.trim()).toBe('z-index: -1;');
  });

  it('does not toggle while an ancestor fieldset is disabled', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);

    element.formDisabledCallback(true);
    await element.updateComplete;

    element.click();
    await element.updateComplete;

    expect(element.checked).toBe(false);
    expect(element.getAttribute('aria-disabled')).toBe('true');

    element.formDisabledCallback(false);
    await element.updateComplete;

    element.click();
    await element.updateComplete;

    expect(element.checked).toBe(true);
  });

  it('emits nothing for a programmatic change', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const changes = vi.fn();

    element.addEventListener('change', changes);

    element.checked = true;
    await element.updateComplete;

    expect(changes).not.toHaveBeenCalled();
  });
});

describe('<mndw-switch> form lifecycle', () => {
  it('restores the checked attribute on reset', async () => {
    const element = await mount('<mndw-switch checked></mndw-switch>', MNDW_SWITCH_TAG);

    element.checked = false;
    await element.updateComplete;
    element.formResetCallback();
    await element.updateComplete;

    expect(element.checked).toBe(true);
  });

  it('restores submitted state', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);

    element.formStateRestoreCallback('checked', 'restore');
    await element.updateComplete;

    expect(element.checked).toBe(true);

    element.formStateRestoreCallback('unchecked', 'restore');
    await element.updateComplete;

    expect(element.checked).toBe(false);
  });

  it('accepts required without announcing or enforcing it', async () => {
    const element = await mount('<mndw-switch required></mndw-switch>', MNDW_SWITCH_TAG);

    expect(element.required).toBe(true);
    expect(element.hasAttribute('aria-required')).toBe(false);
    expect(element.shadowRoot?.querySelector('[part="required"]')).toBeNull();
  });
});

describe('<mndw-switch> inside <mndw-field>', () => {
  it('is labelled by the field, since a switch has no label source of its own', async () => {
    document.body.innerHTML = '<mndw-field label="Dark theme"><mndw-switch>Dark theme</mndw-switch></mndw-field>';

    const field = document.body.querySelector<MndwField>(MNDW_FIELD_TAG);
    const element = document.body.querySelector<MndwSwitch>(MNDW_SWITCH_TAG);

    if (!field || !element) {
      throw new Error('missing field or switch');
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
  role: string | null;
  ariaChecked: string | null;
  labelledBy: Element[];
  customStates: Set<string>;
}

const INTERNALS_TAG = 'mndw-switch-internals-probe';
let latestInternals: FakeInternals | null = null;
let stubLabels: HTMLLabelElement[] = [];

function createFakeInternals(): ElementInternals & {record: FakeInternals} {
  const record: FakeInternals = {
    values: [],
    states: [],
    flags: {},
    role: null,
    ariaChecked: null,
    labelledBy: [],
    customStates: new Set<string>(),
  };

  return {
    record,
    states: record.customStates,
    get labels(): HTMLLabelElement[] {
      return stubLabels;
    },
    setFormValue(value: string | File | FormData | null, state?: string | File | FormData | null): void {
      record.values.push(value);
      record.states.push(state ?? null);
    },
    setValidity(flags: ValidityStateFlags): void {
      record.flags = flags;
    },
    set role(value: string | null) {
      record.role = value;
    },
    set ariaChecked(value: string | null) {
      record.ariaChecked = value;
    },
    set ariaLabelledByElements(value: Element[]) {
      record.labelledBy = value;
    },
  } as unknown as ElementInternals & {record: FakeInternals};
}

// happy-dom 17 has no `HTMLElement.prototype.attachInternals`, so the form-value, role, and label
// paths are covered against a stub for the duration of this block.
describe('<mndw-switch> against ElementInternals', () => {
  let previous: PropertyDescriptor | undefined;

  beforeAll(() => {
    if (!customElements.get(INTERNALS_TAG)) {
      customElements.define(INTERNALS_TAG, class extends MndwSwitch {});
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
  });

  it('submits its value only while checked, with the state the browser hands back', async () => {
    document.body.innerHTML = `<${INTERNALS_TAG} name="theme" value="dark"></${INTERNALS_TAG}>`;

    const element = document.body.firstElementChild as MndwSwitch;

    await element.updateComplete;

    expect(latestInternals?.values.at(-1)).toBeNull();
    expect(latestInternals?.states.at(-1)).toBe('unchecked');

    element.checked = true;
    await element.updateComplete;

    expect(latestInternals?.values.at(-1)).toBe('dark');
    expect(latestInternals?.states.at(-1)).toBe('checked');
  });

  it('publishes its role and checked state through internals', async () => {
    document.body.innerHTML = `<${INTERNALS_TAG} checked></${INTERNALS_TAG}>`;

    const element = document.body.firstElementChild as MndwSwitch;

    await element.updateComplete;

    expect(latestInternals?.role).toBe('switch');
    expect(latestInternals?.ariaChecked).toBe('true');
    expect(latestInternals?.customStates.has('checked')).toBe(true);
  });

  it('never sets a validity flag, even when required', async () => {
    document.body.innerHTML = `<${INTERNALS_TAG} required></${INTERNALS_TAG}>`;

    const element = document.body.firstElementChild as MndwSwitch;

    await element.updateComplete;

    expect(Object.values(latestInternals?.flags ?? {}).includes(true)).toBe(false);
  });

  it('names itself from associated labels without mutating them', async () => {
    document.body.innerHTML = `<label id="external">Dark theme</label><${INTERNALS_TAG}></${INTERNALS_TAG}>`;

    const label = document.querySelector<HTMLLabelElement>('#external');
    const element = document.body.querySelector<MndwSwitch>(INTERNALS_TAG);

    if (!label || !element) {
      throw new Error('missing label or switch');
    }

    stubLabels = [label];

    element.requestUpdate();
    await element.updateComplete;

    expect(latestInternals?.labelledBy).toEqual([label]);
    expect(label.getAttribute('id')).toBe('external');
  });

  it('refreshes its name when an associated label is added after the initial update', async () => {
    document.body.innerHTML = `<label id="external">Dark theme</label><${INTERNALS_TAG}></${INTERNALS_TAG}>`;

    const label = document.querySelector<HTMLLabelElement>('#external');
    const element = document.body.querySelector<MndwSwitch>(INTERNALS_TAG);

    if (!label || !element) {
      throw new Error('missing label or switch');
    }

    await element.updateComplete;
    expect(latestInternals?.labelledBy).toEqual([]);

    stubLabels = [label];

    element.refreshAccessibleName();
    await element.updateComplete;

    expect(latestInternals?.labelledBy).toEqual([label]);
    expect(element.getAttribute('aria-labelledby')).toBe('external');
  });
});

describe('<mndw-switch> mndwbeforechange', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('fires once per click, Enter, and Space with the next value, cancelable and non-bubbling', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const seen: [boolean, boolean, boolean, boolean, boolean][] = [];

    element.addEventListener(
      'mndwbeforechange',
      (event) => {
        seen.push([
          event instanceof MndwBeforeChangeEvent && event.checked,
          event.cancelable,
          event.bubbles,
          event.composed,
          element.checked,
        ]);
      },
    );

    element.click();
    await press(element, 'Enter');
    await press(element, ' ');

    // next value, cancelable, not bubbling, not composed, and `checked` still the old value inside the listener
    expect(seen).toEqual([
      [true, true, false, false, false],
      [false, true, false, false, true],
      [true, true, false, false, false],
    ]);
  });

  it('does not bubble to ancestors', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const onAncestor = vi.fn();

    document.body.addEventListener('mndwbeforechange', onAncestor);
    element.click();
    document.body.removeEventListener('mndwbeforechange', onAncestor);

    expect(onAncestor).not.toHaveBeenCalled();
  });

  it('fires before the flip, then input, then change, and keeps the old state visible meanwhile', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const order: string[] = [];

    element.addEventListener(
      'mndwbeforechange',
      () => {
        order.push(`before:${element.checked}:${element.getAttribute('aria-checked')}`);
      },
    );
    element.addEventListener('input', () => order.push(`input:${element.checked}`));
    element.addEventListener('change', () => order.push(`change:${element.checked}`));

    element.click();
    await element.updateComplete;

    expect(order).toEqual(['before:false:false', 'input:true', 'change:true']);
    expect(element.getAttribute('aria-checked')).toBe('true');
  });

  it('keeps the state and fires no input or change when canceled by click, Enter, or Space', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const native = vi.fn();

    element.addEventListener('mndwbeforechange', (event) => event.preventDefault());
    element.addEventListener('input', native);
    element.addEventListener('change', native);

    element.click();

    const enter = await press(element, 'Enter');
    const space = await press(element, ' ');

    await element.updateComplete;

    expect(element.checked).toBe(false);
    expect(element.hasAttribute('checked')).toBe(false);
    expect(element.getAttribute('aria-checked')).toBe('false');
    expect(native).not.toHaveBeenCalled();
    // the keystroke is still consumed, so the page does not scroll on Space
    expect(enter.defaultPrevented).toBe(true);
    expect(space.defaultPrevented).toBe(true);
  });

  it('applies a confirmed change through the property, silently, and shows it once', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const native = vi.fn();

    element.addEventListener('input', native);
    element.addEventListener('change', native);
    element.addEventListener(
      'mndwbeforechange',
      (event) => {
        event.preventDefault();

        const next = (event as MndwBeforeChangeEvent).checked;

        void Promise.resolve().then(() => {
          element.checked = next;
        });
      },
    );

    element.click();
    await element.updateComplete;

    expect(element.getAttribute('aria-checked')).toBe('false');

    await Promise.resolve();
    await element.updateComplete;

    expect(element.checked).toBe(true);
    expect(element.getAttribute('aria-checked')).toBe('true');
    expect(native).not.toHaveBeenCalled();
  });

  it('toggles normally again once the listener is gone', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const cancel = (event: Event): void => event.preventDefault();

    element.addEventListener('mndwbeforechange', cancel);
    element.click();
    expect(element.checked).toBe(false);

    element.removeEventListener('mndwbeforechange', cancel);
    element.click();
    expect(element.checked).toBe(true);
  });

  it('fires nothing while disabled, by attribute or by an ancestor fieldset', async () => {
    const element = await mount('<mndw-switch disabled></mndw-switch>', MNDW_SWITCH_TAG);
    const before = vi.fn();

    element.addEventListener('mndwbeforechange', before);
    element.click();
    await press(element, 'Enter');
    await press(element, ' ');

    element.disabled = false;

    element.formDisabledCallback(true);
    await element.updateComplete;
    element.click();
    await press(element, ' ');

    expect(before).not.toHaveBeenCalled();
    expect(element.checked).toBe(false);
  });

  it('ignores a repeated Enter or Space keydown but still consumes it', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const before = vi.fn();
    const change = vi.fn();

    element.addEventListener('mndwbeforechange', before);
    element.addEventListener('change', change);

    for (const key of ['Enter', ' ']) {
      const repeat = new KeyboardEvent('keydown', {key, repeat: true, bubbles: true, cancelable: true});

      element.dispatchEvent(repeat);
      expect(repeat.defaultPrevented).toBe(true);
    }

    await element.updateComplete;

    expect(before).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
    expect(element.checked).toBe(false);

    await press(element, 'Enter');

    expect(before).toHaveBeenCalledTimes(1);
    expect(element.checked).toBe(true);
  });

  it('does not fire for programmatic writes, reset, or form state restore', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const before = vi.fn();

    element.addEventListener('mndwbeforechange', before);

    element.checked = true;

    element.formResetCallback();
    element.formStateRestoreCallback('checked', 'restore');
    await element.updateComplete;

    expect(before).not.toHaveBeenCalled();
  });

  it('logs when preventDefault is called after dispatch finished, and the change has happened', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let captured: Event | undefined;

    element.addEventListener(
      'mndwbeforechange',
      (event) => {
        captured = event;
      },
    );
    element.click();
    await element.updateComplete;

    expect(error).not.toHaveBeenCalled();

    captured?.preventDefault();

    expect(element.checked).toBe(true);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[0])).toContain('<mndw-switch>');
    expect(String(error.mock.calls[0]?.[0])).toContain('synchronously');
  });

  it('applies the value it announced when a listener writes checked without canceling', async () => {
    const element = await mount('<mndw-switch></mndw-switch>', MNDW_SWITCH_TAG);

    element.addEventListener(
      'mndwbeforechange',
      () => {
        element.checked = true;
      },
    );
    element.click();
    await element.updateComplete;

    expect(element.checked).toBe(true);
  });
});
