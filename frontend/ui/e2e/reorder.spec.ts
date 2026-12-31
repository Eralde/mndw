/* eslint id-blacklist: 0 */
import {type CDPSession, type Locator, type Page, expect, test} from '@playwright/test';
import type {ReorderFixture} from './fixtures/reorder.js';

declare global {
  interface Window {
    reorderFixture: ReorderFixture;
    __reorderTransitionRuns: number;
  }
}

const FIXTURE = '/e2e/fixtures/reorder.html';
const LINE = '.mndw-reorder-line';
const PREVIEW = '.mndw-reorder-preview';

interface Point {
  x: number;
  y: number;
}

const list = (page: Page, id: string): Locator => {
  return page.locator(`[data-fixture-list="${id}"]`);
};

const row = (page: Page, id: string): Locator => {
  return page.locator(`[data-mndw-reorder-id="${id}"]`);
};

const handle = (page: Page, id: string): Locator => {
  return row(page, id).locator('[data-mndw-reorder-handle]');
};

const boxOf = async (locator: Locator): Promise<{x: number; y: number; width: number; height: number}> => {
  const box = await locator.boundingBox();

  if (box === null) {
    throw new Error('The element has no box');
  }

  return box;
};

const center = async (locator: Locator): Promise<Point> => {
  await locator.scrollIntoViewIfNeeded();

  const box = await boxOf(locator);

  return {x: box.x + box.width / 2, y: box.y + box.height / 2};
};

const lowerHalf = async (locator: Locator): Promise<Point> => {
  const box = await boxOf(locator);

  return {x: box.x + box.width / 2, y: box.y + box.height * 0.75};
};

const upperQuarter = async (locator: Locator): Promise<Point> => {
  const box = await boxOf(locator);

  return {x: box.x + box.width / 2, y: box.y + 4};
};

const startMouseDrag = async (page: Page, from: Point, to: Point): Promise<void> => {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, {steps: 8});
};

const finishMouseDrag = async (page: Page): Promise<void> => {
  await page.mouse.up();
};

const shape = async (page: Page, id: string): Promise<string> => {
  return page.evaluate((listId) => window.reorderFixture.shape(listId), id);
};

const touch = async (
  session: CDPSession,
  type: 'touchStart' | 'touchMove' | 'touchEnd',
  point?: Point,
): Promise<void> => {
  await session.send(
    'Input.dispatchTouchEvent',
    {
      type,
      touchPoints: point === undefined ? [] : [{x: point.x, y: point.y}],
    },
  );
};

test.beforeEach(async ({page}) => {
  await page.goto(FIXTURE);
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
});

test('mouse drag reorders a flat row and shows its copy and drop line', async ({page}) => {
  const from = await center(handle(page, 'flat-a'));
  const to = await lowerHalf(row(page, 'flat-c'));

  await startMouseDrag(page, from, to);
  await expect(page.locator(LINE)).toBeVisible();
  await expect(page.locator(PREVIEW)).toHaveCount(1);
  await expect(row(page, 'flat-a')).toHaveAttribute('data-mndw-reorder-dragging', '');
  await expect(page.locator(`${PREVIEW} [data-mndw-reorder-id], ${PREVIEW} [id]`)).toHaveCount(0);
  expect(await shape(page, 'flat')).toBe('flat-a flat-b flat-c flat-d');

  await finishMouseDrag(page);

  await expect.poll(() => shape(page, 'flat')).toBe('flat-b flat-c flat-a flat-d');
  await expect(handle(page, 'flat-a')).toBeFocused();
});

test.describe('with a touch screen', () => {
  test.use({hasTouch: true});

  test('a short touch tap does not reorder a row', async ({page}) => {
    const session = await page.context().newCDPSession(page);
    const point = await center(handle(page, 'flat-a'));

    await touch(session, 'touchStart', point);
    await touch(session, 'touchMove', {x: point.x + 2, y: point.y});
    await touch(session, 'touchEnd');

    expect(await shape(page, 'flat')).toBe('flat-a flat-b flat-c flat-d');
    await expect(page.locator(LINE)).toHaveCount(0);
    await expect(page.locator(PREVIEW)).toHaveCount(0);
    await session.detach();
  });

  test('finger drag reorders a row without scrolling the page', async ({page}) => {
    const session = await page.context().newCDPSession(page);

    // Small enough that the drop target stays out of the 56 px edge zone at the top of the viewport, where the drag
    // scrolls the page by itself and the scroll position depends on how many frames the machine managed to draw.
    await page.evaluate(() => window.scrollTo(0, 30));

    const from = await center(handle(page, 'flat-c'));
    const to = await upperQuarter(row(page, 'flat-b'));
    const pageScroll = await page.evaluate(() => window.scrollY);

    expect(pageScroll).toBeGreaterThan(0);
    await touch(session, 'touchStart', from);

    for (let step = 1; step <= 8; step += 1) {
      await touch(
        session,
        'touchMove',
        {
          x: from.x + (to.x - from.x) * step / 8,
          y: from.y + (to.y - from.y) * step / 8,
        },
      );
    }

    await expect(page.locator(LINE)).toBeVisible();
    expect(await page.evaluate(() => window.scrollY)).toBe(pageScroll);
    await touch(session, 'touchEnd');

    await expect.poll(() => shape(page, 'flat')).toBe('flat-a flat-c flat-b flat-d');
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await session.detach();
  });
});

test('Escape cancels a pointer drag and leaves the order unchanged', async ({page}) => {
  const from = await center(handle(page, 'flat-a'));
  const to = await lowerHalf(row(page, 'flat-c'));

  await startMouseDrag(page, from, to);
  await expect(page.locator(PREVIEW)).toHaveCount(1);
  await page.keyboard.press('Escape');
  await finishMouseDrag(page);

  expect(await shape(page, 'flat')).toBe('flat-a flat-b flat-c flat-d');
  await expect(list(page, 'flat')).not.toHaveAttribute('data-mndw-reorder-active', '');
  await expect(page.locator(LINE)).toHaveCount(0);
  await expect(page.locator(PREVIEW)).toHaveCount(0);
});

test('edge scrolling reaches and reorders a row that started out of view', async ({page}) => {
  const scroller = page.locator('#scroll-box');
  const from = await center(handle(page, 'scroll-00'));
  const scrollerBox = await boxOf(scroller);
  const targetRow = row(page, 'scroll-04');
  const edge = {x: scrollerBox.x + 120, y: scrollerBox.y + scrollerBox.height - 50};
  const initiallyVisible = await targetRow.evaluate((element) => {
    const rowBox = element.getBoundingClientRect();
    const box = element.closest('#scroll-box')?.getBoundingClientRect();

    return box !== undefined && rowBox.top >= box.top && rowBox.bottom <= box.bottom;
  });

  expect(initiallyVisible).toBe(false);

  await startMouseDrag(page, from, edge);
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect.poll(
    () =>
      targetRow.evaluate((element) => {
        const rowBox = element.getBoundingClientRect();
        const box = element.closest('#scroll-box')?.getBoundingClientRect();
        const lower = rowBox.top + rowBox.height * 0.75;

        return box !== undefined
          && rowBox.top >= box.top
          && rowBox.bottom <= box.bottom
          && lower <= box.bottom - 56;
      }),
    {intervals: [50, 100, 150]},
  ).toBe(true);

  const to = await lowerHalf(targetRow);

  expect(to.y).toBeLessThanOrEqual(scrollerBox.y + scrollerBox.height - 56);
  await page.mouse.move(to.x, to.y, {steps: 3});
  await finishMouseDrag(page);

  await expect.poll(() => shape(page, 'scroll')).toContain('scroll-04 scroll-00');
});

test('the top-layer copy and line clear a z-index 1000 cover with dark-theme text color', async ({page}) => {
  await page.evaluate(() => window.reorderFixture.showStackingCover());

  const from = await center(handle(page, 'flat-a'));
  const to = await lowerHalf(row(page, 'flat-c'));

  await startMouseDrag(page, from, to);

  const layer = page.locator('.mndw-reorder-layer:popover-open');
  const cover = page.locator('#stacking-cover');

  await expect(cover).toBeVisible();
  await expect(cover).toHaveCSS('z-index', '1000');
  await expect(layer).toHaveCount(1);
  await expect(layer.locator(LINE)).toBeVisible();
  await expect(layer.locator(PREVIEW)).toHaveCount(1);

  const colors = await page.evaluate(() => {
    const source = document.querySelector<HTMLElement>('#flat-list [data-mndw-reorder-id="flat-a"] .reorder-label');
    const copy = document.querySelector<HTMLElement>('.mndw-reorder-preview .reorder-label');

    if (source === null || copy === null) {
      throw new Error('drag text is missing');
    }

    return {source: getComputedStyle(source).color, copy: getComputedStyle(copy).color};
  });

  expect(colors.copy).toBe(colors.source);
  expect(colors.copy).not.toBe('rgb(0, 0, 0)');
  await page.keyboard.press('Escape');
  await finishMouseDrag(page);
});

test('the drop line stays within a scroller when the list is wider', async ({page}) => {
  const scroller = page.locator('#scroll-box');
  const from = await center(handle(page, 'scroll-00'));
  const to = await lowerHalf(row(page, 'scroll-01'));

  await startMouseDrag(page, from, to);

  const line = await boxOf(page.locator(LINE));
  const bounds = await boxOf(scroller);

  expect(line.x).toBeGreaterThanOrEqual(bounds.x - 0.5);
  expect(line.x + line.width).toBeLessThanOrEqual(bounds.x + bounds.width + 0.5);
  expect(line.width).toBeLessThan(bounds.width);

  await page.keyboard.press('Escape');
  await finishMouseDrag(page);
});

test('mouse drag can move rows into full and empty groups', async ({page}) => {
  const free = await center(handle(page, 'group-free'));
  const fullGroupTarget = await lowerHalf(row(page, 'group-two'));

  await startMouseDrag(page, free, fullGroupTarget);
  await finishMouseDrag(page);
  await expect.poll(() => shape(page, 'groups')).toBe(
    'group-main[group-one group-two group-free] group-empty[] group-after',
  );

  const after = await center(handle(page, 'group-after'));
  const emptyGroup = await center(row(page, 'group-empty').locator('[data-mndw-reorder-container]'));

  await startMouseDrag(page, after, emptyGroup);
  await finishMouseDrag(page);
  await expect.poll(() => shape(page, 'groups')).toBe(
    'group-main[group-one group-two group-free] group-empty[group-after]',
  );
});

test('the group-end and after-group lines align and use different widths', async ({page}) => {
  await page.setViewportSize({width: 1280, height: 960});

  const free = await center(handle(page, 'group-free'));
  const groupEnd = await lowerHalf(row(page, 'group-two'));
  const rootBox = await boxOf(list(page, 'groups'));

  await startMouseDrag(page, free, groupEnd);

  const groupLine = await page.evaluate(() => {
    const line = document.querySelector<HTMLElement>('.mndw-reorder-line');
    const lastRow = document.querySelector<HTMLElement>('[data-mndw-reorder-id="group-two"]');

    if (line === null || lastRow === null) {
      throw new Error('group-end line or row missing');
    }

    const lineRect = line.getBoundingClientRect();
    const rowRect = lastRow.getBoundingClientRect();

    return {
      x: lineRect.x,
      width: lineRect.width,
      center: lineRect.top + lineRect.height / 2,
      expected: rowRect.bottom + 6,
    };
  });

  expect(groupLine.x).toBeGreaterThan(rootBox.x + 10);
  expect(groupLine.width).toBeLessThan(rootBox.width - 20);
  expect(groupLine.center).toBe(groupLine.expected);
  await page.keyboard.press('Escape');
  await finishMouseDrag(page);
  await expect(page.locator(LINE)).toHaveCount(0);

  const nested = await center(handle(page, 'group-two'));
  const afterGroup = await upperQuarter(row(page, 'group-empty'));

  await startMouseDrag(page, nested, afterGroup);

  const afterLine = await page.evaluate(() => {
    const line = document.querySelector<HTMLElement>('.mndw-reorder-line');
    const group = document.querySelector<HTMLElement>('[data-mndw-reorder-id="group-main"]');
    const empty = document.querySelector<HTMLElement>('[data-mndw-reorder-id="group-empty"]');

    if (line === null || group === null || empty === null) {
      throw new Error('after-group line or rows missing');
    }

    const lineRect = line.getBoundingClientRect();
    const groupRect = group.getBoundingClientRect();
    const emptyRect = empty.getBoundingClientRect();

    return {
      x: lineRect.x,
      width: lineRect.width,
      center: lineRect.top + lineRect.height / 2,
      expected: (groupRect.bottom + emptyRect.top) / 2,
    };
  });

  expect(afterLine.x).toBe(rootBox.x);
  expect(afterLine.width).toBe(rootBox.width);
  expect(afterLine.center).toBe(afterLine.expected);
  expect(afterLine.center).toBe(groupLine.center);
  await page.keyboard.press('Escape');
  await finishMouseDrag(page);
});

test('RTL start edge moves a nested row after its group', async ({page}) => {
  const from = await center(handle(page, 'rtl-child-a'));
  const group = await boxOf(row(page, 'rtl-group'));
  const target = await lowerHalf(row(page, 'rtl-child-b'));

  await startMouseDrag(page, from, {x: group.x + group.width - 4, y: target.y});
  await finishMouseDrag(page);

  await expect.poll(() => shape(page, 'rtl')).toBe(
    'rtl-before rtl-group[rtl-child-b] rtl-child-a rtl-after',
  );
});

test('a list in a shadow root reorders by its handle', async ({page}) => {
  const from = await center(handle(page, 'shadow-a'));
  const to = await lowerHalf(row(page, 'shadow-c'));

  await startMouseDrag(page, from, to);
  await finishMouseDrag(page);

  await expect.poll(() => shape(page, 'shadow')).toBe('shadow-b shadow-c shadow-a');
});

test('keyboard pickup shows pointer-aligned own place, moves one place down, and drops once', async ({page}) => {
  const control = handle(page, 'flat-b');

  await control.press('Space');
  await expect(list(page, 'flat')).toHaveAttribute('data-mndw-reorder-active', '');
  await expect(page.locator(LINE)).toBeVisible();

  const ownLine = await page.evaluate(() => {
    const line = document.querySelector<HTMLElement>('.mndw-reorder-line');
    const movedRow = document.querySelector<HTMLElement>('[data-mndw-reorder-id="flat-b"]');
    const rootList = document.querySelector<HTMLElement>('#flat-list');

    if (line === null || movedRow === null || rootList === null) {
      throw new Error('keyboard own-place line, row, or list missing');
    }

    const lineRect = line.getBoundingClientRect();
    const rowRect = movedRow.getBoundingClientRect();
    const gap = Number.parseFloat(getComputedStyle(rootList).rowGap);

    return {center: lineRect.top + lineRect.height / 2, expected: rowRect.bottom + gap / 2};
  });

  expect(ownLine.center).toBe(ownLine.expected);
  expect(await shape(page, 'flat')).toBe('flat-a flat-b flat-c flat-d');

  await page.keyboard.press('ArrowDown');
  await expect(page.locator(LINE)).toBeVisible();
  expect(await shape(page, 'flat')).toBe('flat-a flat-b flat-c flat-d');
  await page.keyboard.press('Space');

  await expect.poll(() => shape(page, 'flat')).toBe('flat-a flat-c flat-b flat-d');
  await expect(handle(page, 'flat-b')).toBeFocused();
  expect(await page.evaluate(() => window.reorderFixture.moveCount('flat'))).toBe(1);
  expect(await page.evaluate(() => window.reorderFixture.lastMove()?.via)).toBe('keyboard');
});

test('Escape cancels keyboard pickup and does not bubble to the page', async ({page}) => {
  await handle(page, 'flat-b').press('Space');
  await expect(list(page, 'flat')).toHaveAttribute('data-mndw-reorder-active', '');
  await page.keyboard.press('Escape');

  await expect(list(page, 'flat')).not.toHaveAttribute('data-mndw-reorder-active', '');
  await expect(page.locator(LINE)).toHaveCount(0);
  expect(await shape(page, 'flat')).toBe('flat-a flat-b flat-c flat-d');
  expect(await page.evaluate(() => window.reorderFixture.escapeBubbles())).toBe(0);
  await expect(handle(page, 'flat-b')).toBeFocused();
});

test('move button reorders a row and restores focus to that button', async ({page}) => {
  const moveDown = row(page, 'flat-a').locator('[data-mndw-reorder-move="down"]');

  await moveDown.click();

  await expect.poll(() => shape(page, 'flat')).toBe('flat-b flat-a flat-c flat-d');
  await expect(moveDown).toBeFocused();
  expect(await page.evaluate(() => window.reorderFixture.moveCount('flat'))).toBe(1);
  expect(await page.evaluate(() => window.reorderFixture.lastMove()?.via)).toBe('button');
});

test('reduced motion skips landing transition while normal motion runs it', async ({page}) => {
  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.evaluate(() => {
    window.__reorderTransitionRuns = 0;

    document.addEventListener(
      'transitionrun',
      (event) => {
        if (event.target instanceof Element && event.target.matches('.mndw-reorder-preview')) {
          window.__reorderTransitionRuns += 1;
        }
      },
      {capture: true},
    );
  });

  const from = await center(handle(page, 'flat-a'));
  const to = await lowerHalf(row(page, 'flat-c'));

  await startMouseDrag(page, from, to);
  await expect(page.locator(PREVIEW)).toHaveCount(1);
  await finishMouseDrag(page);

  await expect.poll(() => shape(page, 'flat')).toBe('flat-b flat-c flat-a flat-d');
  await expect(page.locator(PREVIEW)).toHaveCount(0);
  expect(await page.evaluate(() => window.__reorderTransitionRuns)).toBe(0);

  await page.emulateMedia({reducedMotion: 'no-preference'});
  await page.evaluate(() => {
    window.__reorderTransitionRuns = 0;
  });

  const normalFrom = await center(handle(page, 'flat-a'));
  const normalTo = await lowerHalf(row(page, 'flat-b'));

  await startMouseDrag(page, normalFrom, normalTo);
  await finishMouseDrag(page);

  await expect.poll(() => shape(page, 'flat')).toBe('flat-b flat-a flat-c flat-d');
  await expect.poll(() => page.evaluate(() => window.__reorderTransitionRuns)).toBe(1);
});

test('a keyed re-render keeps an active pointer drag and its row', async ({page}) => {
  const from = await center(handle(page, 'flat-a'));
  const to = await lowerHalf(row(page, 'flat-c'));

  await startMouseDrag(page, from, to);

  const keyedRows = await page.evaluate(() => window.reorderFixture.rerender('flat'));

  expect(keyedRows).toBe(true);
  await expect(list(page, 'flat')).toHaveAttribute('data-mndw-reorder-active', '');
  await expect(page.locator(LINE)).toBeVisible();
  await page.mouse.move(to.x + 4, to.y + 2);
  await finishMouseDrag(page);

  await expect.poll(() => shape(page, 'flat')).toBe('flat-b flat-c flat-a flat-d');
});

test('recreating a sibling row during a drag keeps the pointer session', async ({page}) => {
  const from = await center(handle(page, 'flat-a'));
  const to = await lowerHalf(row(page, 'flat-c'));

  await startMouseDrag(page, from, to);
  await page.evaluate(() => window.reorderFixture.replaceRow('flat', 'flat-d'));

  await expect(list(page, 'flat')).toHaveAttribute('data-mndw-reorder-active', '');
  await expect(page.locator(LINE)).toBeVisible();
  await page.mouse.move(to.x + 4, to.y + 2);
  await finishMouseDrag(page);

  await expect.poll(() => shape(page, 'flat')).toBe('flat-b flat-c flat-a flat-d');
});

test('replacing the dragged handle ends the pointer session cleanly', async ({page}) => {
  const from = await center(handle(page, 'flat-a'));
  const to = await lowerHalf(row(page, 'flat-c'));

  await startMouseDrag(page, from, to);
  await page.evaluate(() => window.reorderFixture.replaceHandle('flat', 'flat-a'));

  await expect(list(page, 'flat')).not.toHaveAttribute('data-mndw-reorder-active', '');
  await expect(page.locator(LINE)).toHaveCount(0);
  await expect(page.locator(PREVIEW)).toHaveCount(0);
  await page.mouse.move(to.x + 4, to.y + 2);
  await finishMouseDrag(page);

  expect(await shape(page, 'flat')).toBe('flat-a flat-b flat-c flat-d');
});
