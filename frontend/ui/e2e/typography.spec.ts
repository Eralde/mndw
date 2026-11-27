import {expect, test} from '@playwright/test';

test.beforeEach(async ({page}) => {
  await page.goto('/e2e/fixtures/typography.html');
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
});

test('sets the 14 px body role on component hosts', async ({page}) => {
  const fontSize = await page.locator('#emphasis-checkbox').evaluate((element) => getComputedStyle(element).fontSize);

  expect(fontSize).toBe('14px');
});

test('keeps surrounding weight and style on a checkbox label', async ({page}) => {
  const label = await page.locator('#emphasis-checkbox').evaluate((element) => {
    const part = element.shadowRoot?.querySelector('[part="label"]');

    if (!part) {
      throw new Error('checkbox label part missing');
    }

    const style = getComputedStyle(part);

    return {fontWeight: style.fontWeight, fontStyle: style.fontStyle};
  });

  expect(label).toEqual({fontWeight: '600', fontStyle: 'italic'});
});

test('keeps surrounding tabular figures in an input', async ({page}) => {
  const numerals = await page.locator('#numerals-input').evaluate((element) => {
    const input = element.shadowRoot?.querySelector('input');

    if (!input) {
      throw new Error('inner input missing');
    }

    return getComputedStyle(input).fontVariantNumeric;
  });

  expect(numerals).toBe('tabular-nums');
});
