import {type Page, type Route, expect, test} from '@playwright/test';

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const TAP = 44;
const GAP = 8;
const BUTTON_GAP = 12;
const WORD_GAP = 8;
const TOLERANCE = 0.75;
const CAPTION = 16;
const WRAP_GAP = 4;

interface Service {
  name: string;
  label: string;
  state: string;
  pid?: number;
  enabledAtBoot: boolean;
  autostartPinned: boolean;
  protected: boolean;
}

const SERVICES: Service[] = [
  {name: 'S50dropbear', label: 'dropbear', state: 'running', pid: 31999},
  {name: 'S80lighttpd', label: 'lighttpd', state: 'stopped'},
  {name: 'K20transmission', label: 'transmission', state: 'unknown'},
  {name: 'S10firewall', label: 'firewall', state: 'running', pid: 1203, protected: true},
  {name: 'S11fw-stopped', label: 'fw-stopped', state: 'stopped', protected: true},
].map((service) => ({
  enabledAtBoot: service.name.startsWith('S'),
  autostartPinned: false,
  protected: false,
  ...service,
}));

// What the device answers now; a test changes it and asks the panel to refresh.
let current: Service[] = SERVICES;
let failingProbe: string | undefined;

test.beforeEach(() => {
  current = SERVICES.map((service) => ({...service}));
  failingProbe = undefined;
});

const answerService = async (route: Route): Promise<void> => {
  const url = new URL(route.request().url());
  const name = url.searchParams.get('name');

  if (name !== null && name === failingProbe) {
    await route.fulfill({status: 500, contentType: 'application/json', body: '{"error":{"code":"X","message":"x"}}'});

    return;
  }

  const body = url.pathname.endsWith('/list')
    ? {services: current}
    : {service: current.find((service) => service.name === name)};

  await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
};

const open = async (
  page: Page,
  panelWidth: number,
  windowWidth = 1280,
  text = '',
  density = 'touch',
): Promise<void> => {
  await page.setViewportSize({width: windowWidth, height: 900});
  await page.route('**/api/mgmt/service/**', answerService);
  await page.goto(`/opkg-services.html?width=${panelWidth}&text=${text}&density=${density}`);
  await page.locator('mndw-switch').first()
    .waitFor();
  await page.waitForTimeout(500);
};

interface CellBoxes {
  buttons: Box[];
  texts: string[];
  track: Box;
  host: Box;
  line: Box;
  panel: Box;
  taps: boolean;
}

/** The boxes of the controls of each service cell of the compact panel, in page coordinates; `host` is the tap area of the switch. */
const cells = async (page: Page): Promise<CellBoxes[]> =>
  page.evaluate(() => {
    const box = (rect: DOMRect): Box => ({left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom});

    return [...document.querySelectorAll<HTMLElement>('mndw-table > [slot^="mc-"]')]
      .filter((cell) => cell.querySelector('strong') !== null)
      .map((cell) => {
        const control = cell.querySelector<HTMLElement>('mndw-switch') as HTMLElement;
        const range = document.createRange();

        range.selectNodeContents(control);

        return {
          buttons: [...cell.querySelectorAll('mndw-button')].map((button) => box(button.getBoundingClientRect())),
          texts: [...cell.querySelectorAll('mndw-button')].map((button) => button.textContent?.trim() ?? ''),
          track: box(control.shadowRoot?.querySelector('[part=track]')?.getBoundingClientRect() as DOMRect),
          host: box((control.closest('.lock-reason') as HTMLElement).getBoundingClientRect()),
          line: box(range.getClientRects()[0]),
          taps: [-21, 21].every((offset) => {
            const rect = control.getBoundingClientRect();

            return document.elementFromPoint(rect.left + 12, rect.top + rect.height / 2 + offset) === control;
          }),
          panel: box((document.getElementById('panel') as HTMLElement).getBoundingClientRect()),
        };
      });
  });

const CELL_EDGE = 40;

const centerY = (box: Box): number => (box.top + box.bottom) / 2;

/** The word stands before its switch, 8 px at most, and the switch is level with the buttons, in their row. */
const expectInTheRowOfTheButtons = (row: CellBoxes): void => {
  expect(row.line.left).toBeLessThan(row.track.left);
  expect(row.track.left - row.line.right).toBeLessThanOrEqual(WORD_GAP + TOLERANCE);
  expect(row.track.left - (row.buttons[2]?.right ?? 0)).toBeGreaterThanOrEqual(GAP - TOLERANCE);
  expect(row.host.bottom - row.host.top).toBeGreaterThanOrEqual(TAP - TOLERANCE);
  expect(row.taps).toBe(true);
  expect(row.host.right).toBeLessThanOrEqual(row.panel.right + TOLERANCE);

  for (const button of row.buttons) {
    expect(Math.abs(centerY(row.track) - centerY(button))).toBeLessThanOrEqual(TOLERANCE);
  }
};

const expectNoOverflow = async (page: Page): Promise<void> => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
    .toBe(true);
};

test.describe('a compact services panel in a wide window', () => {
  test('stands three icon buttons in a row, always in the same places and a tap area high', async ({page}) => {
    await open(page, 360);

    const rows = await cells(page);

    expect(rows).toHaveLength(SERVICES.length);

    for (const row of rows) {
      expect(row.buttons).toHaveLength(3);
      expect(row.texts).toEqual(['', '', '']);

      for (const [index, button] of row.buttons.entries()) {
        expect(button.right - button.left).toBeGreaterThanOrEqual(TAP - TOLERANCE);
        expect(button.bottom - button.top).toBeGreaterThanOrEqual(TAP - TOLERANCE);
        expect(button.left).toBeCloseTo(rows[0]?.buttons[index]?.left ?? 0, 0);

        if (index > 0) {
          expect(button.left - (row.buttons[index - 1]?.right ?? 0)).toBeCloseTo(BUTTON_GAP, 0);
        }
      }
    }
  });

  test('puts the word before the switch here too, as a row of actions and not of a form', async ({page}) => {
    await open(page, 360);

    const rows = await cells(page);

    for (const row of rows) {
      expectInTheRowOfTheButtons(row);
    }

    await expectNoOverflow(page);
  });
});

test.describe('a compact services panel in a phone window', () => {
  test('stands the word and its switch at the right end of the row of the buttons, whatever the state', async ({page}) => {
    await open(page, 343, 375);

    const rows = await cells(page);

    expect(rows).toHaveLength(SERVICES.length);

    const firstEdge = (rows[0]?.panel.right ?? 0) - (rows[0]?.host.right ?? 0);

    for (const row of rows) {
      expectInTheRowOfTheButtons(row);

      expect(row.panel.right - row.host.right).toBeCloseTo(firstEdge, 0);
      expect(row.panel.right - row.track.right).toBeLessThanOrEqual(CELL_EDGE);
    }

    await expectNoOverflow(page);
  });

  test('moves the word and the switch together to a second line when the row is too narrow, 8 px under the buttons', async ({page}) => {
    await open(page, 288, 320);

    for (const row of await cells(page)) {
      const lowest = Math.max(...row.buttons.map((button) => button.bottom));

      expect(row.host.top - lowest).toBeGreaterThanOrEqual(GAP - TOLERANCE);
      expect(row.line.left).toBeLessThan(row.track.left);
      expect(row.track.left - row.line.right).toBeLessThanOrEqual(WORD_GAP + TOLERANCE);
      expect(row.host.bottom - row.host.top).toBeGreaterThanOrEqual(TAP - TOLERANCE);
      expect(row.host.right).toBeLessThanOrEqual(row.panel.right + TOLERANCE);
      expect(row.panel.right - row.track.right).toBeLessThanOrEqual(CELL_EDGE);
    }

    await expectNoOverflow(page);
  });
});

test.describe('a compact services panel in Russian', () => {
  test.use({locale: 'ru-RU'});

  for (const text of ['200%', '300%']) {
    test(`keeps the switch inside the cell at 320 px with the text at ${text}, in Russian, the longest word`, async ({page}) => {
      await open(page, 288, 320, text);

      const word = await page.locator('mndw-switch').first()
        .textContent();

      expect(word).toContain('Автозапуск');

      for (const row of await cells(page)) {
        expect(row.host.right).toBeLessThanOrEqual(row.panel.right + TOLERANCE);
        expect(row.track.right).toBeLessThanOrEqual(row.panel.right + TOLERANCE);
      }

      await expectNoOverflow(page);
    });
  }
});

const LABELS = ['Start', 'Stop', 'Restart'];

/** Top and height of every row of the table and the top of its state line, in page coordinates. */
const rowBoxes = async (page: Page): Promise<Array<{top: number; height: number; line: number}>> => {
  const lines = await page.locator('.state-line').evaluateAll((elements) =>
    elements.map((line) => line.getBoundingClientRect().top)
  );
  const rows = await page.locator('mndw-table').evaluate((table) =>
    [...(table.shadowRoot?.querySelectorAll('tbody [part~="row"]') ?? [])].map((row) => {
      const rect = row.getBoundingClientRect();

      return {top: rect.top, height: rect.height};
    })
  );

  return rows.map((row, index) => ({...row, line: lines[index] ?? Number.NaN}));
};

const stateOf = async (page: Page, index: number): Promise<string> =>
  (await page.locator('.state-line').nth(index)
    .textContent() ?? '').replace(/\s+/gu, ' ');

interface Change {
  to: Partial<Service>;
  probeFails?: boolean;
  shows: RegExp;
}

// A service that stops, starts, gets another PID or cannot be probed takes the same room in its list: nothing below it
// moves, in the one column of a phone and in the table. The line of a state is one caption line in every state.
const CHANGES: Change[] = [
  {to: {state: 'stopped', pid: undefined}, shows: /^(?!.*PID)/u},
  {to: {state: 'unknown', pid: undefined}, shows: /Unknown/u},
  {to: {state: 'running', pid: 99999}, shows: /PID 99999/u},
  {to: {state: 'running', pid: 31999}, probeFails: true, shows: /Unknown/u},
  {to: {state: 'running', pid: 31999}, shows: /PID 31999/u},
];

for (const [density, width] of [['touch', 360], ['touch', 640], ['compact', 640], ['compact', 1000]] as const) {
  test(`${density} density, panel of ${width} px: a service that changes its state moves nothing in the list`, async ({page}) => {
    await open(page, width, 1280, '', density);

    const before = await rowBoxes(page);

    // The first row has a PID; the last one is protected.
    for (const index of [0, 3]) {
      for (const change of CHANGES) {
        const service = current[index];

        Object.assign(service, change.to);

        failingProbe = change.probeFails === true ? service.name : undefined;

        await page.getByRole('button', {name: 'Refresh states'}).click();
        await expect.poll(async () => stateOf(page, index)).toMatch(change.shows);
        await page.waitForTimeout(150);

        expect(await rowBoxes(page), `row ${index} ${JSON.stringify(change.to)}`).toEqual(
          before.map(({top, height, line}) => ({
            top: expect.closeTo(top, 0),
            height: expect.closeTo(height, 0),
            line: expect.closeTo(line, 0),
          })),
        );
      }
    }
  });
}

test.describe('a wide services panel', () => {
  test('stands the three icon buttons of the phone in a column of their own, always in the same places', async ({page}) => {
    await open(page, 900);

    const headers = await page.locator('mndw-table').evaluate((table) =>
      [...(table.shadowRoot?.querySelectorAll('[part~="header-cell"]') ?? [])].map((header) =>
        header.textContent?.trim()
      )
    );

    expect(headers).toEqual(['Service', 'State', 'Autostart', 'Actions']);

    const rows = await page.locator('mndw-table > [slot^="mc-"]:has(.actions)').evaluateAll((elements) =>
      elements.map((cell) => ({
        labels: [...cell.querySelectorAll('mndw-button')].map((button) => button.getAttribute('aria-label')),
        texts: [...cell.querySelectorAll('mndw-button')].map((button) => button.textContent?.trim()),
        lefts: [...cell.querySelectorAll('mndw-button')].map((button) => button.getBoundingClientRect().left),
        widths: [...cell.querySelectorAll('mndw-button')].map((button) => button.getBoundingClientRect().width),
      }))
    );

    expect(rows).toHaveLength(SERVICES.length);

    for (const row of rows) {
      expect(row.labels).toEqual(LABELS);
      expect(row.texts).toEqual(['', '', '']);
      expect(row.lefts).toEqual(rows[0]?.lefts);

      for (const [index, left] of row.lefts.entries()) {
        if (index > 0) {
          expect(left - (row.lefts[index - 1] ?? 0) - (row.widths[index - 1] ?? 0)).toBeCloseTo(BUTTON_GAP, 0);
        }
      }
    }
  });

  test('keeps the protected text in the state column, on a line of its own, and nothing in the actions column', async ({page}) => {
    await open(page, 900);

    expect(await page.locator('mndw-table > [slot^="mc-"] .actions .protected-label').count()).toBe(0);
    expect(await page.locator('mndw-table > [slot^="mc-"] .state-line .protected-label').count()).toBe(2);
  });

  // 640 px is 40 rem: the narrowest panel that still shows the table.
  for (const locale of ['en-US', 'ru-RU']) {
    test.describe(`in the narrowest panel, ${locale}`, () => {
      test.use({locale});

      test('wraps no state line, cuts no button and needs no sideways scroll', async ({page}) => {
        await open(page, 640);

        const table = await page.locator('mndw-table').evaluate((element) => {
          const viewport = element.shadowRoot?.querySelector('[part="viewport"]') as HTMLElement;

          return {scroll: viewport.scrollWidth, client: viewport.clientWidth};
        });

        expect(table.scroll).toBeLessThanOrEqual(table.client);

        // The PID of the first service has five digits, the most the column is made for.
        const lines = await page.locator('.state-line').evaluateAll((elements) =>
          elements.map((line) => ({
            height: line.getBoundingClientRect().height,
            protected: line.querySelector('.protected-label') !== null,
            clipped: line.scrollWidth > line.clientWidth,
          }))
        );

        for (const line of lines) {
          expect(line.clipped).toBe(false);
          expect(line.height).toBe(line.protected ? 2 * CAPTION + WRAP_GAP : CAPTION);
        }

        const buttons = await page.locator('.actions').evaluateAll((elements) =>
          elements.map((actions) => ({
            rows: new Set([...actions.querySelectorAll('mndw-button')].map((button) =>
              button.getBoundingClientRect().top
            ))
              .size,
            clipped: actions.scrollWidth > actions.clientWidth,
          }))
        );

        for (const actions of buttons) {
          expect(actions).toEqual({rows: 1, clipped: false});
        }
      });
    });
  }
});
