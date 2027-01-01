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

interface RowState {
  state: string;
  height: number;
  button: {width: number; height: number};
}

const ONE_HOUR = 3_600_000;

/** Opens the panel with a list of the given age and an update call the test answers by hand. */
const openRow = async (
  page: Page,
  width: number,
  text: string,
  ageMs: number | null,
): Promise<{release: (status: number) => Promise<void>}> => {
  const pending: Array<(status: number) => void> = [];
  const updatedAt = {value: ageMs === null ? null : new Date(Date.now() - ageMs).toISOString()};

  const answerAged = async (route: Route): Promise<void> => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({packages: PACKAGES, metadataUpdatedAt: updatedAt.value}),
    });
  };
  const holdUpdate = async (route: Route): Promise<void> => {
    await new Promise<void>((resolve) => {
      pending.push((status) => {
        if (status === 200) {
          updatedAt.value = new Date().toISOString();
        }

        void route.fulfill({
          status,
          contentType: 'application/json',
          body: JSON.stringify(
            status === 200
              ? {ok: true, message: 'Metadata refreshed'}
              : {error: {code: 'OPKG_FAILED', message: 'opkg update: no route to host'}},
          ),
        }).then(resolve);
      });
    });
  };

  await page.setViewportSize({width: 1280, height: 900});
  await page.route('**/api/mgmt/opkg/list', answerAged);
  await page.route('**/api/mgmt/opkg/update', holdUpdate);
  await page.goto(`/opkg-packages.html?width=${width}&density=touch&text=${text}`);
  await page.locator('.status-row').waitFor();
  await page.waitForTimeout(500);

  return {
    release: async (status) => {
      await expect.poll(() => pending.length).toBeGreaterThan(0);
      pending.shift()?.(status);
      await page.waitForTimeout(400);
    },
  };
};

const rowState = async (page: Page): Promise<RowState> =>
  page.locator('.status-row').evaluate((row) => {
    const box = row.querySelector('mndw-button')?.getBoundingClientRect();

    return {
      state: (row as HTMLElement).dataset.state ?? '',
      height: row.getBoundingClientRect().height,
      button: {width: box?.width ?? 0, height: box?.height ?? 0},
    };
  });

/** Every state the row can show, in two visits: a list never checked and one that is old. */
const allRowStates = async (page: Page, width: number, text: string): Promise<RowState[]> => {
  const states: RowState[] = [];
  const first = await openRow(page, width, text, null);

  states.push(await rowState(page));
  await page.locator('.status-row mndw-button').click();
  await first.release(200);
  states.push(await rowState(page));

  await page.unroute('**/api/mgmt/opkg/list');
  await page.unroute('**/api/mgmt/opkg/update');

  const second = await openRow(page, width, text, 22 * ONE_HOUR);

  states.push(await rowState(page));
  await page.locator('.status-row mndw-button').click();
  states.push(await rowState(page));
  await second.release(500);
  states.push(await rowState(page));

  return states;
};

// The five states have texts of different lengths: at 320 px and at a doubled text size the longest of them takes
// four lines. The row keeps its height, so the list below it does not jump when a check starts or ends.
const CONDITIONS = [
  ['en-US', 288, ''],
  ['en-US', 288, '200%'],
  ['en-US', 343, '200%'],
  ['ru-RU', 288, ''],
  ['ru-RU', 288, '200%'],
  ['ru-RU', 343, ''],
  ['ru-RU', 343, '200%'],
] as const;

for (const [locale, width, text] of CONDITIONS) {
  test.describe(`the row of the list age, ${locale}, panel of ${width} px${text === '' ? '' : `, text ${text}`}`, () => {
    test.use({locale});

    test('has one height in every state and a button of 44 x 44 px or more', async ({page}) => {
      const states = await allRowStates(page, width, text);

      expect(states.map(({state}) => state)).toEqual(['never', 'fresh', 'old', 'checking', 'failed']);

      for (const {height, button} of states) {
        expect(Math.abs(height - states[0].height)).toBeLessThanOrEqual(TOLERANCE);
        expect(button.width).toBeGreaterThanOrEqual(44 - TOLERANCE);
        expect(button.height).toBeGreaterThanOrEqual(44 - TOLERANCE);
      }
    });
  });
}

test.describe('the focus on the button that checks for updates', () => {
  const focused = async (page: Page): Promise<boolean> =>
    page.evaluate(() => document.activeElement?.classList.contains('check-button') === true);

  test('comes back after a check that the keyboard started', async ({page}) => {
    const row = await openRow(page, 343, '', 22 * ONE_HOUR);

    await page.locator('.check-button').evaluate((button) => button.focus());
    await page.keyboard.press('Enter');
    await expect.poll(() => rowState(page).then(({state}) => state)).toBe('checking');
    expect(await focused(page)).toBe(false);
    await row.release(200);
    expect(await focused(page)).toBe(true);
  });

  test('is not forced on a button that a tap or a click started', async ({page}) => {
    const row = await openRow(page, 343, '', 22 * ONE_HOUR);

    await page.locator('.check-button').click();
    await row.release(200);
    expect(await focused(page)).toBe(false);
  });
});

test('the icon of the button turns while checking, and stands still when the system asks for less motion', async ({page}) => {
  const animation = async (): Promise<string> =>
    page.locator('.check-icon').evaluate((icon) => getComputedStyle(icon).animationName);

  await page.emulateMedia({reducedMotion: 'no-preference'});

  const row = await openRow(page, 343, '', 22 * ONE_HOUR);

  expect(await animation()).toBe('none');
  await page.locator('.check-button').click();
  await expect.poll(animation).not.toBe('none');
  await row.release(200);
  expect(await animation()).toBe('none');

  await page.emulateMedia({reducedMotion: 'reduce'});
  await page.locator('.check-button').click();
  await expect.poll(() => rowState(page).then(({state}) => state)).toBe('checking');
  expect(await animation()).toBe('none');
});
