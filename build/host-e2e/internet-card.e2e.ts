import {type Page, expect, test} from '@playwright/test';
import en from '../../plugins/builtin/internet-widget/i18n/en.json';

interface CardWindow extends Window {
  cardReady: boolean;
  renderCard: (options: {locale?: string; width?: number; status?: string; name?: string}) => void;
}

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface CardLayout {
  identity: Box;
  status: Box;
  name: Box & {lineHeight: number};
  card: {clientWidth: number; scrollWidth: number};
  nameBaseline: number;
  statusBaseline: number;
}

const STATUSES = Object.keys(en).filter((key) => key.startsWith('status.'))
  .map((key) => key.slice('status.'.length));
const ENOUGH_FOR_THE_NAME = 96;

test.beforeEach(async ({page}) => {
  await page.goto('/internet-card.html');
  await page.waitForFunction(() => (window as unknown as CardWindow).cardReady, null, {timeout: 60_000});
});

// What the card shows for one status, name, language and width of the tile (the `mndw-tile` container).
async function layoutOf(
  page: Page,
  options: {locale?: string; width: number; status?: string; name?: string},
): Promise<CardLayout> {
  // The switch and the buttons are custom elements that draw themselves a moment after they are inserted: the
  // widths are read after that.
  await page.evaluate(
    (input) => {
      (window as unknown as CardWindow).renderCard(input);

      return new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    },
    options,
  );

  return page.evaluate(() => {
    const box = (selector: string): Box => {
      const rect = (document.querySelector(selector) as HTMLElement).getBoundingClientRect();

      return {left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom};
    };
    // An empty inline-block rests on the baseline of its line; as the last item of a baseline row it does the same.
    const baseline = (selector: string): number => {
      const probe = document.createElement('i');

      probe.style.cssText = 'display: inline-block; width: 0; height: 0';

      (document.querySelector(selector) as HTMLElement).append(probe);

      const bottom = probe.getBoundingClientRect().bottom;

      probe.remove();

      return bottom;
    };
    const card = document.querySelector('.connection-card') as HTMLElement;
    const name = document.querySelector('.connection-card__name') as HTMLElement;

    return {
      identity: box('.connection-card__identity'),
      status: box('.connection-card__status'),
      name: {...box('.connection-card__name'), lineHeight: Number.parseFloat(getComputedStyle(name).lineHeight)},
      card: {clientWidth: card.clientWidth, scrollWidth: card.scrollWidth},
      nameBaseline: baseline('.connection-card__name'),
      statusBaseline: baseline('.connection-card__status'),
    };
  });
}

const isBeside = (layout: CardLayout): boolean => layout.status.left >= layout.identity.right - 0.5;
const isBelow = (layout: CardLayout): boolean => layout.status.top >= layout.identity.bottom - 0.5;

test('the name keeps room to be read, and the status stands beside it or under it, for every status and language', async ({page}) => {
  const failures: string[] = [];

  for (const locale of ['ru', 'en']) {
    for (const status of STATUSES) {
      for (const width of [360, 380, 400, 430, 480, 520]) {
        const layout = await layoutOf(page, {locale, width, status});
        const lines = Math.round((layout.name.bottom - layout.name.top) / layout.name.lineHeight);

        if (layout.identity.right - layout.identity.left < ENOUGH_FOR_THE_NAME - 0.5 || lines !== 1) {
          failures.push(
            `${locale} ${status} at ${width}: the name is ${
              Math.round(layout.identity.right - layout.identity.left)
            } px wide, ${lines} lines`,
          );
        } else if (!isBeside(layout) && !isBelow(layout)) {
          failures.push(`${locale} ${status} at ${width}: the status lies on the name`);
        }
      }
    }
  }

  expect(failures).toEqual([]);
});

test('puts a status that does not fit beside the name under it, and keeps a short one beside it on a usual tile', async ({page}) => {
  const long = await layoutOf(page, {locale: 'ru', width: 430, status: 'PING_CHECK_FAILURE'});
  const short = await layoutOf(page, {locale: 'ru', width: 430, status: 'CONNECTED'});
  const wide = await layoutOf(page, {locale: 'ru', width: 800, status: 'PING_CHECK_FAILURE'});

  expect(isBelow(long)).toBe(true);
  expect(isBeside(short)).toBe(true);
  expect(isBeside(wide)).toBe(true);
});

test('keeps the status under the name on a narrow tile, whatever its text', async ({page}) => {
  for (const status of ['DISABLED', 'CONNECTED', 'PING_CHECK_FAILURE']) {
    expect(isBelow(await layoutOf(page, {locale: 'ru', width: 343, status})), status).toBe(true);
  }
});

test('works for a long name with a long status', async ({page}) => {
  const name = 'Samsung-Galaxy-Wi-Fi-Provider-Long-Name';

  for (const width of [343, 380, 430, 480, 520, 800]) {
    const layout = await layoutOf(page, {locale: 'ru', width, status: 'PING_CHECK_FAILURE', name});

    expect(layout.identity.right - layout.identity.left, `${width}`).toBeGreaterThanOrEqual(ENOUGH_FOR_THE_NAME - 0.5);
    expect(isBeside(layout) || isBelow(layout), `${width}`).toBe(true);
    expect(layout.card.scrollWidth, `${width}`).toBeLessThanOrEqual(layout.card.clientWidth);
  }
});

test('stands the status on the baseline of the name when they share a line', async ({page}) => {
  const layout = await layoutOf(page, {locale: 'en', width: 800, status: 'DISABLED'});

  expect(isBeside(layout)).toBe(true);
  expect(Math.abs(layout.nameBaseline - layout.statusBaseline)).toBeLessThan(1);
});
