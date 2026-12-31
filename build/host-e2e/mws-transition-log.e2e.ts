/* eslint id-blacklist: 0 */
import {type Locator, type Page, expect, test} from '@playwright/test';

declare global {
  interface Window {
    mwsTransitionLogReady?: boolean;
    mwsTransitionLogPush?: (count?: number) => void;
  }
}

const open = async (page: Page, log = 80, lang = 'en'): Promise<void> => {
  await page.goto(`/mws-transition-log.html?mock=large&extenders=4&clients=5&log=${log}&lang=${lang}`);
  await page.waitForFunction(() => window.mwsTransitionLogReady === true);
  await page.locator('[data-action="toggle-filters"]').waitFor();
};

const entries = (page: Page): Locator => page.locator('mndw-scroll-area.entries');

const rowKeys = (page: Page): Promise<string[]> =>
  page.locator('mndw-table tr[part="row"]').evaluateAll((rows) =>
    rows.map((row) => row.getAttribute('data-row-key') ?? '')
  );

const box = async (locator: Locator): Promise<{x: number; y: number; width: number; height: number}> => {
  const rect = await locator.boundingBox();

  if (rect === null) {
    throw new Error('The element has no box');
  }

  return rect;
};

/** Where the row with this key stands, from the top edge of the entries. */
const offsetOf = (page: Page, key: string): Promise<number> =>
  page.evaluate(
    (rowKey) => {
      const area = document.querySelector('mndw-scroll-area.entries');
      const row = [...(area?.querySelector('mndw-table')?.shadowRoot?.querySelectorAll('tr[part="row"]') ?? [])]
        .find((candidate) => candidate.getAttribute('data-row-key') === rowKey);

      if (area === null || row === undefined) {
        throw new Error(`No row ${rowKey}`);
      }

      return row.getBoundingClientRect().top - area.getBoundingClientRect().top;
    },
    key,
  );

/** The first entry under the column headings, with the room between it and the top of the entries. */
const firstVisible = (page: Page): Promise<{key: string; offset: number}> =>
  page.evaluate(() => {
    const area = document.querySelector('mndw-scroll-area.entries');
    const table = area?.querySelector('mndw-table');
    const heading = table?.shadowRoot?.querySelector('thead')?.getBoundingClientRect().height ?? 0;

    if (area === null || area === undefined || table === null || table === undefined) {
      throw new Error('No entries');
    }

    const top = area.getBoundingClientRect().top;
    const row = [...(table.shadowRoot?.querySelectorAll('tr[part="row"]') ?? [])]
      .find((candidate) => candidate.getBoundingClientRect().bottom > top + heading);

    if (row === undefined) {
      throw new Error('No row in view');
    }

    return {key: row.getAttribute('data-row-key') ?? '', offset: row.getBoundingClientRect().top - top};
  });

/** Two frames: what the page does after a change has been drawn by then. */
const frames = (page: Page): Promise<void> =>
  page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );

const expectStill = async (page: Page, before: {key: string; offset: number}): Promise<void> => {
  const now = await firstVisible(page);

  expect(now.key).toBe(before.key);
  expect(now.offset).toBeCloseTo(before.offset, 0);
};

const contentArea = (page: Page): Promise<{scrollTop: number; scrollHeight: number; clientHeight: number}> =>
  page.locator('.mndw-app-shell__content').evaluate((element) => ({
    scrollTop: element.scrollTop,
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
  }));

test.describe('on a phone', () => {
  test.use({viewport: {width: 375, height: 667}, hasTouch: true, isMobile: true});

  test('only the entries scroll: the bar and the column headings stay', async ({page}) => {
    await open(page);

    const toggle = page.locator('[data-action="toggle-filters"]');
    const before = await box(toggle);

    await entries(page).evaluate((element) => {
      element.scrollTop = 600;
    });

    const list = await box(entries(page));
    const heading = await box(page.locator('mndw-table [part~="header-cell"]').first());
    const content = await contentArea(page);

    expect(await entries(page).evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    expect((await box(toggle)).y).toBe(before.y);
    expect(content.scrollTop).toBe(0);
    expect(content.scrollHeight).toBeLessThanOrEqual(content.clientHeight);
    expect(heading.y).toBeCloseTo(list.y, 0);
    expect(list.y + list.height).toBeLessThanOrEqual(667);
  });

  test('Show more is the last thing of the entries', async ({page}) => {
    await open(page, 250);
    await entries(page).evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });

    const list = await box(entries(page));
    const more = await box(page.locator('[data-action="show-more"]'));
    const lastRow = await box(page.locator('mndw-table tr[part="row"]').last());

    expect(more.y).toBeGreaterThanOrEqual(lastRow.y + lastRow.height);
    expect(more.y + more.height).toBeLessThanOrEqual(list.y + list.height);
  });
});

test.describe('on a low phone with the banner in Russian', () => {
  test.use({viewport: {width: 375, height: 550}, hasTouch: true, isMobile: true});

  test('the page does not scroll under the entries, and Show more is whole', async ({page}) => {
    await open(page, 250, 'ru');

    // The line "test data" belongs to the demo mode; a device does not show it.
    await page.addStyleTag({content: '.mock-badge { display: none; }'});
    await entries(page).evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });

    const content = await contentArea(page);
    const list = await box(entries(page));
    const more = await box(page.locator('[data-action="show-more"]'));

    expect(content.scrollHeight).toBeLessThanOrEqual(content.clientHeight);
    expect(list.y + list.height).toBeLessThanOrEqual(550);
    expect(more.y).toBeGreaterThanOrEqual(list.y);
    expect(more.y + more.height).toBeLessThanOrEqual(list.y + list.height);
  });
});

test.describe('on a phone, while new entries arrive', () => {
  test.use({viewport: {width: 375, height: 667}, hasTouch: true, isMobile: true});

  test('a new entry above the reader does not move the entry the reader looks at', async ({page}) => {
    await open(page);
    await entries(page).evaluate((element) => {
      element.scrollTop = 400;
    });

    const [, , , key = ''] = await rowKeys(page);
    const before = await offsetOf(page, key);

    await page.evaluate(() => window.mwsTransitionLogPush?.(1));
    await expect.poll(async () => (await rowKeys(page)).length).toBe(81);

    expect(await offsetOf(page, key)).toBeCloseTo(before, 0);
  });

  test('at the end of a full list the entry the reader looks at stays too', async ({page}) => {
    await open(page, 250);
    await entries(page).evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });

    const before = await firstVisible(page);

    await page.evaluate(() => window.mwsTransitionLogPush?.(1));
    await expect(page.locator('[data-role="count"]')).toHaveText('251 of 251');
    await frames(page);
    await expectStill(page, before);
    expect(await rowKeys(page)).toHaveLength(201);

    await page.evaluate(() => window.mwsTransitionLogPush?.(6));
    await expect(page.locator('[data-role="count"]')).toHaveText('257 of 257');
    await frames(page);
    await expectStill(page, before);
    expect(await rowKeys(page)).toHaveLength(207);
  });

  test('nothing moves under a finger, and the new entries come when it lifts', async ({page}) => {
    await open(page);

    const cdp = await page.context().newCDPSession(page);
    const list = await box(entries(page));
    const touch = (type: 'touchStart' | 'touchEnd'): Promise<unknown> =>
      cdp.send(
        'Input.dispatchTouchEvent',
        {
          type,
          touchPoints: type === 'touchEnd' ? [] : [{x: list.x + 100, y: list.y + 100}],
        },
      );

    await touch('touchStart');
    await page.evaluate(() => window.mwsTransitionLogPush?.(2));
    await expect(page.locator('[data-role="count"]')).toHaveText('82 of 82');
    expect(await rowKeys(page)).toHaveLength(80);

    await touch('touchEnd');
    await expect.poll(async () => (await rowKeys(page)).length).toBe(82);
  });
});

test.describe('on a phone, the filters', () => {
  test.use({viewport: {width: 375, height: 667}, hasTouch: true, isMobile: true});

  test('open in a window of their own, with the focus in it; Escape goes back to the button', async ({page}) => {
    await open(page, 60);

    const toggle = page.locator('[data-action="toggle-filters"]');
    const dialog = page.getByRole('dialog', {name: 'Filters'});

    await toggle.click();
    await expect(dialog).toBeVisible();
    expect(await page.locator('mws-transition-log-tab [data-filter]').count()).toBe(0);
    expect(await page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null)).toBe(true);

    const sheet = await box(dialog);

    expect(sheet.y).toBeGreaterThanOrEqual(0);
    expect(sheet.y + sheet.height).toBeLessThanOrEqual(667);

    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await expect(toggle).toBeFocused();
  });

  test('turning the phone wide closes the window and shows the same values in the page', async ({page}) => {
    await open(page, 60);
    await page.locator('[data-action="toggle-filters"]').click();
    await page.getByRole('dialog', {name: 'Filters'})
      .locator('[data-filter="client"] input')
      .fill('Paul');

    await page.setViewportSize({width: 1280, height: 800});

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.locator('mws-transition-log-tab [data-filter="client"] input')).toHaveValue('Paul');
  });
});

test.describe('on a phone on its side', () => {
  test.use({viewport: {width: 667, height: 331}, hasTouch: true, isMobile: true});

  test('the whole page scrolls, as on a wide screen', async ({page}) => {
    await open(page);

    const content = await contentArea(page);
    const list = await entries(page).evaluate((element) => ({scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight})
    );

    expect(content.scrollHeight).toBeGreaterThan(content.clientHeight);
    expect(list.scrollHeight).toBeLessThanOrEqual(list.clientHeight);
  });
});

test.describe('on a wide screen', () => {
  test.use({viewport: {width: 1280, height: 800}});

  test('the filters stay in the page, and no window opens', async ({page}) => {
    await open(page, 60);
    await page.locator('[data-action="toggle-filters"]').click();

    await expect(page.locator('mws-transition-log-tab [data-filter="client"]')).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    expect(await page.locator('mndw-scroll-area.entries').count()).toBe(0);
  });
});
