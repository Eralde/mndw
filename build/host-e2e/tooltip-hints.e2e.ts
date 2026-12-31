/* eslint id-blacklist: 0 */
import {type Locator, type Page, expect, test} from '@playwright/test';

declare global {
  interface Window {
    tooltipHintsFixture: {toggleCalls: () => number};
  }
}

const LONG_NAME = 'a-package-with-a-very-long-name-that-the-column-cuts-off';

test.beforeEach(async ({page}) => {
  await page.goto('/tooltip-hints.html');
  await expect(page.getByRole('heading', {name: 'Services'})).toBeVisible();
});

// Presses Tab until the focused element matches, so the test does not depend on how many stops come before it.
async function tabTo(page: Page, selector: string): Promise<void> {
  for (let press = 0; press < 20; press += 1) {
    await page.keyboard.press('Tab');

    if (await page.evaluate((query) => document.activeElement?.matches(query) ?? false, selector)) {
      return;
    }
  }

  throw new Error(`Tab never reached ${selector}`);
}

function openTooltip(page: Page): Locator {
  return page.locator('mndw-tooltip[open]');
}

test('the theme button shows its hint on keyboard focus and keeps its accessible name', async ({page}) => {
  await tabTo(page, '.mndw-header__theme-toggle');

  await expect(openTooltip(page)).toHaveCount(1);
  await expect(openTooltip(page).locator('[part="tooltip"]')).toHaveText(/^Switch to (dark|light|system) theme$/);
  await expect(page.getByRole('button', {name: /^Color theme: /})).toBeVisible();
});

test('a locked autostart switch shows why on keyboard focus of its wrapper', async ({page}) => {
  await tabTo(page, '#locked .lock-reason');

  await expect(openTooltip(page)).toHaveCount(1);
  await expect(openTooltip(page).locator('[part="tooltip"]')).toHaveText('Protected service');
});

test('a switch that becomes pinned after a toggle keeps its node and focus moves to the wrapper with the reason', async ({page}) => {
  await tabTo(page, '#pinnable mndw-switch');
  await page.evaluate(() => {
    (window as unknown as {pinnedSwitch: Element | null}).pinnedSwitch = document.activeElement;
  });
  await page.keyboard.press('Space');

  await expect.poll(() => page.evaluate(() => window.tooltipHintsFixture.toggleCalls())).toBe(1);
  await expect(page.locator('#pinnable .lock-reason')).toHaveAttribute('tabindex', '0');
  await expect(page.locator('#pinnable mndw-switch')).toHaveJSProperty('disabled', true);

  // A form-associated switch that becomes disabled loses focus in Chromium; the wrapper takes it over.
  await expect(page.locator('#pinnable .lock-reason')).toBeFocused();

  const sameNode = await page.evaluate(() => {
    const kept = (window as unknown as {pinnedSwitch: Element | null}).pinnedSwitch;

    return kept !== null && kept === document.querySelector('#pinnable mndw-switch');
  });

  expect(sameNode).toBe(true);
  await expect(openTooltip(page)).toHaveCount(1);
  await expect(openTooltip(page).locator('[part="tooltip"]')).toHaveText(
    'Autostart is fixed by ENABLED= in the script',
  );
});

test('a cut-off package name opens its full text on focus, a name that fits has no tab stop', async ({page}) => {
  const cutOff = page.locator('#plain-long .package-name');

  await expect(cutOff).toHaveAttribute('tabindex', '0');
  await expect(page.locator('#plain-short .package-name')).not.toHaveAttribute('tabindex', /.*/);

  await tabTo(page, '#plain-long .package-name');

  await expect(cutOff).toBeFocused();
  await expect(openTooltip(page)).toHaveCount(1);
  await expect(openTooltip(page).locator('[part="tooltip"]')).toHaveText(LONG_NAME);
});

test('the focus outline of a cut-off name is not clipped by its cell', async ({page}) => {
  await tabTo(page, 'mndw-table .package-name[tabindex="0"]');

  await expect(page.locator('mndw-table .package-name', {hasText: LONG_NAME})).toBeFocused();

  const report = await page.evaluate(() => {
    const focused = document.activeElement;

    if (focused === null) {
      return {outline: 'none', clippedBy: ['no focused element']};
    }

    const style = getComputedStyle(focused);
    const outline = style.outlineStyle === 'none'
      ? 0
      : parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
    const box = focused.getBoundingClientRect();
    const clippedBy: string[] = [];
    let node: Node | null = focused.parentNode;

    while (node !== null) {
      const owner = node instanceof ShadowRoot ? node.host : node;

      if (owner instanceof HTMLElement && owner !== document.body && owner !== document.documentElement) {
        const ownerStyle = getComputedStyle(owner);

        if (ownerStyle.overflowX !== 'visible' || ownerStyle.overflowY !== 'visible') {
          const rect = owner.getBoundingClientRect();
          const inside = box.left - outline >= rect.left + owner.clientLeft
            && box.top - outline >= rect.top + owner.clientTop
            && box.right + outline <= rect.left + owner.clientLeft + owner.clientWidth
            && box.bottom + outline <= rect.top + owner.clientTop + owner.clientHeight;

          if (!inside) {
            clippedBy.push(`${owner.localName}.${owner.className} part=${owner.getAttribute('part') ?? ''}`);
          }
        }
      }

      node = node instanceof ShadowRoot ? node.host : node.parentNode;
    }

    return {outline: `${outline}px (${style.outlineStyle})`, clippedBy};
  });

  expect(report.outline).not.toBe('0px (none)');
  expect(report.clippedBy).toEqual([]);
});

test.describe('the language control on a phone', () => {
  test.use({viewport: {width: 375, height: 667}, hasTouch: true, isMobile: true});

  test('on a phone the language control shows its code, describes itself by the language and lists the names', async ({page}) => {
    const select = page.locator('.mndw-header__locale-select');
    const value = select.locator('[part="value"]');
    const trigger = page.getByRole('button', {name: 'Language', exact: true});

    await expect(trigger).toBeVisible();
    await expect(trigger).toHaveAccessibleDescription('English');
    await expect(value).toHaveCSS('font-size', '0px');

    const code = await value.evaluate((element) => getComputedStyle(element, '::after').content);
    const closedWidth = (await value.boundingBox())?.width ?? 0;

    expect(code).toBe('"EN"');

    await select.click();

    const english = page.getByRole('option', {name: 'English'});

    await expect(english).toBeVisible();
    await expect(page.getByRole('option', {name: 'Русский'})).toBeVisible();

    // The sheet is titled with the plain name of the control, not with the language in use.
    const sheet = page.getByRole('dialog', {name: 'Language', exact: true});

    await expect(sheet).toBeVisible();
    await expect(sheet).not.toContainText('Language:');

    const listedLabel = english.locator('span').first();
    const listedBox = await listedLabel.boundingBox();
    const listedWidth = listedBox?.width ?? 0;

    expect(listedWidth).toBeGreaterThan(closedWidth);
  });
});
