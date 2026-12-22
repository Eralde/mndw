import {type Page, expect, test} from '@playwright/test';

test.beforeEach(async ({page}) => {
  await page.goto('/page-frame.html');
  await expect(page.getByRole('heading', {name: 'Page frame fixture with a responsive title'})).toBeVisible();
});

async function expectVisibleActionsInsideHeader(page: Page): Promise<void> {
  const header = page.locator('.mndw-page-frame__header');
  const headerBox = await header.boundingBox();
  const viewportWidth = page.viewportSize()?.width;
  const viewportHeight = page.viewportSize()?.height;

  if (headerBox === null || viewportWidth === undefined || viewportHeight === undefined) {
    throw new Error('Page header fixture geometry is missing');
  }

  const buttons = page.locator('.mndw-page-frame__actions mndw-button');
  const count = await buttons.count();

  expect(count).toBeGreaterThan(0);

  for (let index = 0; index < count; index += 1) {
    const buttonBox = await buttons.nth(index).boundingBox();

    if (buttonBox === null) {
      throw new Error(`Page header action ${index} has no visible geometry`);
    }

    expect(buttonBox.x).toBeGreaterThanOrEqual(headerBox.x);
    expect(buttonBox.y).toBeGreaterThanOrEqual(headerBox.y);
    expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(headerBox.x + headerBox.width + 0.5);
    expect(buttonBox.y + buttonBox.height).toBeLessThanOrEqual(headerBox.y + headerBox.height + 0.5);
    expect(buttonBox.x).toBeGreaterThanOrEqual(0);
    expect(buttonBox.y).toBeGreaterThanOrEqual(0);
    expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(viewportWidth + 0.5);
    expect(buttonBox.y + buttonBox.height).toBeLessThanOrEqual(viewportHeight + 0.5);
  }

  const moreButton = page.getByRole('button', {name: 'More actions'});
  const moreBox = await moreButton.boundingBox();

  if (moreBox === null) {
    throw new Error('Page header overflow button has no visible geometry');
  }

  expect(moreBox.x).toBeGreaterThanOrEqual(headerBox.x);
  expect(moreBox.x + moreBox.width).toBeLessThanOrEqual(headerBox.x + headerBox.width + 0.5);
  expect(moreBox.x).toBeGreaterThanOrEqual(0);
  expect(moreBox.x + moreBox.width).toBeLessThanOrEqual(viewportWidth + 0.5);
}

test('places the title, badge, and page actions in a shared header', async ({page}, testInfo) => {
  const title = page.getByRole('heading', {name: 'Page frame fixture with a responsive title'});
  const badge = page.getByText('Status: ready');
  const download = page.getByRole('button', {name: 'Download log'});
  const clear = page.getByRole('button', {name: 'Clear log'});
  const titleBox = await title.boundingBox();
  const badgeBox = await badge.boundingBox();

  if (titleBox === null || badgeBox === null) {
    throw new Error('Page header fixture geometry is missing');
  }

  expect(badgeBox.y).toBeLessThan(titleBox.y + titleBox.height);
  await expect(download).toBeVisible();
  await expect(clear).toBeVisible();
  await expect(page.locator('.mndw-page-frame__actions')).toHaveAttribute('role', 'group');
  await page.screenshot({path: testInfo.outputPath('page-frame-wide-light.png'), fullPage: true});
});

test('keeps every visible action inside the header and viewport at 350 and 768 px', async ({page}) => {
  for (const width of [350, 768]) {
    await page.setViewportSize({width, height: 844});
    await page.reload();
    await expect(page.getByRole('button', {name: 'More actions'})).toBeVisible();
    await expectVisibleActionsInsideHeader(page);
  }
});

test('wraps the badge under the title and moves the last actions into the overflow menu', async ({page}, testInfo) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.reload();

  const title = page.getByRole('heading', {name: 'Page frame fixture with a responsive title'});
  const badge = page.getByText('Status: ready');
  const titleBox = await title.boundingBox();
  const badgeBox = await badge.boundingBox();

  if (titleBox === null || badgeBox === null) {
    throw new Error('Narrow page header fixture geometry is missing');
  }

  expect(badgeBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
  await expect(page.getByRole('button', {name: 'Refresh'})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Download log'})).toHaveCount(0);
  await expect(page.getByRole('button', {name: 'Clear log'})).toHaveCount(0);
  await page.getByRole('button', {name: 'More actions'}).click();
  await expect(page.getByRole('menuitem')).toHaveText(['Download log', 'Clear log']);
  await expect(page.getByRole('menuitem', {name: 'Download log'})).toBeVisible();
  await expect(page.getByRole('menuitem', {name: 'Clear log'})).toBeVisible();
  await page.screenshot({path: testInfo.outputPath('page-frame-narrow-light.png'), fullPage: true});
});

test('keeps the after-title slot focus ring visible without clipping', async ({page}) => {
  const badge = page.getByRole('button', {name: 'Status: ready'});
  const slot = page.locator('.mndw-page-frame__slot--after-title');

  await badge.focus();
  await expect(badge).toBeFocused();
  await expect(badge).toHaveCSS('outline-style', 'solid');

  const slotAllowsFocusRing = await slot.evaluate((element) => {
    const slotStyle = getComputedStyle(element);

    return slotStyle.overflowX === 'visible' && slotStyle.overflowY === 'visible';
  });

  expect(slotAllowsFocusRing).toBe(true);
});

test('removes plugin header content for loading and errors and supports a bare page', async ({page}) => {
  await page.getByRole('link', {name: 'Frame fixture'}).click();
  await expect(page.getByText('Status: ready')).toBeVisible();
  await expect(page.locator('.mndw-page-frame__actions')).toBeVisible();

  await page.getByRole('link', {name: 'Loading fixture'}).click();
  await expect(page.getByRole('heading', {name: 'Loading fixture'})).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Fixture page is loading');
  await expect(page.getByText('Status: ready')).toHaveCount(0);
  await expect(page.locator('.mndw-page-frame__actions')).toHaveCount(0);

  const afterTitle = page.locator('.mndw-page-frame__after-title');
  const end = page.locator('.mndw-page-frame__end');

  await expect(afterTitle).toBeEmpty();
  await expect(end).toBeEmpty();
  expect(await afterTitle.evaluate((element) => element.getBoundingClientRect().width)).toBe(0);
  expect(await end.evaluate((element) => element.getBoundingClientRect().width)).toBe(0);

  await page.getByRole('link', {name: 'Error fixture'}).click();
  await expect(page.getByRole('heading', {name: 'Error fixture'})).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('Fixture page failed to load');
  await expect(page.getByText('Status: ready')).toHaveCount(0);
  await expect(page.locator('.mndw-page-frame__actions')).toHaveCount(0);

  await page.getByRole('link', {name: 'Bare fixture'}).click();

  const title = page.getByRole('heading', {name: 'Terminal fixture'});

  await expect(title).toHaveCount(1);
  await expect(page.locator('.mndw-page-frame__header')).toHaveClass(/mndw-visually-hidden/u);
  await expect(page.locator('.mndw-page-frame__actions')).toHaveCount(0);
});

test('moves focus after keyboard navigation and keeps a keyboard-only focus ring', async ({page}, testInfo) => {
  const loadingLink = page.getByRole('link', {name: 'Loading fixture'});

  await loadingLink.focus();
  await page.keyboard.press('Enter');

  const heading = page.getByRole('heading', {name: 'Loading fixture'});

  await expect(heading).toBeFocused();
  await expect(heading).toHaveCSS('outline-style', 'solid');
  await page.screenshot({path: testInfo.outputPath('page-frame-keyboard-focus.png'), fullPage: true});

  await page.getByRole('link', {name: 'Error fixture'}).click();

  const mouseHeading = page.getByRole('heading', {name: 'Error fixture'});

  await expect(mouseHeading).toBeFocused();
  await expect(mouseHeading).toHaveCSS('outline-style', 'none');
});

test('uses dark theme colors after changing themes', async ({page}) => {
  const fixture = page.locator('.page-frame-fixture');
  const lightText = await fixture.evaluate((element) => getComputedStyle(element).color);

  await page.getByRole('button', {name: 'Dark theme'}).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

  const darkText = await fixture.evaluate((element) => getComputedStyle(element).color);

  expect(darkText).not.toBe(lightText);
});
