/* eslint id-blacklist: 0 */
import {type Page, expect, test} from '@playwright/test';

type Kind = 'dialog' | 'drawer' | 'sheet' | 'popover';

interface Snapshot {
  page: string[];
  inside: string[];
  closed: string[];
}

declare global {
  interface Window {
    overlayBackdropFixture: {
      page: string[];
      inside: string[];
      closed: string[];
      open: (name: string, kind: Kind, options?: Record<string, unknown>, anchorId?: string) => void;
    };
  }
}

const KINDS: readonly {readonly name: string; readonly kind: Kind}[] = [
  {name: 'a dialog', kind: 'dialog'},
  {name: 'a drawer', kind: 'drawer'},
  {name: 'a select list as a bottom sheet', kind: 'sheet'},
];

const open = (page: Page, name: string, kind: Kind, options: Record<string, unknown> = {}, anchorId?: string) => {
  return page.evaluate(
    (args) => window.overlayBackdropFixture.open(args.name, args.kind, args.options, args.anchorId),
    {name, kind, options, anchorId},
  );
};

/** Reads what the fixture saw and empties it, so the next read shows only what came after. */
const take = (page: Page): Promise<Snapshot> => {
  return page.evaluate(() => {
    const fixture = window.overlayBackdropFixture;
    const snapshot = {page: [...fixture.page], inside: [...fixture.inside], closed: [...fixture.closed]};

    fixture.page.length = 0;
    fixture.inside.length = 0;
    fixture.closed.length = 0;

    return snapshot;
  });
};

const settle = (page: Page): Promise<void> => {
  return page.evaluate(() =>
    new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
  );
};

const center = async (page: Page, selector: string): Promise<{x: number; y: number}> => {
  const box = await page
    .locator(selector)
    .first()
    .boundingBox();

  if (box === null) {
    throw new Error(`${selector} has no box`);
  }

  return {x: box.x + box.width / 2, y: box.y + box.height / 2};
};

/** A tap on a phone, a click with a mouse: the same spot, the way the input of the project reaches it. */
const press = async (page: Page, touch: boolean, x: number, y: number): Promise<void> => {
  if (touch) {
    await page.touchscreen.tap(x, y);
  } else {
    await page.mouse.click(x, y);
  }
};

const pressOn = (page: Page, touch: boolean, selector: string): Promise<void> => {
  return center(page, selector).then(({x, y}) => press(page, touch, x, y));
};

test.beforeEach(async ({page}) => {
  await page.goto('/overlay-backdrop.html');
});

// A touch is followed by mouse events and a click at the spot of the finger. A phone is where the buttons of the
// header (menu, language, theme, sign out) lie under the backdrop.
for (
  const {label, touch, viewport} of [
    {label: 'a tap on a phone', touch: true, viewport: {width: 375, height: 667}},
    {label: 'a click with a mouse', touch: false, viewport: {width: 1280, height: 800}},
  ]
) {
  test.describe(label, () => {
    test.use({viewport, hasTouch: touch, isMobile: touch});

    for (const {name, kind} of KINDS) {
      test(`on the backdrop of ${name} closes it and presses nothing behind it`, async ({page}) => {
        await open(page, 'w', kind);
        await expect(page.locator('.mndw-overlay-dialog')).toHaveCount(1);
        await pressOn(page, touch, '#theme');
        await expect.poll(async () => (await page.evaluate(() => window.overlayBackdropFixture.closed))).toEqual([
          'w:outside-click',
        ]);
        await settle(page);

        expect((await take(page)).page).toEqual([]);
      });
    }

    test('on the backdrop of a window that does not close that way changes nothing', async ({page}) => {
      await open(page, 'w', 'dialog', {closeOnOutsideClick: false});
      await pressOn(page, touch, '#theme');
      await settle(page);

      const seen = await take(page);

      expect(seen.closed).toEqual([]);
      expect(seen.page).toEqual([]);
      await expect(page.locator('.mndw-overlay-dialog')).toHaveCount(1);
    });

    test('a click on the page right after the window closed reaches the page', async ({page}) => {
      await open(page, 'w', 'dialog');
      await pressOn(page, touch, '#theme');
      await expect(page.locator('.mndw-overlay-dialog')).toHaveCount(0);
      await take(page);
      await pressOn(page, touch, '#theme');

      expect((await take(page)).page.filter((entry) => entry === 'click:theme')).toEqual(['click:theme']);
    });
  });
}

test.describe('a press that does not make a click on the backdrop', () => {
  test.use({viewport: {width: 1280, height: 800}});

  test('begun in the window and ended on the backdrop leaves the window open', async ({page}) => {
    await open(page, 'w', 'dialog');
    await expect(page.locator('.mndw-overlay-dialog')).toHaveCount(1);

    const from = await center(page, '#text');

    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(5, 400, {steps: 6});
    await page.mouse.up();
    await settle(page);

    const seen = await take(page);

    expect(seen.closed).toEqual([]);
    expect(seen.page).toEqual([]);
  });

  test('a slider dragged out over the backdrop keeps its window and its value', async ({page}) => {
    await open(page, 'w', 'dialog');

    const from = await center(page, '#slider');

    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(from.x + 60, 5, {steps: 6});
    await page.mouse.up();
    await settle(page);

    expect((await take(page)).closed).toEqual([]);
    expect(await page.locator('#slider').inputValue()).not.toBe('50');
  });

  test('begun on the backdrop and ended in the window closes nothing and presses nothing', async ({page}) => {
    await open(page, 'w', 'dialog');
    await expect(page.locator('.mndw-overlay-dialog')).toHaveCount(1);
    await take(page);

    const from = await center(page, '#theme');
    const to = await center(page, '#inner');

    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    await page.mouse.move(to.x, to.y, {steps: 6});
    await page.mouse.up();
    await settle(page);

    const seen = await take(page);

    expect(seen.closed).toEqual([]);
    expect(seen.inside).not.toContain('inner:click');
    expect(seen.page).toEqual([]);
  });

  test('a right click or a middle click on the backdrop does not close it', async ({page}) => {
    await open(page, 'w', 'dialog');

    const {x, y} = await center(page, '#theme');

    await page.mouse.click(x, y, {button: 'right'});
    await page.mouse.click(x, y, {button: 'middle'});
    await settle(page);

    expect((await take(page)).closed).toEqual([]);

    await page.mouse.click(x, y);

    await expect.poll(() => page.evaluate(() => window.overlayBackdropFixture.closed)).toEqual(['w:outside-click']);
  });
});

test.describe('a touch that turns into a scroll', () => {
  test.use({viewport: {width: 375, height: 667}, hasTouch: true, isMobile: true});

  test('leaves the window open, and the next tap still closes it', async ({page, context, browserName}) => {
    test.skip(browserName !== 'chromium', 'The touch is sent through the Chromium protocol');

    await open(page, 'w', 'dialog');
    await expect(page.locator('.mndw-overlay-dialog')).toHaveCount(1);

    const {x, y} = await center(page, '#theme');
    const session = await context.newCDPSession(page);
    const send = (
      type: 'touchStart' | 'touchMove' | 'touchEnd',
      points: {x: number; y: number}[],
    ): Promise<unknown> => {
      return session.send('Input.dispatchTouchEvent', {type, touchPoints: points});
    };

    await send('touchStart', [{x, y}]);

    for (let step = 1; step <= 6; step += 1) {
      await send('touchMove', [{x, y: y + step * 12}]);
    }

    await send('touchEnd', []);
    await settle(page);

    const seen = await take(page);

    expect(seen.closed).toEqual([]);
    expect(seen.page).toEqual([]);

    await page.touchscreen.tap(x, y);

    await expect.poll(() => page.evaluate(() => window.overlayBackdropFixture.closed)).toEqual(['w:outside-click']);
  });
});

test.describe('windows on top of windows', () => {
  test.use({viewport: {width: 1280, height: 800}});

  test('a popover above a dialog closes first; the dialog needs a click of its own', async ({page}) => {
    await open(page, 'dialog', 'dialog');
    await open(page, 'pop', 'popover', {}, 'inner');
    await expect(page.locator('.mndw-overlay-positioner--popover')).toHaveCount(1);
    await pressOn(page, false, '#theme');
    await expect.poll(() => page.evaluate(() => window.overlayBackdropFixture.closed)).toEqual(['pop:outside-click']);
    await settle(page);
    await take(page);
    await pressOn(page, false, '#theme');
    await expect.poll(() => page.evaluate(() => window.overlayBackdropFixture.closed)).toEqual([
      'dialog:outside-click',
    ]);
  });

  test('only the top of two windows closes', async ({page}) => {
    await open(page, 'low', 'dialog');
    await open(page, 'top', 'dialog');
    await expect(page.locator('.mndw-overlay-dialog')).toHaveCount(2);
    await pressOn(page, false, '#theme');
    await expect.poll(() => page.evaluate(() => window.overlayBackdropFixture.closed)).toEqual(['top:outside-click']);
    await settle(page);

    expect((await take(page)).closed).toEqual(['top:outside-click']);
    await expect(page.locator('.mndw-overlay-dialog')).toHaveCount(1);
  });

  test('a window that does not close that way keeps the one below it, and the page gets nothing', async ({page}) => {
    await open(page, 'drawer', 'drawer');
    await open(page, 'modal', 'dialog', {closeOnOutsideClick: false});
    await take(page);
    await pressOn(page, false, '#theme');
    await settle(page);

    const seen = await take(page);

    expect(seen.closed).toEqual([]);
    expect(seen.page).toEqual([]);
  });
});

test.describe('a window without a backdrop', () => {
  test.use({viewport: {width: 1280, height: 800}});

  test('closes on the press and the click also reaches the page', async ({page}) => {
    await open(page, 'pop', 'popover');
    await expect(page.locator('.mndw-overlay-positioner--popover')).toHaveCount(1);
    await take(page);
    await pressOn(page, false, '#logout');
    await expect.poll(() => page.evaluate(() => window.overlayBackdropFixture.closed)).toEqual(['pop:outside-click']);

    expect((await take(page)).page).toContain('click:logout');
  });
});
