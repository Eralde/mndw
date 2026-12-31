import {type Page, expect, test} from '@playwright/test';

interface ColumnEdges {
  id: string;
  align: 'start' | 'end' | 'center';
  heading: number;
  values: number[];
  buttonFillsCell: boolean;
}

const ALIGN = {
  name: 'start',
  plain: 'start',
  count: 'end',
  load: 'end',
  level: 'center',
  rate: 'center',
  start: 'start',
} as const;

// The heading and the values of a column must share the edge the column's `align` names: the text itself, not the
// box around it, because a sort button spans the whole cell.
async function measure(page: Page): Promise<ColumnEdges[]> {
  return page.evaluate(
    (alignById) => {
      const root = document.querySelector('#heading-table')?.shadowRoot;
      const heads = [...(root?.querySelectorAll('thead th') ?? [])];
      const rows = [...(root?.querySelectorAll('tbody tr[part="row"]') ?? [])];
      const rtl = getComputedStyle(document.documentElement).direction === 'rtl';

      const textRect = (element: Element): DOMRect => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        let node = walker.nextNode();

        while (node !== null && (node.textContent ?? '').trim() === '') {
          node = walker.nextNode();
        }

        if (node === null) {
          throw new Error('no text in the cell');
        }

        range.selectNodeContents(node);

        return range.getBoundingClientRect();
      };

      const edge = (rect: DOMRect, align: 'start' | 'end' | 'center'): number => {
        if (align === 'center') {
          return rect.left + rect.width / 2;
        }

        return (align === 'start') === rtl ? rect.right : rect.left;
      };

      return heads.map((head, index) => {
        const button = head.querySelector('button');
        const id = button?.getAttribute('data-sort-column') ?? Object.keys(alignById)[index] ?? '';
        const align = alignById[id as keyof typeof alignById] ?? 'start';
        const cell = head.getBoundingClientRect();
        const box = button?.getBoundingClientRect();

        return {
          id,
          align,
          heading: edge(textRect(button ?? head), align),
          values: rows.map((row) => edge(textRect(row.querySelectorAll('td')[index] as Element), align)),
          // A border of the cell itself (the bottom line, the line after a pinned column) is all the button may miss.
          buttonFillsCell: box === undefined || (
            Math.abs(box.left - cell.left) < 1.5 && Math.abs(box.right - cell.right) < 1.5
            && Math.abs(box.top - cell.top) < 1.5 && Math.abs(box.bottom - cell.bottom) < 1.5
          ),
        };
      });
    },
    ALIGN,
  );
}

const CASES = [
  // Equal columns of about 85 px: the sortable ones have no room for a label and its arrow side by side.
  {name: 'unsorted', query: ''},
  {name: 'sorted in the end-aligned column', query: 'sorted=count:asc'},
  {name: 'sorted descending in the centered column', query: 'sorted=level:desc'},
  {name: 'automatic layout', query: 'layout=auto'},
  {name: 'wide fixed widths', query: 'widths=1'},
  {name: 'sticky header and a pinned column', query: 'sticky=1&pin=1&widths=1'},
  {name: 'right-to-left text', query: 'dir=rtl'},
  {name: 'right-to-left text with wide widths', query: 'dir=rtl&widths=1&sorted=count:desc'},
];

async function open(page: Page, query: string): Promise<void> {
  await page.goto(`/e2e/fixtures/table-heading.html?${query}`);
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
}

async function expectSharedEdges(page: Page): Promise<void> {
  const columns = await measure(page);

  expect(columns.map((column) => column.id)).toHaveLength(7);

  for (const column of columns) {
    for (const value of column.values) {
      expect(
        Math.abs(value - column.heading),
        `${column.id} (${column.align}): heading ${column.heading}, value ${value}`,
      )
        .toBeLessThan(0.5);
    }

    expect(column.buttonFillsCell, `${column.id}: the sort button spans the whole heading cell`).toBe(true);
  }
}

test.describe('table heading alignment', () => {
  for (const {name, query} of CASES) {
    test(`heading and values share the edge named by align: ${name}`, async ({page}) => {
      await open(page, query);
      await expectSharedEdges(page);
    });
  }

  test('an aligned heading stays clickable across the cell and keeps its focus ring', async ({page}) => {
    await open(page, '');

    for (const id of ['count', 'level']) {
      const cell = page.locator('#heading-table').locator(
        'th',
        {
          has: page.locator(`button[data-sort-column="${id}"]`),
        },
      );

      // Near the edge that the label no longer touches.
      await cell.click({position: {x: 3, y: 3}});
      await expect(cell).toHaveAttribute('aria-sort', 'ascending');
    }

    await page.locator('#heading-table').locator('button[data-sort-column="count"]')
      .focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');

    const outline = await page.locator('#heading-table').locator('button[data-sort-column="count"]')
      .evaluate(
        (button) => {
          const style = getComputedStyle(button);

          return {style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth)};
        },
      );

    expect(outline.style).not.toBe('none');
    expect(outline.width).toBeGreaterThan(0);
  });

  test.describe('on a touch screen', () => {
    test.use({hasTouch: true});

    test('heading and values share the edge named by align', async ({page, browserName}) => {
      test.skip(browserName === 'firefox', 'Firefox has no touch emulation in Playwright');

      await open(page, 'widths=1&sorted=count:asc');

      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);

      await expectSharedEdges(page);
    });
  });
});
