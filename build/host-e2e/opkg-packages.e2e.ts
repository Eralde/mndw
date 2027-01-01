import {type Page, type Route, expect, test} from '@playwright/test';

const TOLERANCE = 1;
const GAP = 8;

const LONG = 'Interactive process viewer for the terminal with colors and mouse support, and a long text';

const PACKAGES = [
  {name: 'htop', version: '3.3.0-1', description: LONG, status: 'installed'},
  {name: 'a-long-name-pkg', version: '1.2.0-1', description: 'Short', status: 'update_available', newVersion: '2'},
  {name: 'nano', version: '7.2-1', description: '', status: 'installed'},
  {name: 'curl', version: '8.5.0-1', description: 'A client side URL transfer utility', status: 'installed'},
  // The longest action label in Russian is "Установить".
  {name: 'zlib', version: '1.3.1-1', description: 'A compression library', status: 'available'},
];

const answerList = async (route: Route): Promise<void> => {
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({packages: PACKAGES, metadataUpdatedAt: '2026-12-30T10:00:00Z'}),
  });
};

const open = async (page: Page, width: number, density: string, text = ''): Promise<void> => {
  await page.setViewportSize({width: 1280, height: 900});
  await page.route('**/api/mgmt/opkg/list', answerList);
  await page.goto(`/opkg-packages.html?width=${width}&density=${density}&text=${text}`);
  await page.getByRole('tab', {name: /^(All|Все)/u}).first()
    .click();
  await page.locator('mndw-table mndw-checkbox').nth(1)
    .waitFor();
  await page.waitForTimeout(500);
};

interface RowBoxes {
  row: number;
  checkbox: number;
  chevron: number;
  toggle: {left: number; right: number};
  button: {left: number; right: number};
  clipped: boolean;
  tap: number;
}

/** For each row: the middle of the row, of the check box and of the chevron, and the boxes of the chevron and the action. */
const rowBoxes = async (page: Page): Promise<RowBoxes[]> =>
  page.locator('mndw-table').evaluate((table) =>
    [...(table.shadowRoot?.querySelectorAll('tbody [part="row"]') ?? [])].map((row) => {
      const middle = (element: Element | null | undefined): number => {
        const rect = element?.getBoundingClientRect();

        return rect === undefined ? Number.NaN : (rect.top + rect.bottom) / 2;
      };
      const sides = (element: Element | null | undefined): {left: number; right: number} => {
        const rect = element?.getBoundingClientRect();

        return {left: rect?.left ?? Number.NaN, right: rect?.right ?? Number.NaN};
      };
      const button = [...row.querySelectorAll('slot')]
        .map((slot) => slot.assignedElements()[0]?.querySelector('mndw-button'))
        .find((element) => element !== null && element !== undefined);
      const toggle = row.querySelector('[part="expand-toggle"]');

      return {
        // The line under the row is part of its box and not of its cells.
        row: (row.getBoundingClientRect().top + row.getBoundingClientRect().bottom - 1) / 2,
        checkbox: middle(row.querySelector('mndw-checkbox')),
        chevron: middle(toggle),
        toggle: sides(toggle),
        button: sides(button),
        // --mndw-target-min is 2.75rem on a touch screen.
        tap: parseFloat(getComputedStyle(document.documentElement).fontSize) * 2.75,
        clipped: button === undefined || button.scrollWidth > button.clientWidth + 2,
      };
    })
  );

// A panel of 360 px sets the compact layout, where a row has the version line as well; 1000 px sets the table. Every
// row of the list is checked: one with a description of several lines, a short one, and one with no description.
for (const density of ['touch', 'compact']) {
  for (const width of [360, 1000]) {
    test(`${density} density, panel of ${width} px: the check box and the chevron stand in the middle of the row`, async ({page}) => {
      await open(page, width, density);

      const rows = await rowBoxes(page);

      expect(rows).toHaveLength(PACKAGES.length);

      for (const row of rows) {
        expect(Math.abs(row.checkbox - row.row)).toBeLessThanOrEqual(TOLERANCE);
        expect(Math.abs(row.chevron - row.row)).toBeLessThanOrEqual(TOLERANCE);
      }
    });
  }
}

test('the chevron and the check box stay in the middle at a doubled text size', async ({page}) => {
  for (const width of [360, 1000]) {
    await open(page, width, 'touch', '200%');

    for (const row of await rowBoxes(page)) {
      expect(Math.abs(row.checkbox - row.row), `${width} px`).toBeLessThanOrEqual(TOLERANCE);
      expect(Math.abs(row.chevron - row.row), `${width} px`).toBeLessThanOrEqual(TOLERANCE);
    }
  }
});

test.describe('the tap areas of the chevron and the action in a compact row', () => {
  test.use({locale: 'ru-RU'});

  // The tap area of the chevron is a tap area high and wide, centered on it; the button is one itself.
  for (const [width, text] of [[288, ''], [288, '200%'], [343, '']] as const) {
    test(`stand 8 px apart, in Russian, panel of ${width} px${text === '' ? '' : `, text ${text}`}`, async ({page}) => {
      await open(page, width, 'touch', text);

      for (const row of await rowBoxes(page)) {
        const center = (row.toggle.left + row.toggle.right) / 2;

        expect(row.button.left - (center + row.tap / 2)).toBeGreaterThanOrEqual(GAP - TOLERANCE);
        expect(row.clipped).toBe(false);
      }
    });
  }
});
