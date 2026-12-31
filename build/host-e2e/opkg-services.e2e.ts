import {type Page, type Route, expect, test} from '@playwright/test';

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

const TAP = 44;
const GAP = 8;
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

const open = async (page: Page, panelWidth: number, windowWidth = 1280): Promise<void> => {
  await page.setViewportSize({width: windowWidth, height: 900});
  await page.route('**/api/mgmt/service/**', answerService);
  await page.goto(`/opkg-services.html?width=${panelWidth}`);
  await page.locator('mndw-switch').first()
    .waitFor();
  await page.waitForTimeout(500);
};

/** The boxes of the controls of each service cell of the compact panel, in page coordinates. */
const cells = async (
  page: Page,
): Promise<Array<{buttons: Box[]; texts: string[]; track: Box; host: Box; line: Box; panel: Box}>> =>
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
          host: box(control.getBoundingClientRect()),
          line: box(range.getClientRects()[0]),
          panel: box((document.getElementById('panel') as HTMLElement).getBoundingClientRect()),
        };
      });
  });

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
          expect(button.left - (row.buttons[index - 1]?.right ?? 0)).toBeGreaterThanOrEqual(GAP - TOLERANCE);
        }
      }
    }
  });

  test('puts the switch before its text, as the window is wide, without overflow and 8 px under the buttons', async ({page}) => {
    await open(page, 360);

    for (const row of await cells(page)) {
      expect(row.track.left).toBeCloseTo(row.host.left, 0);
      expect(row.line.left).toBeGreaterThan(row.track.right);
      expect(row.host.right).toBeLessThanOrEqual(row.panel.right + TOLERANCE);
      expect(row.host.top - Math.max(...row.buttons.map((button) => button.bottom))).toBeGreaterThanOrEqual(
        GAP - TOLERANCE,
      );
    }

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
      .toBe(true);
  });
});

test.describe('a compact services panel in a phone window', () => {
  test('puts Autostart at the start of a row and its switch at the end', async ({page}) => {
    await open(page, 343, 375);

    for (const row of await cells(page)) {
      const center = (box: Box): number => (box.top + box.bottom) / 2;

      expect(row.track.right).toBeCloseTo(row.host.right, 0);
      expect(row.line.left).toBeLessThan(row.track.left);
      expect(row.host.right - row.host.left).toBeGreaterThan(300);
      expect(Math.abs(center(row.track) - center(row.line))).toBeLessThanOrEqual(TOLERANCE);
      expect(row.host.bottom - row.host.top).toBeGreaterThanOrEqual(TAP - TOLERANCE);
      expect(row.host.right).toBeLessThanOrEqual(row.panel.right + TOLERANCE);
      expect(row.host.top - Math.max(...row.buttons.map((button) => button.bottom))).toBeGreaterThanOrEqual(
        GAP - TOLERANCE,
      );
    }

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
      .toBe(true);
  });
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
