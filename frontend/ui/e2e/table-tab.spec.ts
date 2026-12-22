import {type Page, expect, test} from '@playwright/test';

test.beforeEach(async ({page}) => {
  await page.goto('/e2e/fixtures/table-tab.html');
  await page.waitForSelector('html[data-ready="true"]');
});

// Names the focused control: the id of a plain element, or the data-test-id of the cell control that owns the
// focused shadow element.
async function focusedName(page: Page): Promise<string> {
  return page.evaluate(() => {
    let active: Element | null = document.activeElement;

    while (active?.shadowRoot?.activeElement) {
      const host: Element = active;

      active = host.shadowRoot?.activeElement ?? null;

      if (host.hasAttribute('data-test-id')) {
        return host.getAttribute('data-test-id') ?? '';
      }
    }

    return active?.getAttribute('data-test-id') || active?.id || active?.getAttribute('part') || active?.tagName || '';
  });
}

async function press(page: Page, key: string, steps: number): Promise<string[]> {
  const path: string[] = [];

  for (let index = 0; index < steps; index += 1) {
    await page.keyboard.press(key);
    path.push(await focusedName(page));
  }

  return path;
}

test('Tab goes from the control before the table through the cell controls to the control after it', async ({page}) => {
  await page.locator('#before').focus();

  // The column menu trigger comes first in the table's own DOM, then each row's button and switch.
  expect(await press(page, 'Tab', 5)).toEqual([
    'column-menu-trigger',
    'button-row-1',
    'switch-row-1',
    'button-row-2',
    'switch-row-2',
  ]);

  await page.locator('#between').focus();
  await page.keyboard.press('Shift+Tab');

  expect(await focusedName(page)).toBe('switch-row-12');
});

test('Shift+Tab goes back through the cell controls in reverse order', async ({page}) => {
  await page.locator('#between').focus();

  expect(await press(page, 'Shift+Tab', 4)).toEqual([
    'switch-row-12',
    'button-row-12',
    'switch-row-11',
    'button-row-11',
  ]);

  await page.locator('[data-test-id="button-row-1"]').focus();

  expect(await press(page, 'Shift+Tab', 2)).toEqual(['column-menu-trigger', 'before']);
});

test('Tab visits every cell control exactly once and leaves the table', async ({page}) => {
  await page.locator('#before').focus();

  const path = await press(page, 'Tab', 1 + 12 * 2 + 1);

  expect(path.filter((name) => name.startsWith('button-'))).toHaveLength(12);
  expect(path.filter((name) => name.startsWith('switch-'))).toHaveLength(12);
  expect(path.at(-1)).toBe('between');
});

test('a table without cell controls is a Tab stop that scrolls with the arrow keys', async ({page}) => {
  await page.locator('#between').focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');

  expect(await focusedName(page)).toBe('viewport');

  const viewport = page.locator('#plain-table [part="viewport"]');

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');

  // Chromium animates keyboard scrolling, so the offset is polled.
  await expect.poll(() => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  await page.keyboard.press('ArrowRight');

  await expect.poll(() => viewport.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);

  await page.keyboard.press('Tab');

  expect(await focusedName(page)).toBe('after');
});
