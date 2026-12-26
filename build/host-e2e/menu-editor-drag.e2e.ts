/* eslint id-blacklist: 0 */
import {type CDPSession, type Locator, type Page, expect, test} from '@playwright/test';

declare global {
  interface Window {
    menuEditorFixture: {shape: () => string};
  }
}

const INITIAL = 'host:dashboard host:packages [g-net: plugin:backup plugin:wifi] [g-tools: ]';

const shape = (page: Page): Promise<string> => page.evaluate(() => window.menuEditorFixture.shape());

// The floating copy of a row keeps the editor's own attributes, so a row is looked for in the list only.
const listRow = (page: Page, rowId: string): Locator => {
  return page.locator(`.menu-list li.menu-row[data-row-id="${rowId}"]`);
};

const handle = (page: Page, rowId: string): Locator => {
  return page.locator(`.menu-list [data-row-id="${rowId}"][data-control="handle"]`);
};

const PREVIEW = '.mndw-reorder-preview';
// The line and the copy stay in their layer while the copy settles onto the row, the line hidden.
const LINE = '.mndw-reorder-line';

const boxOf = async (locator: Locator): Promise<{x: number; y: number; width: number; height: number}> => {
  const box = await locator.boundingBox();

  if (box === null) {
    throw new Error('The element has no box');
  }

  return box;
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
  const to = await lowerHalf(listRow(page, 'plugin:backup'));

  const rowBox = await boxOf(listRow(page, 'host:dashboard'));

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, {steps: 8});

  await expect(page.locator(LINE)).toBeVisible();
  expect(await shape(page)).toBe(INITIAL);

  // The copy of the row sits under the pointer, at the row's width, with the offset the row was grabbed at.
  await expect(page.locator(PREVIEW)).toHaveCount(1);
  await expect(page.locator(PREVIEW)).toHaveAttribute('aria-hidden', 'true');
  await expect(page.locator(`${PREVIEW} [id]`)).toHaveCount(0);

  const first = await boxOf(page.locator(PREVIEW));

  expect(first.width).toBeCloseTo(rowBox.width, 0);
  expect(first.x).toBeCloseTo(to.x - (from.x - rowBox.x), 0);
  // The copy has no controls and is shorter than the row: the pointer stays on it, where the row was grabbed or at
  // its middle.
  expect(to.y).toBeGreaterThanOrEqual(first.y);
  expect(to.y).toBeLessThanOrEqual(first.y + first.height);

  await page.mouse.move(to.x + 7, to.y - 3);

  const second = await boxOf(page.locator(PREVIEW));

  expect(second.x - first.x).toBeCloseTo(7, 0);
  expect(second.y - first.y).toBeCloseTo(-3, 0);
  // The row stays in the list, dimmed.
  await expect(listRow(page, 'host:dashboard')).toHaveAttribute('data-mndw-reorder-dragging', '');

  await page.mouse.up();

  await expect.poll(() => shape(page)).toBe(
    'host:packages [g-net: plugin:backup host:dashboard plugin:wifi] [g-tools: ]',
  );
  await expect(page.locator(LINE)).toBeHidden();
  await expect(handle(page, 'host:dashboard')).toBeFocused();
  // The copy settles onto the row's new place and is gone.
  await expect(page.locator(PREVIEW)).toHaveCount(0);
});

test('a row is picked up on its handle with Space, moved with an arrow and dropped with Space', async ({page}) => {
  await handle(page, 'host:packages').focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowUp');

  // Nothing moves before the drop.
  expect(await shape(page)).toBe(INITIAL);

  await page.keyboard.press('Space');

  await expect.poll(() => shape(page)).toBe(
    'host:packages host:dashboard [g-net: plugin:backup plugin:wifi] [g-tools: ]',
  );
  await expect(handle(page, 'host:packages')).toBeFocused();
});

test('Escape sends the copy back to the row and leaves the list as it was', async ({page}) => {
  const from = await center(handle(page, 'host:dashboard'));
  const to = await lowerHalf(listRow(page, 'plugin:backup'));

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(to.x, to.y, {steps: 8});
  await expect(page.locator(PREVIEW)).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.mouse.up();

  await expect(page.locator(PREVIEW)).toHaveCount(0);
  await expect(page.locator(LINE)).toBeHidden();
  expect(await shape(page)).toBe(INITIAL);
});

test.describe('with reduced motion', () => {
  test('the copy still follows the pointer, and does not settle once the row is dropped', async ({page}) => {
    await page.emulateMedia({reducedMotion: 'reduce'});

    const from = await center(handle(page, 'host:dashboard'));
    const to = await lowerHalf(listRow(page, 'plugin:backup'));

    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, {steps: 8});

    const before = await boxOf(page.locator(PREVIEW));

    await page.mouse.move(to.x + 20, to.y);

    const after = await boxOf(page.locator(PREVIEW));

    expect(after.x - before.x).toBeCloseTo(20, 0);

    await page.mouse.up();

    // No settling: the copy is removed as soon as the list has been drawn again, one frame after the drop.
    await expect(page.locator(PREVIEW)).toHaveCount(0);
    await expect.poll(() => shape(page)).toBe(
      'host:packages [g-net: plugin:backup host:dashboard plugin:wifi] [g-tools: ]',
    );
  });
});

test('Ctrl+Z in the middle of a drag ends it without a drop, and the next drag works', async ({page}) => {
  const backup = listRow(page, 'plugin:backup');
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
  await expect(page.locator(LINE)).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect.poll(() => shape(page)).toBe(INITIAL);
  await page.mouse.up();

  await expect(page.locator(LINE)).toBeHidden();
  await expect(page.locator('[data-mndw-reorder-active]')).toHaveCount(0);
  await expect(page.locator('[data-mndw-reorder-dragging]')).toHaveCount(0);
  expect(await shape(page)).toBe(INITIAL);

  const entware = await center(handle(page, 'host:packages'));
  const target = await lowerHalf(backup);

  await page.mouse.move(entware.x, entware.y);
  await page.mouse.down();
  await page.mouse.move(target.x, target.y, {steps: 8});
  await expect(page.locator(LINE)).toBeVisible();
  await page.mouse.up();

  await expect.poll(() => shape(page)).toBe(
    'host:dashboard [g-net: plugin:backup host:packages plugin:wifi] [g-tools: ]',
  );
});

test('a group that was just added is open, shows its drop area and takes a dragged row at once', async ({page}) => {
  await page.getByRole('button', {name: 'Add group'}).click();
  await page.getByLabel('Title').fill('Fresh');
  await page.getByRole('button', {name: 'Save'}).click();

  const group = page.locator('li.menu-group', {has: page.locator('.menu-row__label', {hasText: 'Fresh'})});
  const note = group.locator('.menu-group__empty');

  await expect(group).toHaveClass(/menu-group--empty/);
  await expect(note).toBeVisible();
  await expect(note).toHaveText(/^Empty group, not shown in the menu\./);
  expect(await note.evaluate((element) => getComputedStyle(element).borderTopStyle)).toBe('dashed');
  // The title is muted, like a separator that is not drawn.
  expect(
    await group.locator('.menu-row--group .menu-row__main').evaluate((element) => getComputedStyle(element).opacity),
  )
    .toBe('0.7');
  // Focus is on its handle, as it is today, and the handle is on the screen.
  await expect(group.locator('[data-control="handle"]')).toBeFocused();
  await expect(group.locator('[data-control="handle"]')).toBeInViewport();

  const from = await center(handle(page, 'host:dashboard'));
  const box = await boxOf(note);

  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {steps: 8});
  await expect(group).toHaveAttribute('data-mndw-reorder-target', '');
  await expect(page.locator(LINE)).toBeVisible();
  await page.mouse.up();

  await expect.poll(() => shape(page)).toMatch(
    /^host:packages \[g-net: plugin:backup plugin:wifi\] \[g-tools: \] \[g-[^:\]]+: host:dashboard\]$/u,
  );
  await expect(group).not.toHaveClass(/menu-group--empty/);
});

for (const width of [1280, 390]) {
  test(`every row's controls line up at ${width} px`, async ({page}) => {
    await page.setViewportSize({width, height: 800});
    await page.getByRole('button', {name: 'Add separator'}).click();
    await expect(page.locator('li.menu-row[data-row-id^="s-"]')).toHaveCount(1);

    // Every row: five leaf rows (two nested), the separator among them, and the two group headers.
    const rows = page.locator('.menu-row');
    const count = await rows.count();
    const columns = new Map<string, number[]>();

    expect(count).toBe(7);

    for (let index = 0; index < count; index += 1) {
      const row = rows.nth(index);

      for (const control of ['move-to', 'delete', 'up', 'down']) {
        const target = row.locator(`[data-control="${control}"]`);

        if (await target.count() > 0) {
          const box = await boxOf(target);

          columns.set(`${control}-left`, [...columns.get(`${control}-left`) ?? [], Math.round(box.x)]);
          columns.set(`${control}-width`, [...columns.get(`${control}-width`) ?? [], Math.round(box.width)]);
        }
      }
    }

    // "Move to" has one width and one left edge on the five rows that have it; Delete (the separator and both groups),
    // Up and Down keep their columns on all seven, and Delete sits between "Move to" and Up.
    expect(columns.get('move-to-left')).toHaveLength(5);
    expect(new Set(columns.get('move-to-left')).size).toBe(1);
    expect(new Set(columns.get('move-to-width')).size).toBe(1);
    expect(columns.get('delete-left')).toHaveLength(3);
    expect(new Set(columns.get('delete-left')).size).toBe(1);
    expect(columns.get('up-left')).toHaveLength(7);
    expect(new Set(columns.get('up-left')).size).toBe(1);
    expect(columns.get('down-left')).toHaveLength(7);
    expect(new Set(columns.get('down-left')).size).toBe(1);

    const [select] = columns.get('move-to-left') ?? [0];
    const [selectWidth] = columns.get('move-to-width') ?? [0];
    const [remove] = columns.get('delete-left') ?? [0];
    const [up] = columns.get('up-left') ?? [0];

    expect(remove).toBeGreaterThanOrEqual(select + selectWidth);
    expect(up).toBeGreaterThan(remove);
  });
}

// Nothing may overflow on a narrow phone: the list's right edge is inside the editor, every row's controls are inside
// the row, and the page does not scroll sideways. Lining the columns up may give way here; fitting may not.
const FIT_CASES: Array<{width: number; touch: boolean}> = [
  {width: 320, touch: false},
  {width: 320, touch: true},
  {width: 360, touch: true},
  {width: 375, touch: true},
  {width: 390, touch: true},
];

for (const {width, touch} of FIT_CASES) {
  test.describe(`${width} px, ${touch ? 'touch' : 'mouse'}`, () => {
    test.use({hasTouch: touch, isMobile: touch});

    test('the list and every row\'s controls fit', async ({page}) => {
      await page.setViewportSize({width, height: 800});
      await page.getByRole('button', {name: 'Add separator'}).click();
      await page.getByRole('button', {name: 'Add group'}).click();
      await page.getByLabel('Title').fill('Fresh');
      await page.getByRole('button', {name: 'Save'}).click();
      await expect(page.locator('li.menu-group--empty')).toHaveCount(2);

      const density = await page.evaluate(() =>
        getComputedStyle(document.documentElement).getPropertyValue('--mndw-target-min')
      );

      expect(density.trim()).toBe(touch ? '2.75rem' : '0px');

      const geometry = await page.evaluate(() => {
        const editor = document.querySelector('.menu-editor')?.getBoundingClientRect();
        const list = document.querySelector('.menu-list')?.getBoundingClientRect();
        const app = document.getElementById('app');
        const outside = [...document.querySelectorAll('.menu-row')].flatMap((row) => {
          const box = row.getBoundingClientRect();
          const controls = row.querySelector('.menu-row__controls')?.getBoundingClientRect();
          const label = row.querySelector('.menu-row__main')?.getBoundingClientRect();

          return controls !== undefined && (controls.right > box.right + 0.5 || controls.left < box.left - 0.5
              || label === undefined || label.right > box.right + 0.5)
            ? [(row as HTMLElement).dataset.rowId ?? '']
            : [];
        });

        return {
          editorRight: editor?.right ?? 0,
          listRight: list?.right ?? 0,
          overflow: (app?.scrollWidth ?? 0) - (app?.clientWidth ?? 0),
          outside,
        };
      });

      expect(geometry.listRight).toBeLessThanOrEqual(geometry.editorRight + 0.5);
      expect(geometry.overflow).toBe(0);
      expect(geometry.outside).toEqual([]);
    });
  });
}

test.describe('with a touch screen', () => {
  test.use({hasTouch: true});

  const touch = async (
    session: CDPSession,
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

  test('dragging a row by its handle with a finger drops it into a group, and the page does not scroll', async ({page}) => {
    const session = await page.context().newCDPSession(page);
    const from = await center(handle(page, 'host:packages'));
    const to = await lowerHalf(listRow(page, 'plugin:wifi'));
    const scrolled = await page.evaluate(() => document.getElementById('app')?.scrollTop ?? 0);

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
    await expect(page.locator(PREVIEW)).toHaveCount(1);

    const preview = await boxOf(page.locator(PREVIEW));

    // The finger is on the copy, where it grabbed the row: on its handle.
    expect(to.y).toBeGreaterThanOrEqual(preview.y);
    expect(to.y).toBeLessThanOrEqual(preview.y + preview.height);
    expect(to.x).toBeGreaterThanOrEqual(preview.x);
    expect(to.x).toBeLessThanOrEqual(preview.x + preview.width);

    await touch(session, 'touchEnd');

    await expect.poll(() => shape(page)).toBe(
      'host:dashboard [g-net: plugin:backup plugin:wifi host:packages] [g-tools: ]',
    );
    expect(await page.evaluate(() => document.getElementById('app')?.scrollTop ?? 0)).toBe(scrolled);
  });
});
