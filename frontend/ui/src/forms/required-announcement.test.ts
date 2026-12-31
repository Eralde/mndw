// @vitest-environment happy-dom
import {afterAll, afterEach, beforeAll, describe, expect, it} from 'vitest';
import {MNDW_CHECKBOX_TAG, MndwCheckbox} from '../checkbox/checkbox.js';
import {MNDW_FIELD_TAG, MndwField} from '../field/field.js';
import {MNDW_ICON_TAG, MndwIcon} from '../icon/icon.js';
import {MNDW_INPUT_TAG, MndwInput} from '../input/input.js';
import {MNDW_RADIO_GROUP_TAG, MndwRadioGroup} from '../radio/radio-group.js';
import {MNDW_RADIO_TAG, MndwRadio} from '../radio/radio.js';
import {MNDW_SEGMENTED_TAG, MndwSegmented} from '../segmented/segmented.js';
import {MNDW_SEGMENT_TAG, MndwSegment} from '../segmented/segment.js';
import {MNDW_OPTION_TAG, MndwOption} from '../select/option.js';
import {MNDW_SELECT_PANEL_TAG, MndwSelectPanel} from '../select/select-panel.js';
import {MNDW_SELECT_TAG, MndwSelect} from '../select/select.js';
import {MNDW_TEXTAREA_TAG, MndwTextarea} from '../textarea/textarea.js';
import {defineComponents, mount, settle} from '../testing/index.js';

defineComponents(
  [MNDW_CHECKBOX_TAG, MndwCheckbox],
  [MNDW_FIELD_TAG, MndwField],
  [MNDW_ICON_TAG, MndwIcon],
  [MNDW_INPUT_TAG, MndwInput],
  [MNDW_OPTION_TAG, MndwOption],
  [MNDW_RADIO_GROUP_TAG, MndwRadioGroup],
  [MNDW_RADIO_TAG, MndwRadio],
  [MNDW_SEGMENTED_TAG, MndwSegmented],
  [MNDW_SEGMENT_TAG, MndwSegment],
  [MNDW_SELECT_PANEL_TAG, MndwSelectPanel],
  [MNDW_SELECT_TAG, MndwSelect],
  [MNDW_TEXTAREA_TAG, MndwTextarea],
);

// happy-dom has no `attachInternals`; this stub keeps what the rule needs: the validity flags the control sets and the
// `ariaInvalid` it publishes.
const FLAGS = [
  'badInput',
  'customError',
  'patternMismatch',
  'rangeOverflow',
  'rangeUnderflow',
  'stepMismatch',
  'tooLong',
  'tooShort',
  'typeMismatch',
  'valueMissing',
] as const;

interface FakeInternals {
  flags: ValidityStateFlags;
  ariaInvalid: string | null;
}

const internalsOf = new WeakMap<HTMLElement, FakeInternals>();

function createFakeInternals(host: HTMLElement): unknown {
  const record: FakeInternals = {flags: {}, ariaInvalid: null};

  internalsOf.set(host, record);

  return {
    labels: [],
    form: null,
    states: new Set<string>(),
    get ariaInvalid(): string | null {
      return record.ariaInvalid;
    },
    set ariaInvalid(value: string | null) {
      record.ariaInvalid = value;
    },
    get validity(): Record<string, boolean> {
      return {
        ...Object.fromEntries(FLAGS.map((flag) => [flag, record.flags[flag] === true])),
        valid: !FLAGS.some((flag) => record.flags[flag] === true),
      };
    },
    setFormValue(): void {},
    setValidity(flags: ValidityStateFlags): void {
      record.flags = flags;
    },
  };
}

let previous: PropertyDescriptor | undefined;

beforeAll(() => {
  previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'attachInternals');

  Object.defineProperty(
    HTMLElement.prototype,
    'attachInternals',
    {
      configurable: true,
      writable: true,
      value(this: HTMLElement): unknown {
        return createFakeInternals(this);
      },
    },
  );
});

afterAll(() => {
  if (previous) {
    Object.defineProperty(HTMLElement.prototype, 'attachInternals', previous);
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'attachInternals');
  }
});

afterEach(() => {
  document.body.innerHTML = '';
});

type Control = HTMLElement & {updateComplete: Promise<unknown>; invalid?: boolean; formResetCallback: () => void};

interface Case {
  name: string;
  tag: string;
  markup: string;
  /**
   * The element a screen reader reports as wrong or not: the inner control or the trigger. `null` for a control whose
   * answer is only in `ElementInternals`.
   */
  announcer: ((element: Control) => HTMLElement | null | undefined) | null;
  hasInvalidProperty: boolean;
  /** Gives the control a value, so that it is valid. */
  fill: (element: Control) => void;
}

const inner = (selector: string) => (element: Control): HTMLElement | null | undefined =>
  element.shadowRoot?.querySelector<HTMLElement>(selector);

const CASES: Case[] = [
  {
    name: 'input',
    tag: MNDW_INPUT_TAG,
    markup: '<mndw-input required></mndw-input>',
    announcer: inner('input'),
    hasInvalidProperty: true,
    fill: (element) => Reflect.set(element, 'value', 'x'),
  },
  {
    name: 'textarea',
    tag: MNDW_TEXTAREA_TAG,
    markup: '<mndw-textarea required></mndw-textarea>',
    announcer: inner('textarea'),
    hasInvalidProperty: true,
    fill: (element) => Reflect.set(element, 'value', 'x'),
  },
  {
    name: 'select',
    tag: MNDW_SELECT_TAG,
    markup: '<mndw-select required value="" label="Pick"><mndw-option value="a">A</mndw-option></mndw-select>',
    announcer: inner('[part="trigger"]'),
    hasInvalidProperty: true,
    fill: (element) => Reflect.set(element, 'value', 'a'),
  },
  {
    name: 'segmented',
    tag: MNDW_SEGMENTED_TAG,
    markup: '<mndw-segmented required label="Pick"><mndw-segment value="a">A</mndw-segment></mndw-segmented>',
    announcer: null,
    hasInvalidProperty: true,
    fill: (element) => Reflect.set(element, 'value', 'a'),
  },
  {
    name: 'radio group',
    tag: MNDW_RADIO_GROUP_TAG,
    markup: '<mndw-radio-group required label="Pick"><mndw-radio value="a">A</mndw-radio></mndw-radio-group>',
    announcer: null,
    hasInvalidProperty: false,
    fill: (element) => Reflect.set(element, 'value', 'a'),
  },
  {
    name: 'checkbox',
    tag: MNDW_CHECKBOX_TAG,
    markup: '<mndw-checkbox required>Agree</mndw-checkbox>',
    announcer: null,
    hasInvalidProperty: true,
    fill: (element) => Reflect.set(element, 'checked', true),
  },
];

async function mountCase(entry: Case, markup = entry.markup): Promise<Control> {
  const element = await mount(markup, entry.tag as 'mndw-input') as unknown as Control;

  await settle(element, 2);

  return element;
}

const announced = (entry: Case, element: Control): boolean =>
  entry.announcer === null
    ? internalsOf.get(element)?.ariaInvalid === 'true'
    : entry.announcer(element)?.getAttribute('aria-invalid') === 'true';

async function touchBy(element: Control, event: Event): Promise<void> {
  element.dispatchEvent(event);

  await settle(element);
}

const GESTURES: [string, () => Event][] = [
  ['the person changed it', () => new Event('change', {bubbles: true})],
  ['the person left it', () => new FocusEvent('focusout', {bubbles: true, composed: true, relatedTarget: null})],
  ['the form asked it to check', () => new Event('invalid')],
];

describe.each(CASES)('<mndw-$name> required and empty', (entry) => {
  it('is not announced as wrong from the start, though its validity already says so', async () => {
    const element = await mountCase(entry);

    expect(announced(entry, element)).toBe(false);
    expect(internalsOf.get(element)?.flags.valueMissing).toBe(true);
  });

  it.each(GESTURES)('is announced once %s', async (_name, event) => {
    const element = await mountCase(entry);

    await touchBy(element, event());

    expect(announced(entry, element)).toBe(true);
    expect(internalsOf.get(element)?.flags.valueMissing).toBe(true);
  });

  it('is not announced again after a form reset until it is touched again', async () => {
    const element = await mountCase(entry);

    await touchBy(element, new Event('invalid'));

    element.formResetCallback();
    await settle(element);

    expect(announced(entry, element)).toBe(false);

    await touchBy(element, new Event('invalid'));

    expect(announced(entry, element)).toBe(true);
  });

  it('follows the author at once: the host aria-invalid, the invalid property, a field error', async () => {
    const element = await mountCase(entry);

    element.setAttribute('aria-invalid', 'true');
    await settle(element);

    expect(announced(entry, element)).toBe(true);

    element.removeAttribute('aria-invalid');
    await settle(element);

    expect(announced(entry, element)).toBe(false);

    if (entry.hasInvalidProperty) {
      element.invalid = true;

      await settle(element);

      expect(announced(entry, element)).toBe(true);
    }

    const wrapped = await mountCase(entry, `<mndw-field error="Required">${entry.markup}</mndw-field>`);

    expect(announced(entry, wrapped)).toBe(true);
  });

  it('never writes aria-invalid on its own host', async () => {
    const element = await mountCase(entry);

    await touchBy(element, new Event('invalid'));

    expect(announced(entry, element)).toBe(true);
    expect(element.hasAttribute('aria-invalid')).toBe(false);
  });

  it('follows a field error, a fixed value and the cleared error, ending valid and quiet', async () => {
    const element = await mountCase(entry, `<mndw-field label="Pick">${entry.markup}</mndw-field>`);
    const field = element.closest('mndw-field') as HTMLElement & {error: string; updateComplete: Promise<unknown>};

    await touchBy(element, new Event('invalid'));

    field.error = 'Required';
    await field.updateComplete;
    await settle(element);

    expect(announced(entry, element)).toBe(true);

    entry.fill(element);
    await settle(element, 2);

    expect(internalsOf.get(element)?.flags.valueMissing).toBeFalsy();
    expect(announced(entry, element)).toBe(true);

    field.error = '';
    await field.updateComplete;
    await settle(element);

    expect(announced(entry, element)).toBe(false);
    expect(element.hasAttribute('aria-invalid')).toBe(false);
  });

  it('keeps an author aria-invalid="false" even after the control was touched', async () => {
    const element = await mountCase(entry);

    element.setAttribute('aria-invalid', 'false');

    await touchBy(element, new Event('invalid'));

    expect(announced(entry, element)).toBe(false);
  });
});

describe.each(
  [
    {name: 'input', tag: MNDW_INPUT_TAG, markup: '<mndw-input type="number" min="10" value="5"></mndw-input>'},
    {name: 'textarea', tag: MNDW_TEXTAREA_TAG, markup: '<mndw-textarea maxlength="2" value="long"></mndw-textarea>'},
  ],
)('<mndw-$name> with a value that is wrong for another reason', ({tag, markup}) => {
  it('is announced at once, as nothing waits on the person for a value the page set out of range', async () => {
    const element = await mount(markup, tag as 'mndw-input');

    await settle(element, 2);

    const flags = internalsOf.get(element)?.flags;

    expect(flags?.valueMissing).toBeFalsy();
    expect(Object.values(flags ?? {}).includes(true)).toBe(true);
    expect(element.shadowRoot?.querySelector('input,textarea')?.getAttribute('aria-invalid')).toBe('true');
  });
});
