import {expect, test} from '@playwright/test';

test('home page loads under the base path', async ({page}) => {
  const response = await page.goto('');
  const heading = page.getByRole('heading', {level: 1});

  expect(response?.status()).toBe(200);
  await expect(heading).toHaveCount(1);
  await expect(heading).toBeVisible();
  await expect(heading).toHaveAccessibleName(/^mndw$/);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`home heading shows one loaded logo picture in the ${scheme} theme`, async ({page}) => {
    await page.emulateMedia({colorScheme: scheme});
    await page.goto('');

    const heading = page.getByRole('heading', {level: 1});
    const pictures = heading.locator('img');

    await expect(page.locator('html')).toHaveClass(scheme === 'dark' ? /(^|\s)dark(\s|$)/ : /^(?!.*\bdark\b)/);
    await expect(pictures).toHaveCount(2);

    const states = await pictures.evaluateAll((images) => {
      return images.map((image) => {
        const picture = image as HTMLImageElement;

        return {
          loaded: picture.complete && picture.naturalWidth > 0,
          path: new URL(picture.src).pathname,
          shown: picture.getClientRects().length > 0 && getComputedStyle(picture).visibility !== 'hidden',
        };
      });
    });
    const shown = states.filter((state) => state.shown);

    expect(shown).toHaveLength(1);
    expect(shown[0]?.loaded).toBe(true);
    expect(shown[0]?.path).toBe(scheme === 'dark' ? '/mndw/logo-dark.svg' : '/mndw/logo.svg');
    await expect(heading).toHaveAccessibleName(/^mndw$/);
  });
}
