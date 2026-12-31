/* eslint id-blacklist: 0 */
import {type Page, expect, test} from '@playwright/test';

type Options = Record<string, number | string>;

declare global {
  interface Window {
    overlaySizeFixture: {open: (options: Options) => void; update: (options: Options) => void; close: () => void};
  }
}

// A sheet (up to 720), the first width above it, a mid one, a wide one, and a low window.
const VIEWPORTS = [
  {width: 480, height: 700},
  {width: 721, height: 700},
  {width: 800, height: 700},
  {width: 1280, height: 700},
  {width: 900, height: 330},
] as const;

const SHEET_MAX_WIDTH = 720;

interface Sized {
  readonly name: string;
  readonly options: Options;
  /** The dialog's width as a share of the window, where the plugin asked for a percentage. */
  readonly widthShare?: number;
  /** The dialog may be at most this share of the room above and below a modal. */
  readonly maxHeightShare?: number;
}

const CASES: readonly Sized[] = [
  {
    name: 'drawer 960',
    options: {kind: 'drawer', width: 960},
  },
  {
    name: 'drawer 2000px by 5000px',
    options: {kind: 'drawer', width: '2000px', height: '5000px'},
  },
  {
    name: 'drawer on the bottom, 1600',
    options: {kind: 'drawer', placement: 'bottom', width: 1600, height: 4000},
  },
  {
    name: 'drawer with a keyword width',
    options: {kind: 'drawer', width: 'max-content', maxWidth: 'none'},
  },
  {
    name: 'drawer 960 limited to 90%',
    options: {kind: 'drawer', width: 960, maxWidth: '90%'},
  },
  {
    name: 'drawer 1600 limited to 50%',
    options: {kind: 'drawer', width: 1600, maxWidth: '50%'},
    widthShare: 0.5,
  },
  {
    name: 'drawer 50 % wide',
    options: {kind: 'drawer', width: '50%'},
    widthShare: 0.5,
  },
  {
    name: 'modal 1400 by 3000',
    options: {kind: 'modal', width: 1400, height: 3000},
  },
  {
    name: 'modal 960 limited to 90%',
    options: {kind: 'modal', width: 960, maxWidth: '90%'},
  },
  {
    name: 'modal limited to 90% high',
    options: {kind: 'modal', maxHeight: '90%'},
    maxHeightShare: 0.9,
  },
  {
    name: 'modal with limits without a unit',
    options: {kind: 'modal', width: 1400, maxWidth: '1400', maxHeight: '900'},
  },
  {
    name: 'modal with its own larger limits',
    options: {kind: 'modal', width: '90rem', maxWidth: 2000, maxHeight: 5000},
  },
  {
    name: 'modal with a long title',
    options: {kind: 'modal', title: 'x'.repeat(90)},
  },
];

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const boxOf = async (page: Page, selector: string): Promise<Box> => {
  const box = await page.locator(selector).boundingBox();

  if (box === null) {
    throw new Error(`${selector} has no box`);
  }

  return {left: box.x, right: box.x + box.width, top: box.y, bottom: box.y + box.height};
};

const openLayer = async (page: Page, options: Options): Promise<void> => {
  await page.evaluate((next) => window.overlaySizeFixture.open(next), options);
  await expect(page.locator('.mndw-overlay-dialog')).toHaveCount(1);
};

const checkCase = async (page: Page, spec: Sized, width: number, height: number): Promise<void> => {
  const {name, options, widthShare, maxHeightShare} = spec;

  await openLayer(page, options);

  const box = await boxOf(page, '.mndw-overlay-dialog');
  const where = `${name} at ${width} by ${height}`;

  expect.soft(box.left, `${where}: left edge`).toBeGreaterThanOrEqual(-0.5);
  expect.soft(box.top, `${where}: top edge`).toBeGreaterThanOrEqual(-0.5);
  expect.soft(box.right, `${where}: right edge`).toBeLessThanOrEqual(width + 0.5);
  expect.soft(box.bottom, `${where}: bottom edge`).toBeLessThanOrEqual(height + 0.5);
  expect.soft(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    `${where}: the page does not scroll sideways`,
  ).toBe(true);

  // Wide or high content scrolls inside the dialog; it does not enlarge it.
  expect.soft(
    await page.locator('.mndw-overlay-dialog__body').evaluate((element) =>
      element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight
    ),
    `${where}: content scrolls in the body`,
  ).toBe(true);

  const close = await boxOf(page, '.mndw-overlay-dialog__close');

  expect.soft(close.right, `${where}: the close button stays in the dialog`).toBeLessThanOrEqual(box.right + 0.5);

  if (width <= SHEET_MAX_WIDTH) {
    return;
  }

  if (options.kind === 'drawer' && options.placement !== 'bottom') {
    expect.soft(box.right, `${where}: a drawer sits at the right edge`).toBeCloseTo(width, 0);
  }

  if (options.kind === 'modal') {
    expect.soft(box.left - (width - box.right), `${where}: a modal is centered`).toBeCloseTo(0, 0);
    expect.soft(box.left, `${where}: a modal keeps its margin`).toBeGreaterThanOrEqual(15.5);
    expect.soft(box.top, `${where}: a modal keeps its margin above`).toBeGreaterThanOrEqual(15.5);
    expect.soft(box.bottom, `${where}: a modal keeps its margin below`).toBeLessThanOrEqual(height - 15.5);
  }

  if (widthShare !== undefined) {
    expect.soft(box.right - box.left, `${where}: a percentage counts from the window`)
      .toBeLessThanOrEqual(width * widthShare + 0.5);
  }

  if (maxHeightShare !== undefined) {
    expect.soft(box.bottom - box.top, `${where}: a percentage of the height`)
      .toBeLessThanOrEqual((height - 32) * maxHeightShare + 0.5);
  }
};

for (const {width, height} of VIEWPORTS) {
  test.describe(`window ${width} by ${height}`, () => {
    test.use({viewport: {width, height}});

    test('every dialog stays inside the window, in the right place', async ({page}) => {
      await page.goto('/overlay-size.html');

      for (const spec of CASES) {
        await checkCase(page, spec, width, height);
      }
    });

    test('an update to a larger size is held to the window as well', async ({page}) => {
      await page.goto('/overlay-size.html');
      await openLayer(page, {kind: 'drawer', width: 300});
      await page.evaluate(() => window.overlaySizeFixture.update({width: 4000, maxWidth: 4000, height: 9000}));

      const box = await boxOf(page, '.mndw-overlay-dialog');

      expect(box.left).toBeGreaterThanOrEqual(-0.5);
      expect(box.right).toBeLessThanOrEqual(width + 0.5);
      expect(box.bottom).toBeLessThanOrEqual(height + 0.5);
    });
  });
}

// A dialog and a select open as a sheet on a phone. Its box is exactly the window wide; the side borders lie inside it,
// and the rounded top edge ends in them instead of fading out against the window's edge.
const SHEETS = [
  {name: 'a dialog', options: {kind: 'modal'}},
  {name: 'a select list', options: {kind: 'drawer', placement: 'bottom', width: '100%', height: 'auto'}},
] as const;

for (const width of [320, 375]) {
  test.describe(`sheets in a window ${width} wide`, () => {
    test.use({viewport: {width, height: 667}});

    for (const {name, options} of SHEETS) {
      test(`${name} shows its side borders over the whole window width`, async ({page}) => {
        await page.goto('/overlay-size.html');
        await openLayer(page, options);

        const box = await boxOf(page, '.mndw-overlay-dialog');
        const borders = await page.locator('.mndw-overlay-dialog').evaluate((element) => {
          const style = getComputedStyle(element);

          return {
            left: [style.borderLeftWidth, style.borderLeftStyle],
            right: [style.borderRightWidth, style.borderRightStyle],
            top: [style.borderTopWidth, style.borderTopStyle],
            radius: style.borderTopLeftRadius,
          };
        });

        expect(box.left).toBeCloseTo(0, 0);
        expect(box.right).toBeCloseTo(width, 0);
        expect(borders).toEqual({
          left: ['1px', 'solid'],
          right: ['1px', 'solid'],
          top: ['1px', 'solid'],
          radius: '12px',
        });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      });
    }
  });
}

test.describe('a smaller request is kept', () => {
  test.use({viewport: {width: 1280, height: 700}});

  test('the plugin keeps the sizes it asked for when they fit', async ({page}) => {
    await page.goto('/overlay-size.html');
    await openLayer(page, {kind: 'drawer', width: 600});

    const plain = await boxOf(page, '.mndw-overlay-dialog');

    expect(plain.right - plain.left).toBeCloseTo(600, 0);

    await openLayer(page, {kind: 'drawer', width: 900, maxWidth: 500});

    const limited = await boxOf(page, '.mndw-overlay-dialog');

    expect(limited.right - limited.left).toBeCloseTo(500, 0);
  });
});
