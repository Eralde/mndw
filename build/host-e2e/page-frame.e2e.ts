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

// At 720 px and less an action with an icon shows only the icon, so "Download log" stays inline longer than
// "Clear log", which has no icon and keeps its text. The gap between the bordered buttons is 6 px, so the second action
// needs 410 px here, where it needed 390 px with a gap of 2 px.
const OVERFLOW_CASES = [
  {width: 410, inline: ['Refresh', 'Download log'], menu: ['Clear log']},
  {width: 350, inline: ['Refresh'], menu: ['Download log', 'Clear log']},
] as const;

for (const {width, inline, menu} of OVERFLOW_CASES) {
  test(
    `wraps the badge under the title and moves the last actions into the overflow menu at ${width} px`,
    async ({page}, testInfo) => {
      await page.setViewportSize({width, height: 844});
      await page.reload();

      const title = page.getByRole('heading', {name: 'Page frame fixture with a responsive title'});
      const badge = page.getByText('Status: ready');
      const titleBox = await title.boundingBox();
      const badgeBox = await badge.boundingBox();

      if (titleBox === null || badgeBox === null) {
        throw new Error('Narrow page header fixture geometry is missing');
      }

      expect(badgeBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);

      for (const name of ['Refresh', 'Download log', 'Clear log']) {
        await expect(page.getByRole('button', {name})).toHaveCount(inline.some((item) => item === name) ? 1 : 0);
      }

      await page.getByRole('button', {name: 'More actions'}).click();
      await expect(page.getByRole('menuitem')).toHaveText(menu);

      for (const name of menu) {
        await expect(page.getByRole('menuitem', {name})).toBeVisible();
      }

      await page.screenshot({path: testInfo.outputPath(`page-frame-narrow-${width}-light.png`), fullPage: true});
    },
  );
}

interface ActionBox {
  left: number;
  right: number;
  width: number;
  height: number;
  borderWidth: string;
  borderColor: string;
  background: string;
}

// The border and the fill are those of the native button inside the `mndw-button`. A change of theme or state fades
// them, so the colors are read after the transitions.
async function readActionBoxes(page: Page): Promise<ActionBox[]> {
  await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)));

  return page.locator('.mndw-page-frame__actions mndw-button').evaluateAll((buttons) =>
    buttons.map((button) => {
      const box = button.getBoundingClientRect();
      const style = getComputedStyle(button.shadowRoot?.querySelector('button') as HTMLElement);

      return {
        left: box.x,
        right: box.right,
        width: box.width,
        height: box.height,
        borderWidth: style.borderTopWidth,
        borderColor: style.borderTopColor,
        background: style.backgroundColor,
      };
    })
  );
}

test('draws the page actions with borders, apart from each other, and a pressed one differently', async ({page}) => {
  const refresh = page.locator('.mndw-page-frame__actions mndw-button').first();
  const before = await readActionBoxes(page);

  expect(before).toHaveLength(3);

  for (const [index, box] of before.entries()) {
    expect(box.borderWidth).toBe('1px');
    expect(box.borderColor).not.toBe('rgba(0, 0, 0, 0)');

    if (index > 0) {
      const gap = box.left - (before[index - 1]?.right ?? 0);

      expect(gap).toBeGreaterThanOrEqual(4);
      expect(gap).toBeLessThanOrEqual(8);
    }
  }

  for (const theme of ['Light theme', 'Dark theme']) {
    await page.getByRole('button', {name: theme}).click();

    const plain = (await readActionBoxes(page))[0];

    await refresh.evaluate((button) => button.setAttribute('aria-pressed', 'true'));

    const pressed = (await readActionBoxes(page))[0];

    expect(pressed?.borderColor).not.toBe(plain?.borderColor);
    expect(pressed?.background).not.toBe(plain?.background);

    await refresh.evaluate((button) => button.removeAttribute('aria-pressed'));
  }
});

test.describe('on a touch screen', () => {
  test.use({hasTouch: true, isMobile: true, viewport: {width: 600, height: 800}});

  test('keeps every page action at least 44 px square and 8 px from the next one', async ({page}) => {
    await page.reload();
    await expect(page.getByRole('button', {name: 'More actions'})).toBeVisible();

    const boxes = await readActionBoxes(page);

    expect(boxes.length).toBeGreaterThan(1);

    for (const [index, box] of boxes.entries()) {
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);

      if (index > 0) {
        expect(box.left - (boxes[index - 1]?.right ?? 0)).toBeGreaterThanOrEqual(8);
      }
    }
  });
});

test('shows only the icon of an action at 720 px and less and the text above', async ({page}) => {
  const actions = page.locator('.mndw-page-frame__actions mndw-button');

  // The text of an icon-only action stays its accessible name; an action without an icon keeps its text.
  await page.setViewportSize({width: 720, height: 844});
  await page.reload();
  await expect(actions).toHaveText(['', '', 'Clear log']);
  await expect(page.getByRole('button', {name: 'Download log'})).toBeVisible();

  await page.setViewportSize({width: 721, height: 844});
  await page.reload();
  await expect(actions).toHaveText(['', 'Download log', '']);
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

interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
  height: number;
}

async function openHeader(page: Page, query: string, width: number): Promise<void> {
  await page.setViewportSize({width, height: 844});
  await page.goto(`/page-frame.html?${query}`);
  await expect(page.locator('.mndw-page-frame__header')).toBeVisible();
}

async function boxOf(page: Page, selector: string): Promise<Box> {
  return page.locator(selector).first()
    .evaluate((element) => {
      const box = element.getBoundingClientRect();

      return {top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height};
    });
}

// The line a text stands on: an empty inline-block of no size rests on the baseline of its line, and as the last item of
// a flex row of baselines it does the same.
async function baselineOf(page: Page, selector: string): Promise<number> {
  return page.locator(selector).first()
    .evaluate((element) => {
      const probe = document.createElement('i');

      probe.style.cssText = 'display: inline-block; width: 0; height: 0';

      element.append(probe);

      const bottom = probe.getBoundingClientRect().bottom;

      probe.remove();

      return bottom;
    });
}

const STATUS_NAMES = ['short', 'long', 'reason', 'placeholder'] as const;

test.describe('the place of the status after the title', () => {
  test('takes a line under the title in a narrow header, and the header is as high for every status', async ({page}) => {
    const heights: number[] = [];

    for (const status of STATUS_NAMES) {
      await openHeader(page, `page=status&status=${status}`, 375);

      const title = await boxOf(page, '.mndw-page-frame__title');
      const badge = await boxOf(page, '.mndw-page-frame__slot .mndw-badge');
      const header = await boxOf(page, '.mndw-page-frame__header');

      expect(badge.top, status).toBeGreaterThanOrEqual(title.bottom - 0.5);
      expect(badge.left, status).toBeCloseTo(title.left, 0);
      expect(header.right, status).toBeLessThanOrEqual(375);

      heights.push(header.height);
    }

    expect(new Set(heights.map((height) => Math.round(height))).size, heights.join(', ')).toBe(1);
  });

  test('stands beside the title on a baseline in a wide header, and the header is as high for every status', async ({page}) => {
    const heights: number[] = [];

    for (const status of STATUS_NAMES) {
      await openHeader(page, `page=status&status=${status}`, 1280);

      const title = await boxOf(page, '.mndw-page-frame__title');
      const badge = await boxOf(page, '.mndw-page-frame__slot .mndw-badge');
      const header = await boxOf(page, '.mndw-page-frame__header');

      expect(badge.top, status).toBeLessThan(title.bottom);
      expect(badge.left, status).toBeGreaterThanOrEqual(title.right);

      const titleLine = await baselineOf(page, '.mndw-page-frame__title');
      const badgeLine = await baselineOf(page, '.mndw-page-frame__slot .mndw-badge');

      expect(Math.abs(titleLine - badgeLine), status).toBeLessThan(1);

      heights.push(header.height);
    }

    expect(new Set(heights.map((height) => Math.round(height))).size, heights.join(', ')).toBe(1);
  });

  test('changes the place by the width of the header, not by the width of the screen', async ({page}) => {
    await openHeader(page, 'page=status&status=short', 1000);

    // The sidebar and the padding take a fixed part of the screen: 34rem of header is this much screen.
    const wide = await boxOf(page, '.mndw-page-frame__header');
    const taken = 1000 - Math.round(wide.right - wide.left);
    const edge = 34 * 16;

    await openHeader(page, 'page=status&status=short', edge + taken);

    const title = await boxOf(page, '.mndw-page-frame__title');

    expect((await boxOf(page, '.mndw-page-frame__slot .mndw-badge')).top).toBeGreaterThanOrEqual(title.bottom - 0.5);

    await openHeader(page, 'page=status&status=short', edge + taken + 1);

    expect((await boxOf(page, '.mndw-page-frame__slot .mndw-badge')).top).toBeLessThan(title.bottom);
  });
});

test.describe('the header around the status after the title', () => {
  test('keeps the actions of the header inside it, and the ⋯ menu opens over the page', async ({page}) => {
    await openHeader(page, 'page=status&status=reason&actions=1', 320);
    await expectVisibleActionsInsideHeader(page);

    await page.getByRole('button', {name: 'More actions'}).click();
    await expect(page.getByRole('menuitem').first()).toBeVisible();
  });

  // The inline actions and the `⋯` button, counted after the header has settled.
  async function actionButtons(page: Page): Promise<number> {
    await expect(page.locator('.mndw-page-frame__actions')).toBeVisible();
    await page.evaluate(() =>
      new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    );

    return page.locator('.mndw-page-frame__actions mndw-button').count();
  }

  test('shows as many actions for one status as for another, because a status on its own line takes no room from them', async ({page}) => {
    for (const width of [320, 350, 375, 410]) {
      const counts: number[] = [];

      for (const status of STATUS_NAMES) {
        await openHeader(page, `page=status&status=${status}&actions=1`, width);
        counts.push(await actionButtons(page));
      }

      expect(new Set(counts).size, `${width} px: ${counts.join(', ')}`).toBe(1);
    }
  });

  test('keeps the actions of a wide header, and still counts a button that stands beside the title', async ({page}) => {
    for (const status of STATUS_NAMES) {
      await openHeader(page, `page=status&status=${status}&actions=1`, 1280);

      expect(await actionButtons(page), status).toBe(3);
    }

    // The round button of the Wi-Fi system page is beside the title at 375 px, so it still takes its room: one action
    // less than a page with a status under its title has there.
    await openHeader(page, 'page=icon&actions=1', 375);

    const withButton = await actionButtons(page);

    await openHeader(page, 'page=status&status=short&actions=1', 375);

    expect(withButton).toBe((await actionButtons(page)) - 1);

    await openHeader(page, 'page=icon&actions=1', 1280);

    expect(await actionButtons(page)).toBe(3);
  });

  for (const width of [375, 1280]) {
    test(`leaves the round icon button of the Wi-Fi system page beside the title, centered, at ${width} px`, async ({page}) => {
      await openHeader(page, 'page=icon', width);

      const title = await boxOf(page, '.mndw-page-frame__title');
      const button = await boxOf(page, '.extra-features-badge');

      expect(button.top).toBeLessThan(title.bottom);
      expect(button.left).toBeGreaterThanOrEqual(title.right);
      expect(Math.abs((button.top + button.bottom) / 2 - (title.top + title.bottom) / 2)).toBeLessThan(1);
    });
  }
});
