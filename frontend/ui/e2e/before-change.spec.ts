import {type Page, expect, test} from '@playwright/test';

const FIXTURE = '/e2e/fixtures/before-change.html';

async function open(page: Page, focus: 'cancel' | 'confirm'): Promise<void> {
  await page.goto(`${FIXTURE}?focus=${focus}`);
  await page.waitForSelector('html[data-ready="true"]');
  await page.focus('#toggle');
}

// The fixture dialog applies the host overlay's held-key guard, so a key held on the switch answers nothing.
for (const key of ['Enter', ' '] as const) {
  const name = key === ' ' ? 'Space' : key;

  for (const focus of ['cancel', 'confirm'] as const) {
    // Playwright marks every `keyboard.down` of a key that is already down as an auto-repeat (`event.repeat`).
    test(`holding ${name} on the switch opens the dialog and answers nothing (${focus} focused)`, async ({page}) => {
      await open(page, focus);

      await page.keyboard.down(key);
      await expect(page.locator('#dialog')).toBeVisible();
      await expect.poll(() => page.evaluate(() => window.__beforeChangeFocusedId())).toBe(focus);

      for (let repeat = 0; repeat < 10; repeat += 1) {
        await page.keyboard.down(key);
      }

      await page.keyboard.up(key);

      await expect(page.locator('#dialog')).toBeVisible();
      expect(await page.evaluate(() => window.__beforeChange)).toEqual({before: 1, confirmed: 0, cancelled: 0});
      await expect(page.locator('#toggle')).toHaveAttribute('aria-checked', 'true');
    });
  }
}

test('Enter on the switch with no repeat still opens the dialog and a separate Enter answers it', async ({page}) => {
  await open(page, 'cancel');

  await page.keyboard.press('Enter');
  await expect(page.locator('#dialog')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__beforeChangeFocusedId())).toBe('cancel');
  await expect(page.locator('#toggle')).toHaveAttribute('aria-checked', 'true');

  await page.keyboard.press('Enter');
  await expect(page.locator('#dialog')).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.__beforeChangeFocusedId())).toBe('toggle');
  expect(await page.evaluate(() => window.__beforeChange)).toEqual({before: 1, confirmed: 0, cancelled: 1});
});
