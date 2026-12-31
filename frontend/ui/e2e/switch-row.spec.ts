import {type Page, expect, test} from '@playwright/test';

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

const SPACE_2 = 8;
const TAP_HEIGHT = 44;
const TOLERANCE = 0.75;
/** What the leading of a line adds to the gap between its text and the next box. */
const CLOSE = 6;

async function open(page: Page, width: number): Promise<void> {
  await page.setViewportSize({width, height: 900});
  await page.goto('/e2e/fixtures/switch-row.html');
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
  await page.evaluate(() => document.documentElement.setAttribute('data-mndw-density', 'touch'));
}

/** The boxes of a switch, of its track and of the first line of its text, all in page coordinates. */
async function measure(page: Page, selector: string): Promise<{host: Box; track: Box; line: Box | null}> {
  return page.evaluate(
    (query) => {
      const host = document.querySelector<HTMLElement>(query);
      const track = host?.shadowRoot?.querySelector<HTMLElement>('[part=track]');

      if (!host || !track) {
        throw new Error(`no switch for ${query}`);
      }

      const box = (rect: DOMRect): Box => ({
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      });
      const range = document.createRange();

      range.selectNodeContents(host);

      const line = [...range.getClientRects()].find((rect) => rect.width > 0 && rect.height > 0);

      return {host: box(host.getBoundingClientRect()), track: box(track.getBoundingClientRect()),
        line: line ? box(line) : null};
    },
    selector,
  );
}

async function boxOf(page: Page, selector: string): Promise<Box> {
  return page.evaluate(
    (query) => {
      const rect = document.querySelector(query)?.getBoundingClientRect();

      if (!rect) {
        throw new Error(`nothing for ${query}`);
      }

      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        width: rect.width,
        height: rect.height,
      };
    },
    selector,
  );
}

const center = (box: Box): number => (box.top + box.bottom) / 2;

for (const width of [320, 375, 480]) {
  test.describe(`a narrow screen, ${width} px`, () => {
    test.beforeEach(async ({page}) => open(page, width));

    for (const id of ['plain', 'long', 'word', 'small', 'noted', 'inflex', 'parent', 'child']) {
      test(`${id}: the text at the start, the track at the end of the row`, async ({page}) => {
        const {host, track, line} = await measure(page, `#${id}`);
        const column = await boxOf(page, '#column');

        expect(line).not.toBeNull();
        expect(track.right).toBeCloseTo(host.right, 0);
        expect(line?.left).toBeLessThan(track.left);
        expect(host.right).toBeLessThanOrEqual(column.right + TOLERANCE);

        if (id !== 'child') {
          expect(host.width).toBeCloseTo(column.width, 0);
        }
      });
    }

    test('the track is level with the first line of the text', async ({page}) => {
      for (const id of ['plain', 'long', 'word']) {
        const {track, line} = await measure(page, `#${id}`);

        expect(Math.abs(center(track) - center(line as Box)), id).toBeLessThanOrEqual(TOLERANCE);
      }
    });

    test('a row of one line is a tap height high, and rows keep a gap between tap areas', async ({page}) => {
      const plain = await measure(page, '#plain');
      const bare = await measure(page, '#bare');
      const next = await measure(page, '#plain-default');

      expect(plain.host.height).toBeGreaterThanOrEqual(TAP_HEIGHT - TOLERANCE);
      expect(bare.host.height).toBeGreaterThanOrEqual(TAP_HEIGHT - TOLERANCE);
      expect(next.host.top - plain.host.bottom).toBeGreaterThanOrEqual(SPACE_2 - TOLERANCE);
    });

    test('a long word breaks inside the row', async ({page}) => {
      const {host, line} = await measure(page, '#word');

      expect(line?.right).toBeLessThanOrEqual(host.right);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
        .toBe(true);
    });
  });

  test.describe(`a narrow screen with text under the row, ${width} px`, () => {
    test.beforeEach(async ({page}) => open(page, width));

    test('text under the row ends before the track column', async ({page}) => {
      const note = await boxOf(page, '#note');
      const noted = await measure(page, '#noted');
      const hinted = await measure(page, '#hinted-switch');
      const hint = await boxOf(page, '#hinted .mndw-field__hint');
      const errored = await measure(page, '#errored-switch');
      const error = await boxOf(page, '#errored .mndw-field__error');

      expect(note.right).toBeLessThanOrEqual(noted.track.left - SPACE_2 + TOLERANCE);
      expect(hint.right).toBeLessThanOrEqual(hinted.track.left - SPACE_2 + TOLERANCE);
      expect(error.right).toBeLessThanOrEqual(errored.track.left - SPACE_2 + TOLERANCE);
      expect(hint.left).toBeCloseTo(hinted.host.left, 0);

      // The text stands close under the row: the gap is the gap of the page, not the tap height added.
      expect(note.top - (noted.line?.bottom ?? 0)).toBeLessThanOrEqual(SPACE_2 + CLOSE);
      expect(hint.top - (hinted.line?.bottom ?? 0)).toBeLessThanOrEqual(SPACE_2 + CLOSE);
    });

    test('a field with a label: the label at the start and the track at the end of one row', async ({page}) => {
      const field = await boxOf(page, '#labeled');
      const label = await boxOf(page, '#labeled .mndw-field__label');
      const {track} = await measure(page, '#labeled-switch');
      const hint = await boxOf(page, '#labeled .mndw-field__hint');

      const line = await page.evaluate(() => {
        const range = document.createRange();

        range.selectNodeContents(document.querySelector('#labeled .mndw-field__label') as Node);

        const rect = range.getClientRects()[0];

        return {top: rect.top, bottom: rect.bottom};
      });

      const labeledSwitch = await measure(page, '#labeled-switch');

      expect(labeledSwitch.host.left).toBeGreaterThanOrEqual(label.right - TOLERANCE);
      expect(label.left).toBeCloseTo(field.left, 0);
      expect(track.right).toBeCloseTo(field.right, 0);
      expect(Math.abs(center(track) - center(line as Box))).toBeLessThanOrEqual(TOLERANCE);
      expect(hint.top).toBeGreaterThanOrEqual(label.bottom - TOLERANCE);
      expect(hint.right).toBeLessThanOrEqual(track.left - SPACE_2 + TOLERANCE);
    });
  });

  test.describe(`a narrow screen, pressing and sizes, ${width} px`, () => {
    test.beforeEach(async ({page}) => open(page, width));

    test('with a mouse, where the tap height is zero, the track is still level with the first line of the label', async ({page}) => {
      await page.evaluate(() => document.documentElement.setAttribute('data-mndw-density', 'compact'));

      const {track} = await measure(page, '#labeled-switch');
      const line = await page.evaluate(() => {
        const range = document.createRange();

        range.selectNodeContents(document.querySelector('#labeled .mndw-field__label') as Node);

        const rect = range.getClientRects()[0];

        return {top: rect.top, bottom: rect.bottom};
      });

      expect(Math.abs(center(track) - center(line as Box))).toBeLessThanOrEqual(TOLERANCE);
    });

    test('a press on the text and on the empty part of the row flips the switch', async ({page}) => {
      const plain = page.locator('#plain');
      const {host, line} = await measure(page, '#plain');

      await page.mouse.click((line?.left ?? 0) + 2, center(host));
      await expect(plain).toHaveJSProperty('checked', true);

      await page.mouse.click(host.left + host.width / 2, center(host));
      await expect(plain).toHaveJSProperty('checked', false);
    });

    test('text of twice the size stays inside the screen', async ({page}) => {
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });

      const word = await measure(page, '#word');
      const long = await measure(page, '#long');

      expect(word.host.right).toBeLessThanOrEqual(width + TOLERANCE);
      expect(long.host.right).toBeLessThanOrEqual(width + TOLERANCE);
      expect(word.track.right).toBeCloseTo(word.host.right, 0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth))
        .toBe(true);
    });
  });
}

/** Where a row's parts stand inside it: the row itself, its switch, the track, and the label and hint of a field. */
async function layoutOf(page: Page, id: string): Promise<Record<string, number[] | null>> {
  return page.evaluate(
    (query) => {
      const root = document.querySelector<HTMLElement>(query);
      const origin = root?.getBoundingClientRect();

      if (!root || !origin) {
        throw new Error(`nothing for ${query}`);
      }

      const rectOf = (node: Element | null | undefined): number[] | null => {
        const rect = node?.getBoundingClientRect();

        return rect && rect.width + rect.height > 0
          ? [rect.left - origin.left, rect.top - origin.top, rect.width, rect.height].map(Math.round)
          : null;
      };
      const control = root.localName === 'mndw-switch' ? root : root.querySelector('mndw-switch');

      return {
        root: [Math.round(origin.width), Math.round(origin.height)],
        control: rectOf(control),
        track: rectOf(control?.shadowRoot?.querySelector('[part=track]')),
        label: rectOf(root.querySelector('.mndw-field__label')),
        hint: rectOf(root.querySelector('.mndw-field__hint')),
      };
    },
    `#${id}`,
  );
}

for (const width of [481, 1280]) {
  test.describe(`a wide screen, ${width} px`, () => {
    test.beforeEach(async ({page}) => open(page, width));

    for (
      const [row, plain] of [
        ['plain', 'plain-default'],
        ['long', 'long-default'],
        ['inflex', 'inflex-default'],
        ['hinted', 'hinted-default'],
        ['labeled', 'labeled-default'],
      ]
    ) {
      test(`${row} stands as the default switch does`, async ({page}) => {
        expect(await layoutOf(page, row)).toEqual(await layoutOf(page, plain));
      });
    }
  });
}
