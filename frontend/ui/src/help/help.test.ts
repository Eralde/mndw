// @vitest-environment happy-dom
import {afterEach, beforeAll, describe, expect, it, vi} from 'vitest';
import {MNDW_BUTTON_TAG, MndwButton} from '../button/button.js';
import {setMndwUiLocale} from '../i18n.js';
import {defineComponents, mount as mountComponent, settle} from '../testing/index.js';
import {MNDW_TOOLTIP_TAG, MndwTooltip} from '../tooltip/tooltip.js';
import {MNDW_HELP_TAG, MndwHelp} from './help.js';

beforeAll(() => {
  defineComponents([MNDW_HELP_TAG, MndwHelp], [MNDW_BUTTON_TAG, MndwButton], [MNDW_TOOLTIP_TAG, MndwTooltip]);
});

afterEach(() => {
  vi.useRealTimers();
  setMndwUiLocale('en');
});

async function mount(html: string): Promise<MndwHelp> {
  const element = await mountComponent(html, MNDW_HELP_TAG);

  await settle(element, 2);

  return element;
}

function part<T extends Element>(element: MndwHelp, selector: string): T {
  const found = element.shadowRoot?.querySelector<T>(selector);

  if (!found) {
    throw new Error(`missing ${selector}`);
  }

  return found;
}

describe('<mndw-help>', () => {
  it('names its button from label and describes it with text', async () => {
    const element = await mount('<mndw-help label="About the schedule" text="Runs at night."></mndw-help>');
    const button = part<MndwButton>(element, 'mndw-button');
    const tooltip = part<MndwTooltip>(element, 'mndw-tooltip');
    const inner = button.shadowRoot?.querySelector('button');

    expect(button.getAttribute('aria-label')).toBe('About the schedule');
    expect(tooltip.text).toBe('Runs at night.');
    expect(button.getAttribute('aria-describedby')).toBe(`${tooltip.id}-description`);
    expect(`${inner?.getAttribute('aria-label')} ${inner?.getAttribute('aria-description') ?? ''}`).toContain(
      'Runs at night.',
    );
  });

  it('falls back to a localized name when label is empty', async () => {
    const element = await mount('<mndw-help text="Runs at night."></mndw-help>');
    const button = part<MndwButton>(element, 'mndw-button');

    expect(button.getAttribute('aria-label')).toBe('Help');

    setMndwUiLocale('ru');
    await settle(element);

    expect(button.getAttribute('aria-label')).toBe('Справка');
  });

  it('opens its tooltip on focus and closes it on Escape', async () => {
    const element = await mount('<mndw-help label="About" text="Runs at night."></mndw-help>');
    const button = part<MndwButton>(element, 'mndw-button');
    const tooltip = part<MndwTooltip>(element, 'mndw-tooltip');

    vi.useFakeTimers();
    button.dispatchEvent(new Event('focusin', {bubbles: true, composed: true}));
    await vi.advanceTimersByTimeAsync(tooltip.delay);
    await tooltip.updateComplete;

    expect(tooltip.hasAttribute('open')).toBe(true);

    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, composed: true}));
    await tooltip.updateComplete;

    expect(tooltip.hasAttribute('open')).toBe(false);
  });

  it('passes placement on to the tooltip, below the button by default', async () => {
    const element = await mount('<mndw-help text="Runs at night."></mndw-help>');
    const tooltip = part<MndwTooltip>(element, 'mndw-tooltip');

    expect(tooltip.placement).toBe('bottom');

    element.placement = 'right';

    await settle(element);

    expect(tooltip.placement).toBe('right');
  });
});
