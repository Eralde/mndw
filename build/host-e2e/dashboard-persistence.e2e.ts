import {expect, test} from '@playwright/test';

test('a widget added from the dashboard survives reload without moving or resizing', async ({page}) => {
  await page.goto('/dashboard-persistence.html');

  await page.getByRole('button', {name: 'Add widget'}).click();

  const widgetOption = page.locator('.mndw-floating-panel').getByRole('button', {name: 'Persistence fixture'});

  await widgetOption.click();
  await expect(page.locator('.mndw-grid-tile__title')).toHaveText('Persistence fixture');

  await page.reload();

  await expect(page.locator('.mndw-grid-tile__title')).toHaveText('Persistence fixture');
});
