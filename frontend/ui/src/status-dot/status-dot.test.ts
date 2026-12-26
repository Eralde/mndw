// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {setMndwUiLocale} from '../i18n.js';
import {defineComponents, mount} from '../testing/index.js';
import {MNDW_STATUS_DOT_TAG, MndwStatusDot} from './status-dot.js';

defineComponents([MNDW_STATUS_DOT_TAG, MndwStatusDot]);

interface FakeInternals {
  role: string | null;
  ariaLabel: string | null;
}

let previousAttachInternals: PropertyDescriptor | undefined;
let latestInternals: FakeInternals | null = null;

beforeEach(() => {
  previousAttachInternals = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'attachInternals');

  Object.defineProperty(
    HTMLElement.prototype,
    'attachInternals',
    {
      configurable: true,
      writable: true,
      value(): ElementInternals {
        const record: FakeInternals = {role: null, ariaLabel: null};

        latestInternals = record;

        return {
          set role(value: string | null) {
            record.role = value;
          },
          set ariaLabel(value: string | null) {
            record.ariaLabel = value;
          },
        } as unknown as ElementInternals;
      },
    },
  );
});

afterEach(() => {
  setMndwUiLocale('en');

  if (previousAttachInternals) {
    Object.defineProperty(HTMLElement.prototype, 'attachInternals', previousAttachInternals);
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, 'attachInternals');
  }

  latestInternals = null;
});

describe('<mndw-status-dot>', () => {
  it('renders state with a text label exposed to assistive technology', async () => {
    const element = await mount(
      '<mndw-status-dot state="success" label="Backend running"></mndw-status-dot>',
      MNDW_STATUS_DOT_TAG,
    );

    expect(element.getAttribute('state')).toBe('success');
    expect(latestInternals).toEqual({role: 'img', ariaLabel: 'Backend running'});
    expect(element.shadowRoot?.querySelector('[part="label"]')?.textContent).toBe('Backend running');
    expect(element.shadowRoot?.querySelector('[part="dot"]')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('updates state and text when properties change', async () => {
    const element = await mount(
      '<mndw-status-dot state="neutral" label="Stopped"></mndw-status-dot>',
      MNDW_STATUS_DOT_TAG,
    );

    element.state = 'warning';
    element.label = 'Waiting for approval';

    await element.updateComplete;

    expect(element.getAttribute('state')).toBe('warning');
    expect(latestInternals?.ariaLabel).toBe('Waiting for approval');
    expect(element.shadowRoot?.querySelector('[part="label"]')?.textContent).toBe('Waiting for approval');
  });

  it('uses a localized label for an empty label', async () => {
    const element = await mount('<mndw-status-dot state="success"></mndw-status-dot>', MNDW_STATUS_DOT_TAG);

    expect(latestInternals?.ariaLabel).toBe('OK');
    expect(element.shadowRoot?.querySelector('[part="label"]')?.textContent).toBe('OK');

    setMndwUiLocale('ru');
    await element.updateComplete;

    expect(latestInternals?.ariaLabel).toBe('ОК');
    expect(element.shadowRoot?.querySelector('[part="label"]')?.textContent).toBe('ОК');
  });

  it.each(
    [
      ['neutral', 'Inactive'],
      ['warning', 'Warning'],
      ['danger', 'Error'],
      ['info', 'Info'],
    ] as const,
  )('uses the %s state name when label is blank', async (state, expectedLabel) => {
    const element = await mount(`<mndw-status-dot state="${state}" label=" "></mndw-status-dot>`, MNDW_STATUS_DOT_TAG);

    expect(latestInternals?.ariaLabel).toBe(expectedLabel);
    expect(element.shadowRoot?.querySelector('[part="label"]')?.textContent).toBe(expectedLabel);
  });

  it('does not overwrite an authored aria-label attribute', async () => {
    const element = await mount(
      '<mndw-status-dot state="warning" aria-label="Owner label"></mndw-status-dot>',
      MNDW_STATUS_DOT_TAG,
    );

    expect(element.getAttribute('aria-label')).toBe('Owner label');
    expect(latestInternals?.role).toBe('img');
    expect(latestInternals?.ariaLabel).toBe('Warning');
  });
});
