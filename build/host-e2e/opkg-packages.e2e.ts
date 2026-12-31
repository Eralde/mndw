import {type Page, type Route, expect, test} from '@playwright/test';

const TOLERANCE = 1;

const LONG = 'Interactive process viewer for the terminal with colors and mouse support, and a long text';

const PACKAGES = [
  {name: 'htop', version: '3.3.0-1', description: LONG, status: 'installed'},
  {name: 'a-long-name-pkg', version: '1.2.0-1', description: 'Short', status: 'update_available', newVersion: '2'},
  {name: 'nano', version: '7.2-1', description: '', status: 'installed'},
  {name: 'curl', version: '8.5.0-1', description: 'A client side URL transfer utility', status: 'installed'},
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
  await page.locator('mndw-table mndw-checkbox').nth(1)
    .waitFor();
  await page.waitForTimeout(500);
};

/** For each row: where the middle of the check box, of the chevron and of the first line of the name stands. */
const middles = async (page: Page): Promise<Array<{checkbox: number; chevron: number; name: number}>> =>
  page.locator('mndw-table').evaluate((table) =>
    [...(table.shadowRoot?.querySelectorAll('tbody [part="row"]') ?? [])].map((row) => {
      const middle = (element: Element | null | undefined): number => {
        const rect = element?.getBoundingClientRect();

        return rect === undefined ? Number.NaN : (rect.top + rect.bottom) / 2;
      };
      const cells = [...row.querySelectorAll('td')];
      const name = cells[1]?.querySelector('slot')?.assignedElements()[0]?.querySelector('.package-name');

      return {
        checkbox: middle(row.querySelector('mndw-checkbox')),
        chevron: middle(row.querySelector('[part="expand-toggle"]')),
        name: middle(name),
      };
    })
  );

// A panel of 360 px sets the compact layout, where a row has the version line as well; 1000 px sets the table. Every
// row of the list is checked: one with a description of several lines, a short one, and one with no description.
for (const density of ['touch', 'compact']) {
  for (const width of [360, 1000]) {
    test(`${density} density, panel of ${width} px: the check box and the chevron stand level with the name`, async ({page}) => {
      await open(page, width, density);

      const rows = await middles(page);

      expect(rows).toHaveLength(PACKAGES.length);

      for (const row of rows) {
        expect(Math.abs(row.checkbox - row.name)).toBeLessThanOrEqual(TOLERANCE);
        expect(Math.abs(row.chevron - row.name)).toBeLessThanOrEqual(TOLERANCE);
      }
    });
  }
}

test('the chevron stays level at a doubled text size', async ({page}) => {
  for (const width of [360, 1000]) {
    await open(page, width, 'touch', '200%');

    for (const row of await middles(page)) {
      expect(Math.abs(row.checkbox - row.name), `${width} px`).toBeLessThanOrEqual(TOLERANCE);
      expect(Math.abs(row.chevron - row.name), `${width} px`).toBeLessThanOrEqual(TOLERANCE);
    }
  }
});

test('the box of the name does not make a row of one line higher than the button it holds', async ({page}) => {
  for (const density of ['touch', 'compact']) {
    await open(page, 1000, density);

    const {row, button} = await page.locator('mndw-table').evaluate((table) => {
      const nano = [...(table.shadowRoot?.querySelectorAll('tbody [part="row"]') ?? [])][2] as HTMLElement;
      const slot = nano.querySelector<HTMLSlotElement>('td:last-child slot');

      return {
        row: nano.getBoundingClientRect().height,
        button: slot?.assignedElements()[0]?.querySelector('mndw-button')?.getBoundingClientRect().height ?? 0,
      };
    });

    // The padding of the cell above and below the button, and the line under the row.
    expect(row, density).toBeLessThanOrEqual(button + 2 * 8 + 1 + TOLERANCE);
  }
});
