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

const open = async (
  page: Page,
  width: number,
  density: string,
  text = '',
  answer: (route: Route) => Promise<void> = answerList,
): Promise<void> => {
  await page.setViewportSize({width: 1280, height: 900});
  await page.route('**/api/mgmt/opkg/list', answer);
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

/** Packages of all three kinds in turn: the first is available, the second has an update, the third is installed. */
const manyPackages = (count: number): typeof PACKAGES => {
  const packages: typeof PACKAGES = [];

  for (let index = 0; index < count; index += 1) {
    const kind = index % 3;

    packages.push({
      name: `pkg-${String(index).padStart(3, '0')}`,
      version: '1.2.3-1',
      description: 'A short description',
      status: ['available', 'update_available', 'installed'][kind],
      ...(kind === 1 ? {newVersion: '1.2.4-1'} : {}),
    });
  }

  return packages;
};

const openMany = async (page: Page, width: number, text: string, count: number): Promise<void> => {
  const list = manyPackages(count);
  const answerMany = async (route: Route): Promise<void> => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({packages: list, metadataUpdatedAt: new Date().toISOString()}),
    });
  };
  const answerInstall = async (route: Route): Promise<void> => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ok: true, message: 'Installed', packages: []}),
    });
  };

  await page.setViewportSize({width: 1280, height: 900});
  await page.route('**/api/mgmt/opkg/list', answerMany);
  await page.route('**/api/mgmt/opkg/install', answerInstall);
  await page.goto(`/opkg-packages.html?width=${width}&density=touch&text=${text}`);
  await page.getByRole('tab', {name: /^(All|Все)/u}).first()
    .click();
  await page.locator('mndw-table mndw-checkbox').nth(1)
    .waitFor();
  await page.waitForTimeout(500);
};

interface SelectionBoxes {
  list: number;
  rowHeight: number;
  rowOverflow: boolean;
  buttons: Array<{left: number; top: number; right: number; bottom: number}>;
}

const selectionBoxes = async (page: Page): Promise<SelectionBoxes> =>
  page.evaluate(() => {
    const row = document.querySelector('.selection-row') as HTMLElement;
    const rect = (element: Element): {left: number; top: number; right: number; bottom: number} => {
      const box = element.getBoundingClientRect();

      return {left: box.left, top: box.top, right: box.right, bottom: box.bottom};
    };

    return {
      list: (document.querySelector('.table-wrap') as HTMLElement).getBoundingClientRect().top + scrollY,
      rowHeight: row.getBoundingClientRect().height,
      rowOverflow: row.scrollWidth > row.clientWidth,
      buttons: [...row.querySelectorAll('.selection-actions mndw-button')].map(rect),
    };
  });

const tickRow = async (page: Page, index: number): Promise<void> => {
  await page.locator('mndw-table mndw-checkbox').nth(index)
    .click();
  await page.waitForTimeout(150);
};

// The row keeps its height, because the hint and the three buttons stand in one grid cell; the list below it stays
// where it is when the first package is ticked, when the second kind of action appears and when all are ticked.
// 330 packages give counts of three digits: the count may wrap in its room but nothing is cut off or scrolls.
for (
  const [locale, width, text, count] of [
    ['ru-RU', 288, '', 30],
    ['en-US', 288, '', 30],
    ['ru-RU', 343, '', 30],
    ['ru-RU', 288, '', 330],
    ['en-US', 343, '200%', 30],
    ['ru-RU', 288, '200%', 30],
  ] as const
) {
  test.describe(`the selection row, ${locale}, panel of ${width} px, ${count} packages${text === '' ? '' : `, text ${text}`}`, () => {
    test.use({locale});

    test('keeps the list where it is, and has tap areas of 44 x 44 px, 8 px apart', async ({page}) => {
      await openMany(page, width, text, count);

      const rest = await selectionBoxes(page);

      if (text === '') {
        // The hint and the buttons overlap: at rest the row is one control high, not two rows.
        expect(rest.rowHeight).toBeLessThanOrEqual(44 + TOLERANCE);
      }

      // One package, then a second and a third kind of action, then the last two unticked.
      for (const step of [[1], [2, 3], [2, 3]]) {
        for (const index of step) {
          await tickRow(page, index);
        }

        const now = await selectionBoxes(page);

        expect(now.list).toBe(rest.list);
        expect(now.rowHeight).toBe(rest.rowHeight);
        expect(now.rowOverflow).toBe(false);
      }

      await page.locator('mndw-table mndw-checkbox').nth(0)
        .click();
      await page.waitForTimeout(300);

      const all = await selectionBoxes(page);

      expect(all.list).toBe(rest.list);
      expect(all.rowOverflow).toBe(false);
      expect(all.buttons).toHaveLength(3);

      for (const [index, button] of all.buttons.entries()) {
        expect(button.right - button.left).toBeGreaterThanOrEqual(44 - TOLERANCE);
        expect(button.bottom - button.top).toBeGreaterThanOrEqual(44 - TOLERANCE);

        for (const other of all.buttons.slice(index + 1)) {
          const apart = Math.max(other.left - button.right, button.left - other.right, other.top - button.bottom);

          expect(apart).toBeGreaterThanOrEqual(GAP - TOLERANCE);
        }
      }

      if (text === '' && count === 30) {
        // Two-digit counts stand in one line at 100 % text: the count, 10, 10 and 20.
        expect(new Set(all.buttons.map(({top}) => top)).size).toBe(1);
        expect(all.rowHeight).toBe(rest.rowHeight);
      }
    });
  });
}

test.describe('the focus after a selection ends by an action', () => {
  test('goes to the search field when the keyboard started the action', async ({page}) => {
    await openMany(page, 343, '', 30);
    await tickRow(page, 1);
    await page.locator('.selection-actions mndw-button').first()
      .evaluate((button) => button.focus());
    await page.keyboard.press('Enter');
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).toBe('MNDW-INPUT');
  });

  test('is not moved after a tap or a click', async ({page}) => {
    await openMany(page, 343, '', 30);
    await tickRow(page, 1);
    await page.locator('.selection-actions mndw-button').first()
      .click();
    await page.waitForTimeout(800);
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('MNDW-INPUT');
  });
});

test('after a tab change the first package stands fully below the header of the table', async ({page}) => {
  const statuses = ['installed', 'available', 'update_available'];
  // Enough rows to scroll far down; a third of them are installed and a third have an update.
  const packages = Array.from(
    {length: 120},
    (_, index) => ({
      name: `package-${String(index).padStart(3, '0')}`,
      version: '1.0-1',
      description: 'A package',
      status: statuses[index % 3],
      ...(index % 3 === 2 ? {newVersion: '2'} : {}),
    }),
  );

  await open(
    page,
    375,
    'touch',
    '',
    async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({packages, metadataUpdatedAt: '2026-12-30T10:00:00Z'}),
      });
    },
  );

  for (const name of [/^(Installed|Установленные)/u, /^(All|Все)/u, /^(Updates|Обновления)/u, /^(All|Все)/u]) {
    await page.locator('mndw-table').evaluate((table) => {
      const viewport = table.shadowRoot?.querySelector('[part="viewport"]');

      if (viewport !== null && viewport !== undefined) {
        viewport.scrollTop = 1500;
      }
    });
    await page.getByRole('tab', {name}).first()
      .click();

    // The first row of the new list and the cells of the header, as the person sees them.
    await expect.poll(async () =>
      page.locator('mndw-table').evaluate((table) => {
        const header = table.shadowRoot?.querySelector('[part~="header-cell"]')?.getBoundingClientRect();
        const row = table.shadowRoot?.querySelector('tbody [part="row"]')?.getBoundingClientRect();

        return header === undefined || row === undefined ? null : Math.round(row.top - header.bottom);
      })
    ).toBeGreaterThanOrEqual(-TOLERANCE);
  }
});
