import {type Page, expect, test} from '@playwright/test';

type SelectPosition = 'select-first' | 'select-last';

async function openSelectAmong(page: Page, order: SelectPosition, width: number): Promise<void> {
  await page.setViewportSize({width, height: 700});
  await page.goto('/e2e/fixtures/sheet.html?count=3');
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
  await page.evaluate(
    (position) => {
      const select = document.querySelector('mndw-select');
      const edge = document.createElement('button');

      edge.id = 'edge';
      edge.textContent = 'Edge';

      if (!select) {
        throw new Error('missing select');
      }

      if (position === 'select-first') {
        select.after(edge);
      } else {
        select.before(edge);
      }
    },
    order,
  );
  await page.locator('mndw-select [part="trigger"]').click();
  await expect(page.locator('mndw-select-panel')).toBeVisible();
  // Tab must start on the listbox, not on the trigger, or the rows below would test something else.
  await expect(page.locator('mndw-select-panel [role="listbox"]')).toBeFocused();
}

// Popover rows (fallback overlay, layer at the end of <body>). The browser moves focus natively on Tab before the
// select's own focus step runs, and the wrap target here equals the native one, so these rows pin the end state and
// cannot go red on a regression. The sheet rows below can: the sheet traps focus and its close button sits outside
// the panel, so without a correct destination focus ends on <body>.
test('popover: Tab from the panel of the last tabbable select ends on the first control', async ({page}) => {
  await openSelectAmong(page, 'select-last', 1000);
  await page.keyboard.press('Tab');

  await expect(page.locator('mndw-select-panel')).toHaveCount(0);
  await expect(page.locator('#edge')).toBeFocused();
});

test('popover: Shift+Tab from the panel of the first tabbable select ends on the last control', async ({page}) => {
  await openSelectAmong(page, 'select-first', 1000);
  await page.keyboard.press('Shift+Tab');

  await expect(page.locator('mndw-select-panel')).toHaveCount(0);
  await expect(page.locator('#edge')).toBeFocused();
});

test('sheet: Tab from the panel of the last tabbable select wraps past the sheet close button', async ({page}) => {
  await openSelectAmong(page, 'select-last', 375);
  await page.keyboard.press('Tab');

  await expect(page.locator('mndw-select-panel')).toHaveCount(0);
  await expect(page.locator('#edge')).toBeFocused();
});

test('sheet: Shift+Tab from the panel of the first tabbable select wraps past the sheet close button', async ({page}) => {
  await openSelectAmong(page, 'select-first', 375);
  await page.keyboard.press('Shift+Tab');

  await expect(page.locator('mndw-select-panel')).toHaveCount(0);
  await expect(page.locator('#edge')).toBeFocused();
});
