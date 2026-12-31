/* eslint id-blacklist: 0 */
import {type Locator, type Page, expect, test} from '@playwright/test';

declare global {
  interface Window {
    mwsNameCellFixture: {clicks: string[]};
  }
}

const TABLES = ['nodes', 'clients'] as const;

const open = async (page: Page, table: string): Promise<void> => {
  await page.goto(`/mws-name-cell.html?table=${table}`);
  await page.locator('button[aria-label^="Open"]').first()
    .waitFor();
};

const cellOf = (page: Page): Locator => page.locator('mndw-table td[part~="cell"]').first();

const box = async (locator: Locator): Promise<{x: number; y: number; width: number; height: number}> => {
  const rect = await locator.boundingBox();

  if (rect === null) {
    throw new Error('The element has no box');
  }

  return rect;
};

for (const table of TABLES) {
  test.describe(`${table} table`, () => {
    test.use({viewport: {width: 1000, height: 600}});

    test('a click anywhere in the Name cell opens the row', async ({page}) => {
      await open(page, table);

      const cell = await box(cellOf(page));

      // The far right of the cell and its bottom edge, far from the name text.
      await page.mouse.click(cell.x + cell.width - 6, cell.y + cell.height / 2);
      await page.mouse.click(cell.x + 4, cell.y + 3);

      expect(await page.evaluate(() => window.mwsNameCellFixture.clicks)).toEqual(['one', 'one']);
    });

    test('the pointer is a hand over the whole cell', async ({page}) => {
      await open(page, table);

      const cell = await box(cellOf(page));
      const cursor = await page.evaluate(
        ({x, y}) => {
          const element = document.elementFromPoint(x, y);

          return element === null ? null : getComputedStyle(element).cursor;
        },
        {x: cell.x + cell.width - 6, y: cell.y + cell.height / 2},
      );

      expect(cursor).toBe('pointer');
    });

    test('the name starts right after the status dot, whatever the cell width', async ({page}) => {
      await open(page, table);

      // A button centers its text; the name must not follow, so a short name stays by the dot.
      const {gap, expected} = await page.evaluate(() => {
        const name = document.querySelector('.name-text');
        const dot = name?.previousElementSibling;
        const range = document.createRange();

        if (name === null || dot === null || dot === undefined) {
          throw new Error('The name cell has no name and dot');
        }

        range.selectNodeContents(name);

        return {
          gap: range.getBoundingClientRect().left - dot.getBoundingClientRect().right,
          expected: Number.parseFloat(getComputedStyle(name.parentElement ?? name).columnGap),
        };
      });

      expect(gap).toBeCloseTo(expected, 0);
    });

    test('the name cell has one tab stop', async ({page}) => {
      await open(page, table);

      const perCell = await page.evaluate(() =>
        [...document.querySelectorAll('mndw-table [slot]')]
          .filter((cell) => cell.querySelector('button') !== null)
          .map((cell) => cell.querySelectorAll('button, [tabindex="0"]').length)
      );

      expect(perCell).toEqual([1, 1]);
    });
  });
}

test.describe('what lies in the cell keeps its own hover', () => {
  test.use({viewport: {width: 1000, height: 600}});

  test('the internet badge of a node answers the pointer itself', async ({page}) => {
    await open(page, 'nodes');

    const badge = await box(page.locator('.internet-badge').first());
    const hit = await page.evaluate(
      ({x, y}) => document.elementFromPoint(x, y)?.className ?? '',
      {
        x: badge.x + badge.width / 2,
        y: badge.y + badge.height / 2,
      },
    );

    expect(hit).toContain('internet-badge');
  });

  test('the pinned Name column stays at the left edge while the table scrolls', async ({page}) => {
    await page.setViewportSize({width: 600, height: 600});
    await open(page, 'nodes');

    const before = await box(cellOf(page));

    await page.locator('mndw-table').evaluate((element) => {
      const viewport = element.shadowRoot?.querySelector<HTMLElement>('[part="viewport"]');

      viewport?.scrollTo({left: 400});
    });

    const after = await box(cellOf(page));

    expect(after.x).toBeCloseTo(before.x, 0);
  });
});
