// @vitest-environment happy-dom
import {describe, expect, it} from 'vitest';
import {MNDW_CHECKBOX_TAG, MndwCheckbox} from '../checkbox/checkbox.js';
import {MNDW_RADIO_GROUP_TAG, MndwRadioGroup} from '../radio/radio-group.js';
import {MNDW_SEGMENTED_TAG, MndwSegmented} from '../segmented/segmented.js';
import {MNDW_SLIDER_TAG, MndwSlider} from '../slider/slider.js';
import {MNDW_SWITCH_TAG, MndwSwitch} from '../switch/switch.js';
import {MNDW_TAB_PANEL_TAG, MndwTabPanel} from '../tabs/tab-panel.js';
import {MNDW_TAB_TAG, MndwTab} from '../tabs/tab.js';
import {MNDW_TABS_TAG, MndwTabs} from '../tabs/tabs.js';
import {defineComponents, mount} from '../testing/index.js';

defineComponents(
  [MNDW_CHECKBOX_TAG, MndwCheckbox],
  [MNDW_RADIO_GROUP_TAG, MndwRadioGroup],
  [MNDW_SEGMENTED_TAG, MndwSegmented],
  [MNDW_SLIDER_TAG, MndwSlider],
  [MNDW_SWITCH_TAG, MndwSwitch],
  [MNDW_TAB_PANEL_TAG, MndwTabPanel],
  [MNDW_TAB_TAG, MndwTab],
  [MNDW_TABS_TAG, MndwTabs],
);

/** The author attributes `<mndw-tabs>` must leave alone while it manages its own on the tabs and panels. */
const AUTHOR_ROWS = [
  ['aria-describedby', 'hint'],
  ['aria-keyshortcuts', 'Alt+K'],
  ['aria-roledescription', 'custom'],
] as const;

describe('an author aria-label names a host-ARIA element', () => {
  it.each([MNDW_CHECKBOX_TAG, MNDW_SWITCH_TAG, MNDW_SLIDER_TAG, MNDW_RADIO_GROUP_TAG, MNDW_SEGMENTED_TAG] as const)(
    '<%s> keeps it over its own label',
    async (tag) => {
      const element = await mount(`<${tag} aria-label="Authored" label="Own"></${tag}>`, tag);

      Reflect.set(element, 'disabled', true);
      await element.updateComplete;

      expect(element.getAttribute('aria-label')).toBe('Authored');
    },
  );
});

describe('<mndw-tabs> keeps its ARIA on the tabs and panels', () => {
  const MARKUP = (tabAttributes: string, panelAttributes: string) =>
    `<mndw-tabs value="one"><mndw-tab id="one" ${tabAttributes}>One</mndw-tab>`
    + `<mndw-tab-panel for="one" ${panelAttributes}>Panel</mndw-tab-panel></mndw-tabs>`;

  it.each(AUTHOR_ROWS)('leaves an author %s on a tab and on a panel alone', async (name, value) => {
    const element = await mount(MARKUP(`${name}="${value}"`, `${name}="${value}"`), MNDW_TABS_TAG);

    await element.updateComplete;
    await Promise.resolve();

    expect(document.querySelector('mndw-tab')?.getAttribute(name)).toBe(value);
    expect(document.querySelector('mndw-tab-panel')?.getAttribute(name)).toBe(value);
  });
});
