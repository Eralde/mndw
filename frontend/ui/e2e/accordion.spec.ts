import {type Page, expect, test} from '@playwright/test';

const FIXTURE = '/e2e/fixtures/accordion.html';

interface Focused {
  id: string | null;
  item: string | null;
  part: string | null;
  tag: string | null;
}

function focused(page: Page): Promise<Focused> {
  return page.evaluate(() => {
    let node: Element | null = document.activeElement instanceof Element ? document.activeElement : null;

    while (node?.shadowRoot?.activeElement instanceof Element) {
      node = node.shadowRoot.activeElement;
    }

    if (!node) {
      return {id: null, item: null, part: null, tag: null};
    }

    const root = node.getRootNode();
    const item = root instanceof ShadowRoot && root.host.localName === 'mndw-accordion-item' ? root.host.id : null;

    return {id: node.id === '' ? null : node.id, item, part: node.getAttribute('part'), tag: node.localName};
  });
}

interface Ring {
  offset: number;
  width: number;
  top: number;
  bottom: number;
  contentTop: number;
  contentBottom: number;
}

function ring(page: Page, itemId: string): Promise<Ring> {
  return page.evaluate(
    (id) => {
      const accordion = document.querySelector('#accordion');
      const item = document.querySelector(`#${id}`);
      const chevron = item?.shadowRoot?.querySelector('[part="chevron"]');

      if (!(accordion instanceof HTMLElement) || !(chevron instanceof HTMLElement)) {
        throw new Error(`missing accordion fixture nodes for #${id}`);
      }

      const style = getComputedStyle(chevron);
      const rect = chevron.getBoundingClientRect();
      const box = accordion.getBoundingClientRect();
      const accordionStyle = getComputedStyle(accordion);

      return {
        offset: Number.parseFloat(style.outlineOffset),
        width: Number.parseFloat(style.outlineWidth),
        top: rect.top,
        bottom: rect.bottom,
        contentTop: box.top + Number.parseFloat(accordionStyle.borderTopWidth),
        contentBottom: box.bottom - Number.parseFloat(accordionStyle.borderBottomWidth),
      };
    },
    itemId,
  );
}

test.beforeEach(async ({page}) => {
  await page.goto(FIXTURE);
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
});

test('keeps the focus ring inside the first and last item edges', async ({page}) => {
  await page.keyboard.press('Tab');

  expect(await focused(page)).toMatchObject({item: 'first', part: 'trigger'});

  const first = await ring(page, 'first');
  const firstRingTop = first.top - (first.width + first.offset);

  expect(first.width).toBeGreaterThan(0);
  expect(first.offset).toBe(1);
  expect(firstRingTop).toBeGreaterThanOrEqual(first.contentTop);

  await page.keyboard.press('Tab');

  expect(await focused(page)).toMatchObject({item: 'second', part: 'trigger'});

  const last = await ring(page, 'second');
  const lastRingBottom = last.bottom + (last.width + last.offset);

  expect(last.width).toBeGreaterThan(0);
  expect(last.offset).toBe(1);
  expect(lastRingBottom).toBeLessThanOrEqual(last.contentBottom);
});

test('toggles once per Enter and per Space, including held repeats', async ({page}) => {
  const item = page.locator('#first');
  const trigger = item.locator('[part="trigger"]');

  await trigger.focus();

  await page.keyboard.press('Enter');
  await expect(item).toHaveAttribute('open', '');
  await page.keyboard.press('Enter');
  await expect(item).not.toHaveAttribute('open', '');

  await page.keyboard.press(' ');
  await expect(item).toHaveAttribute('open', '');
  await page.keyboard.press(' ');
  await expect(item).not.toHaveAttribute('open', '');

  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');

  await expect(item).toHaveAttribute('open', '');
  await expect(trigger).toHaveAttribute('aria-expanded', 'true');
});

test('keeps a closed panel out of the Tab order', async ({page}) => {
  await page.keyboard.press('Tab');

  expect(await focused(page)).toMatchObject({item: 'first', part: 'trigger'});

  await page.keyboard.press('Tab');

  expect(await focused(page)).toMatchObject({item: 'second', part: 'trigger'});

  await page.keyboard.press('Shift+Tab');

  expect(await focused(page)).toMatchObject({item: 'first', part: 'trigger'});

  await page.keyboard.press('Enter');
  await expect(page.locator('#first')).toHaveAttribute('open', '');

  await page.keyboard.press('Tab');

  expect(await focused(page)).toMatchObject({id: 'closed-input'});
});
