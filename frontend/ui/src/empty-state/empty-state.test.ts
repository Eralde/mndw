// @vitest-environment happy-dom
import {describe, expect, it} from 'vitest';
import {defineComponents, mount} from '../testing/index.js';
import {MNDW_EMPTY_STATE_TAG, MndwEmptyState} from './empty-state.js';

defineComponents([MNDW_EMPTY_STATE_TAG, MndwEmptyState]);

describe('<mndw-empty-state>', () => {
  it('renders its decorative icon, heading, optional text, and action slot', async () => {
    const element = await mount(
      '<mndw-empty-state icon="layout-dashboard" heading="No widgets" text="Add a plugin to get started">'
        + '<mndw-button slot="action">Browse plugins</mndw-button></mndw-empty-state>',
      MNDW_EMPTY_STATE_TAG,
    );

    const icon = element.shadowRoot?.querySelector('mndw-icon');

    expect(icon?.getAttribute('name')).toBe('layout-dashboard');
    expect(icon?.getAttribute('aria-hidden')).toBe('true');
    expect(element.shadowRoot?.querySelector('[part="title"]')?.textContent).toBe('No widgets');
    expect(element.shadowRoot?.querySelector('[part="text"]')?.textContent).toBe('Add a plugin to get started');
    expect(element.shadowRoot?.querySelector('[part="actions"]')?.hasAttribute('hidden')).toBe(false);
    expect(element.shadowRoot?.querySelector<HTMLSlotElement>('slot[name="action"]')?.assignedElements().length)
      .toBe(1);
  });

  it('omits empty optional text and uses a compact heading when requested', async () => {
    const element = await mount(
      '<mndw-empty-state compact heading-level="4" heading="No services"></mndw-empty-state>',
      MNDW_EMPTY_STATE_TAG,
    );

    expect(element.compact).toBe(true);
    expect(element.getAttribute('heading-level')).toBe('4');
    expect(element.shadowRoot?.querySelector('h4')?.textContent).toBe('No services');
    expect(element.shadowRoot?.querySelector('[part="text"]')).toBeNull();
    expect(element.shadowRoot?.querySelector('[part="actions"]')?.hasAttribute('hidden')).toBe(true);
    expect(element.shadowRoot?.querySelector('section')).toBeNull();
    expect(element.shadowRoot?.querySelector('div[part="container"]')).not.toBeNull();
    expect(element.shadowRoot?.querySelector('mndw-icon')).toBeNull();
  });

  it('renders heading-level 3 and reflects it to the attribute', async () => {
    const element = await mount('<mndw-empty-state heading="No widgets"></mndw-empty-state>', MNDW_EMPTY_STATE_TAG);

    element.headingLevel = 3;
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('h3')?.textContent).toBe('No widgets');
    expect(element.getAttribute('heading-level')).toBe('3');
  });
});

describe('<mndw-empty-state> optional content', () => {
  it('shows and hides the action wrapper as an action is added and removed', async () => {
    const element = await mount('<mndw-empty-state heading="No widgets"></mndw-empty-state>', MNDW_EMPTY_STATE_TAG);
    const actions = element.shadowRoot?.querySelector('[part="actions"]');
    const button = document.createElement('button');

    button.slot = 'action';

    element.append(button);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await element.updateComplete;

    expect(actions?.hasAttribute('hidden')).toBe(false);

    button.remove();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await element.updateComplete;

    expect(actions?.hasAttribute('hidden')).toBe(true);
  });

  it('renders no optional text when its attribute or property is cleared', async () => {
    const element = await mount(
      '<mndw-empty-state heading="No widgets" text="Try again"></mndw-empty-state>',
      MNDW_EMPTY_STATE_TAG,
    );

    element.removeAttribute('text');
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="text"]')).toBeNull();

    element.text = 'Try again';
    await element.updateComplete;
    element.text = undefined as unknown as string;
    await element.updateComplete;

    expect(element.shadowRoot?.querySelector('[part="text"]')).toBeNull();
  });
});
