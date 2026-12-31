/* eslint id-blacklist: 0 */
import {type Locator, type Page, expect, test} from '@playwright/test';

declare global {
  interface Window {
    mwsNameCellFixture: {clicks: string[]};
  }
}

const TABLES = ['nodes', 'clients'] as const;
const LAYOUTS = [
  {label: 'wide', compact: '0', viewport: {width: 1000, height: 600}},
  {label: 'compact', compact: '1', viewport: {width: 420, height: 600}},
] as const;

const open = async (page: Page, table: string, compact: string): Promise<void> => {
  await page.goto(`/mws-name-cell.html?table=${table}&compact=${compact}`);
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
  for (const {label, compact, viewport} of LAYOUTS) {
    test.describe(`${table} table, ${label}`, () => {
      test.use({viewport});

      test('a click anywhere in the Name cell opens the row', async ({page}) => {
        await open(page, table, compact);

        const cell = await box(cellOf(page));

        // The far right of the cell and its bottom edge, far from the name text.
        await page.mouse.click(cell.x + cell.width - 6, cell.y + cell.height / 2);
        await page.mouse.click(cell.x + 4, cell.y + 3);

        expect(await page.evaluate(() => window.mwsNameCellFixture.clicks)).toEqual(['one', 'one']);
      });

      test('the pointer is a hand over the whole cell', async ({page}) => {
        await open(page, table, compact);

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
        await open(page, table, compact);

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
        await open(page, table, compact);

        // The compact Clients cell also holds the node limit, which is a tab stop of its own.
        const perCell = await page.evaluate(() =>
          [...document.querySelectorAll('mndw-table [slot]')]
            .filter((cell) => cell.querySelector('button') !== null)
            .map((cell) => cell.querySelectorAll('button, [tabindex="0"]').length)
        );
        const expected = table === 'clients' && compact === '1' ? 2 : 1;

        expect(perCell).toEqual([expected, expected]);
      });
    });
  }
}

test.describe('what lies in the cell keeps its own hover', () => {
  test.use({viewport: {width: 1000, height: 600}});

  test('the internet badge of a node answers the pointer itself', async ({page}) => {
    await open(page, 'nodes', '0');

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
    await open(page, 'nodes', '0');

    const before = await box(cellOf(page));

    await page.locator('mndw-table').evaluate((element) => {
      const viewport = element.shadowRoot?.querySelector<HTMLElement>('[part="viewport"]');

      viewport?.scrollTo({left: 400});
    });

    const after = await box(cellOf(page));

    expect(after.x).toBeCloseTo(before.x, 0);
  });
});

test.describe('compact nodes table', () => {
  test.use({viewport: {width: 420, height: 600}});

  for (
    const [name, selector] of [['update mark', '.update-mark'], ['alert mark', '.alert-mark'], [
      'Internet badge',
      '.internet-badge',
    ]]
  ) {
    test(`a click on the ${name} in the second line opens the row`, async ({page}) => {
      await open(page, 'nodes', '1');

      const target = await box(page.locator(selector).first());

      await page.mouse.click(target.x + target.width / 2, target.y + target.height / 2);

      expect(await page.evaluate(() => window.mwsNameCellFixture.clicks)).toEqual(['one']);
    });
  }

  test('the Internet badge answers the pointer itself, the marks without a title do not', async ({page}) => {
    await open(page, 'nodes', '1');

    const hits = await page.evaluate(() =>
      ['.update-mark', '.alert-mark', '.internet-badge'].map((selector) => {
        const rect = document.querySelector(selector)?.getBoundingClientRect();
        const hit = rect === undefined
          ? null
          : document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);

        return hit?.className ?? '';
      })
    );

    expect(hits[0]).not.toContain('update-mark');
    expect(hits[1]).not.toContain('alert-mark');
    expect(hits[2]).toContain('internet-badge');
  });
});

test.describe('compact clients table', () => {
  test.use({viewport: {width: 420, height: 600}});

  test('the node limit in the second line keeps its own hover', async ({page}) => {
    await open(page, 'clients', '1');

    const limited = await box(page.locator('.limited-node').first());
    const hit = await page.evaluate(
      ({x, y}) => document.elementFromPoint(x, y)?.className ?? '',
      {
        x: limited.x + limited.width / 2,
        y: limited.y + limited.height / 2,
      },
    );

    expect(hit).toContain('limited-node');
  });
});
