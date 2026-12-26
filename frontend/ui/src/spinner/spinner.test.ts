// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {setMndwUiLocale} from '../i18n.js';
import {defineComponents, mount} from '../testing/index.js';
import {MNDW_SPINNER_TAG, MndwSpinner} from './spinner.js';

defineComponents([MNDW_SPINNER_TAG, MndwSpinner]);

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

describe('<mndw-spinner>', () => {
  it('announces its default loading label as a status', async () => {
    const element = await mount('<mndw-spinner></mndw-spinner>', MNDW_SPINNER_TAG);

    expect(latestInternals).toEqual({role: 'status', ariaLabel: 'Loading…'});
    expect(element.hasAttribute('role')).toBe(false);
    expect(element.hasAttribute('aria-label')).toBe(false);
    expect(element.shadowRoot?.querySelector('[part="label"]')?.textContent).toBe('Loading…');
    expect(element.shadowRoot?.querySelector('[part="spinner"]')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('uses a supplied label for the status announcement and visible text', async () => {
    const element = await mount('<mndw-spinner label="Reading packages"></mndw-spinner>', MNDW_SPINNER_TAG);

    expect(latestInternals).toEqual({role: 'status', ariaLabel: 'Reading packages'});
    expect(element.shadowRoot?.querySelector('[part="label"]')?.textContent).toBe('Reading packages');
  });

  it('updates its generated label when the UI locale changes', async () => {
    setMndwUiLocale('ru');

    const element = await mount('<mndw-spinner></mndw-spinner>', MNDW_SPINNER_TAG);

    expect(latestInternals?.ariaLabel).toBe('Загрузка…');

    setMndwUiLocale('en');
    await element.updateComplete;

    expect(latestInternals?.ariaLabel).toBe('Loading…');
  });

  it('keeps one visible label after a repeated-label update and a locale change', async () => {
    const element = await mount('<mndw-spinner label="Preparing"></mndw-spinner>', MNDW_SPINNER_TAG);

    element.label = 'Preparing';
    await element.updateComplete;
    setMndwUiLocale('ru');
    await element.updateComplete;

    const labels = element.shadowRoot?.querySelectorAll('[part="label"]');

    expect(latestInternals?.role).toBe('status');
    expect(latestInternals?.ariaLabel).toBe('Preparing');
    expect(labels).toHaveLength(1);
    expect(Array.from(labels?.[0]?.childNodes ?? []).filter((node) => node.nodeType === Node.TEXT_NODE)).toHaveLength(
      1,
    );
    expect(labels?.[0]?.textContent).toBe('Preparing');
  });

  it('uses the localized default when label attribute or property is cleared', async () => {
    const element = await mount('<mndw-spinner label="Reading packages"></mndw-spinner>', MNDW_SPINNER_TAG);

    element.removeAttribute('label');
    await element.updateComplete;

    expect(latestInternals?.ariaLabel).toBe('Loading…');
    expect(element.shadowRoot?.querySelector('[part="label"]')?.textContent).toBe('Loading…');

    element.label = 'Reading packages';
    await element.updateComplete;
    element.label = undefined as unknown as string;
    await element.updateComplete;

    expect(latestInternals?.ariaLabel).toBe('Loading…');
    expect(element.shadowRoot?.querySelector('[part="label"]')?.textContent).toBe('Loading…');
  });

  it('leaves an authored aria-label attribute intact', async () => {
    const element = await mount('<mndw-spinner aria-label="Owner label"></mndw-spinner>', MNDW_SPINNER_TAG);

    expect(element.getAttribute('aria-label')).toBe('Owner label');
    expect(latestInternals?.role).toBe('status');
  });
});
