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

const SERVICES = [
  {name: 'S50dropbear', label: 'dropbear', state: 'running', pid: 412},
  {name: 'S80lighttpd', label: 'lighttpd', state: 'stopped'},
  {name: 'K20transmission', label: 'transmission', state: 'unknown'},
  {name: 'S10firewall', label: 'firewall', state: 'running', protected: true},
].map((service) => ({
  enabledAtBoot: service.name.startsWith('S'),
  autostartPinned: false,
  protected: false,
  ...service,
}));

const answerService = async (route: Route): Promise<void> => {
  const url = new URL(route.request().url());
  const name = url.searchParams.get('name');
  const body = url.pathname.endsWith('/list')
    ? {services: SERVICES}
    : {service: SERVICES.find((service) => service.name === name)};

  await route.fulfill({status: 200, contentType: 'application/json', body: JSON.stringify(body)});
};

const open = async (page: Page, panelWidth: number, windowWidth = 1280, text = ''): Promise<void> => {
  await page.setViewportSize({width: windowWidth, height: 900});
  await page.route('**/api/mgmt/service/**', answerService);
  await page.goto(`/opkg-services.html?width=${panelWidth}&text=${text}`);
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

test.describe('a wide services panel', () => {
  test('keeps the table with its columns and the text buttons', async ({page}) => {
    await open(page, 900);

    const headers = await page.locator('mndw-table').evaluate((table) =>
      [...(table.shadowRoot?.querySelectorAll('[part~="header-cell"]') ?? [])].map((header) =>
        header.textContent?.trim()
      )
    );

    expect(headers).toEqual(['Service', 'State', 'Autostart', 'Actions']);
    expect(await page.locator('mndw-table > [slot^="mc-"] mndw-icon').count()).toBe(0);
    expect(
      await page.locator('mndw-table > [slot^="mc-"] mndw-button').first()
        .textContent(),
    ).toMatch(/\w/u);
  });
});
