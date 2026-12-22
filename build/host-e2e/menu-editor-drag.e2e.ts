/* eslint id-blacklist: 0 */
import {type CDPSession, type Locator, type Page, expect, test} from '@playwright/test';

declare global {
  interface Window {
    menuEditorFixture: {shape: () => string};
  }
}

const INITIAL = 'host:dashboard host:packages [g-net: plugin:backup plugin:wifi] [g-tools: ]';

const shape = (page: Page): Promise<string> => page.evaluate(() => window.menuEditorFixture.shape());

const handle = (page: Page, rowId: string): Locator => {
  return page.locator(`[data-row-id="${rowId}"][data-control="handle"]`);
};

const center = async (locator: Locator): Promise<{x: number; y: number}> => {
  await locator.scrollIntoViewIfNeeded();

  const box = await locator.boundingBox();

  if (box === null) {
    throw new Error('The element has no box');
  }

  return {x: box.x + box.width / 2, y: box.y + box.height / 2};
};

/** The point in the lower half of a row, where a drop goes after it. */
const lowerHalf = async (locator: Locator): Promise<{x: number; y: number}> => {
  const box = await locator.boundingBox();

  if (box === null) {
    throw new Error('The element has no box');
  }

  return {x: box.x + box.width / 2, y: box.y + box.height * 0.75};
};

test.beforeEach(async ({page}) => {
  await page.goto('/menu-editor.html');
  await expect(page.getByRole('heading', {name: 'Main menu'})).toBeVisible();
  await expect(handle(page, 'host:dashboard')).toBeVisible();
});

test('dragging a row by its handle with the mouse drops it into a group', async ({page}) => {
  const from = await center(handle(page, 'host:dashboard'));
  const to = await lowerHalf(page.locator('li.menu-row[data-row-id="plugin:backup"]'));

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, {steps: 8});

  await expect(page.locator('.menu-drop-line')).toBeVisible();
  expect(await shape(page)).toBe(INITIAL);

  await page.mouse.up();

  await expect.poll(() => shape(page)).toBe(
    'host:packages [g-net: plugin:backup host:dashboard plugin:wifi] [g-tools: ]',
  );
  await expect(page.locator('.menu-drop-line')).toHaveCount(0);
  await expect(handle(page, 'host:dashboard')).toBeFocused();
});

test('Ctrl+Z in the middle of a drag ends it without a drop, and the next drag works', async ({page}) => {
  const backup = page.locator('li.menu-row[data-row-id="plugin:backup"]');
  const dashboard = await center(handle(page, 'host:dashboard'));
  const intoGroup = await lowerHalf(backup);

  await page.mouse.move(dashboard.x, dashboard.y);
  await page.mouse.down();
  await page.mouse.move(intoGroup.x, intoGroup.y, {steps: 8});
  await page.mouse.up();
  await expect.poll(() => shape(page)).toBe(
    'host:packages [g-net: plugin:backup host:dashboard plugin:wifi] [g-tools: ]',
  );

  // Dashboard is in the group now. Drag it again, undo the first drop under the pointer, release.
  const inGroup = await center(handle(page, 'host:dashboard'));
  const top = await center(handle(page, 'host:packages'));

  await page.mouse.move(inGroup.x, inGroup.y);
  await page.mouse.down();
  await page.mouse.move(top.x, top.y, {steps: 8});
  await expect(page.locator('.menu-drop-line')).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect.poll(() => shape(page)).toBe(INITIAL);
  await page.mouse.up();

  await expect(page.locator('.menu-drop-line')).toHaveCount(0);
  await expect(page.locator('.menu-editor--dragging')).toHaveCount(0);
  await expect(page.locator('.menu-row--dragging')).toHaveCount(0);
  expect(await shape(page)).toBe(INITIAL);

  const entware = await center(handle(page, 'host:packages'));
  const target = await lowerHalf(backup);

  await page.mouse.move(entware.x, entware.y);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y, {steps: 8});
  await expect(page.locator('.menu-drop-line')).toBeVisible();
  await page.mouse.up();

  await expect.poll(() => shape(page)).toBe(
    'host:dashboard [g-net: plugin:backup host:packages plugin:wifi] [g-tools: ]',
  );
});

test.describe('with a touch screen', () => {
  test.use({hasTouch: true});

  const touch = async (
    session: CDPSession,
    type: 'touchStart' | 'touchMove' | 'touchEnd',
    point?: {x: number; y: number},
  ): Promise<void> => {
    await session.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: point === undefined ? [] : [{x: point.x, y: point.y}],
    });
  };

  test('dragging a row by its handle with a finger drops it into a group, and the page does not scroll', async ({page}) => {
    const session = await page.context().newCDPSession(page);
    const from = await center(handle(page, 'host:packages'));
    const to = await lowerHalf(page.locator('li.menu-row[data-row-id="plugin:wifi"]'));
    const scrolled = await page.evaluate(() => document.getElementById('app')?.scrollTop ?? 0);

    await touch(session, 'touchStart', from);

    for (let step = 1; step <= 8; step += 1) {
      await touch(session, 'touchMove', {
        x: from.x + (to.x - from.x) * step / 8,
        y: from.y + (to.y - from.y) * step / 8,
      });
    }

    await expect(page.locator('.menu-drop-line')).toBeVisible();

    await touch(session, 'touchEnd');

    await expect.poll(() => shape(page)).toBe(
      'host:dashboard [g-net: plugin:backup plugin:wifi host:packages] [g-tools: ]',
    );
    expect(await page.evaluate(() => document.getElementById('app')?.scrollTop ?? 0)).toBe(scrolled);
  });
});
