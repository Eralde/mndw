/* eslint id-blacklist: 0 */
import {type Locator, type Page, expect, test} from '@playwright/test';

declare global {
  interface Window {
    orderOverlayFixture: {commits: string[][]; isOpen: () => boolean};
  }
}

const CLOCK = 'widget-clock:1';
const TRAFFIC_1 = 'widget-traffic:1';
const TRAFFIC_2 = 'widget-traffic:2';
const WIFI = 'widget-wifi:1';
const INITIAL = ['Clock', 'Traffic 1', 'Traffic 2', 'Wi-Fi'];

const PREVIEW = '.mndw-reorder-preview';
const LINE = '.mndw-reorder-line';

// The floating copy has the same labels, so the cards are looked for inside the overlay only.
const labels = (page: Page): Promise<string[]> => {
  return page.locator('.mndw-order-overlay .mndw-order-card__label').allTextContents();
};

const card = (page: Page, label: string): Locator => {
  return page.locator('.mndw-order-overlay .mndw-order-card').filter({hasText: label});
};

const handle = (page: Page, label: string): Locator => {
  return page.locator(`.mndw-order-overlay [data-mndw-reorder-handle][aria-label="Reorder ${label}"]`);
};

const isOpen = (page: Page): Promise<boolean> => page.evaluate(() => window.orderOverlayFixture.isOpen());

const commits = (page: Page): Promise<string[][]> => page.evaluate(() => window.orderOverlayFixture.commits);

const save = (page: Page): Promise<void> => page.getByRole('button', {name: 'Save'}).click();

const center = async (locator: Locator): Promise<{x: number; y: number}> => {
  const box = await locator.boundingBox();

  if (box === null) {
    throw new Error('The element has no box');
  }

  return {x: box.x + box.width / 2, y: box.y + box.height / 2};
};

/** The point in the lower half of a card, where a drop goes after it. */
const lowerHalf = async (locator: Locator): Promise<{x: number; y: number}> => {
  const box = await locator.boundingBox();

  if (box === null) {
    throw new Error('The element has no box');
  }

  return {x: box.x + box.width / 2, y: box.y + box.height * 0.75};
};

test.use({viewport: {width: 390, height: 844}});

test.beforeEach(async ({page}) => {
  await page.goto('/order-overlay.html');
  await expect(handle(page, 'Clock')).toBeVisible();
  expect(await labels(page)).toEqual(INITIAL);
});

test.describe('with a touch screen', () => {
  test.use({hasTouch: true, isMobile: true});

  test('a finger on a handle moves the card on release, above the panel, and Save reports the new order', async ({page}) => {
    const session = await page.context().newCDPSession(page);
    const touch = async (
      type: 'touchStart' | 'touchMove' | 'touchEnd',
      point?: {x: number; y: number},
    ): Promise<void> => {
      await session.send(
        'Input.dispatchTouchEvent',
        {
          type,
          touchPoints: point === undefined ? [] : [{x: point.x, y: point.y}],
        },
      );
    };
    const from = await center(handle(page, 'Clock'));
    const to = await lowerHalf(card(page, 'Traffic 1'));

    await touch('touchStart', from);

    for (let step = 1; step <= 8; step += 1) {
      await touch('touchMove', {x: from.x + (to.x - from.x) * step / 8, y: from.y + (to.y - from.y) * step / 8});
    }

    await expect(page.locator(LINE)).toBeVisible();
    await expect(page.locator(PREVIEW)).toHaveCount(1);
    // The copy and the line are in the browser's top layer, so they are above the overlay's own layers.
    expect(await page.locator('.mndw-reorder-layer').evaluate((layer) => layer.matches(':popover-open'))).toBe(true);
    // The list does not change before the release, and the card stays in it, dimmed.
    expect(await labels(page)).toEqual(INITIAL);
    await expect(card(page, 'Clock')).toHaveAttribute('data-mndw-reorder-dragging', '');

    await touch('touchEnd');

    await expect.poll(() => labels(page)).toEqual(['Traffic 1', 'Clock', 'Traffic 2', 'Wi-Fi']);
    expect(await isOpen(page)).toBe(true);
    expect(await commits(page)).toEqual([]);

    await save(page);

    await expect.poll(() => isOpen(page)).toBe(false);
    expect(await commits(page)).toEqual([[TRAFFIC_1, CLOCK, TRAFFIC_2, WIFI]]);
  });
});

test('Escape in the middle of a move cancels the move and keeps the overlay open', async ({page}) => {
  const from = await center(handle(page, 'Clock'));
  const to = await lowerHalf(card(page, 'Traffic 2'));

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, {steps: 8});
  await expect(page.locator(PREVIEW)).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.mouse.up();

  await expect(page.locator(PREVIEW)).toHaveCount(0);
  await expect(page.locator(LINE)).toBeHidden();
  expect(await isOpen(page)).toBe(true);
  expect(await labels(page)).toEqual(INITIAL);

  // With nothing being moved, Escape closes the overlay as before.
  await page.keyboard.press('Escape');

  await expect.poll(() => isOpen(page)).toBe(false);
  expect(await commits(page)).toEqual([]);
});

test('releasing a drag outside the panel does not close the overlay', async ({page}) => {
  const from = await center(handle(page, 'Wi-Fi'));

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  // Over the backdrop: above the panel, away from its edge.
  await page.mouse.move(8, 8, {steps: 12});
  await expect(page.locator(PREVIEW)).toHaveCount(1);
  await page.mouse.up();

  await expect(page.locator(PREVIEW)).toHaveCount(0);
  expect(await isOpen(page)).toBe(true);
  // Above the list, the last card goes first.
  expect(await labels(page)).toEqual(['Wi-Fi', 'Clock', 'Traffic 1', 'Traffic 2']);
});

test('a card is picked up on its handle with Space, moved with an arrow and dropped with Space', async ({page}) => {
  await handle(page, 'Clock').focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowDown');

  // Nothing moves before the drop, and the line shows the place.
  expect(await labels(page)).toEqual(INITIAL);
  await expect(page.locator(LINE)).toBeVisible();

  await page.keyboard.press('Space');

  await expect.poll(() => labels(page)).toEqual(['Traffic 1', 'Clock', 'Traffic 2', 'Wi-Fi']);
  await expect(handle(page, 'Clock')).toBeFocused();
  expect(await isOpen(page)).toBe(true);

  await save(page);

  await expect.poll(() => commits(page)).toEqual([[TRAFFIC_1, CLOCK, TRAFFIC_2, WIFI]]);
});
