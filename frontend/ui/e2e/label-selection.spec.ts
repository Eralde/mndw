import {type Page, expect, test} from '@playwright/test';

const FIXTURE = '/e2e/fixtures/label-selection.html';

interface ControlCase {
  name: string;
  /** The element that reports `change`. */
  control: string;
  /** The element that holds the label text and `aria-checked`. */
  item: string;
  disabledItem: string;
  /** The part with no text that belongs to `item`. */
  itemPart: string;
  /** A part with no text, and what a click on it leaves behind after the click on the label. */
  part: string;
  afterPart: {checked: string; changes: string};
  /** What a double click on the label leaves behind: a switch and a checkbox flip twice, a radio stays chosen. */
  afterDouble: {checked: string; changes: string};
}

const CASES: ControlCase[] = [
  {
    name: 'switch',
    control: '#switch',
    item: '#switch',
    disabledItem: '#switch-disabled',
    itemPart: '#switch [part="track"]',
    part: '#switch [part="track"]',
    afterPart: {checked: 'false', changes: '2'},
    afterDouble: {checked: 'false', changes: '2'},
  },
  {
    name: 'checkbox',
    control: '#checkbox',
    item: '#checkbox',
    disabledItem: '#checkbox-disabled',
    itemPart: '#checkbox [part="box"]',
    part: '#checkbox [part="box"]',
    afterPart: {checked: 'false', changes: '2'},
    afterDouble: {checked: 'false', changes: '2'},
  },
  {
    name: 'radio',
    control: '#radios',
    item: '#radio-b',
    disabledItem: '#radio-disabled-b',
    itemPart: '#radio-b [part="circle"]',
    // The first radio is chosen from the start, so the click on its circle moves the choice back to it.
    part: '#radio-a [part="circle"]',
    afterPart: {checked: 'false', changes: '2'},
    afterDouble: {checked: 'true', changes: '1'},
  },
];

async function open(page: Page): Promise<void> {
  await page.goto(FIXTURE);
  await page.waitForSelector('html[data-ready="true"]');
}

/** The box of the label text of `item`, which is the first text node inside it. */
async function labelBox(page: Page, item: string): Promise<{left: number; top: number; width: number; height: number}> {
  return page.locator(item).evaluate((element) => {
    const range = document.createRange();

    range.selectNodeContents(element.firstChild as Node);

    const {left, top, width, height} = range.getBoundingClientRect();

    return {left, top, width, height};
  });
}

async function dragOverLabel(page: Page, item: string): Promise<void> {
  const box = await labelBox(page, item);
  const middle = box.top + box.height / 2;

  await page.mouse.move(box.left + 1, middle);
  await page.mouse.down();
  await page.mouse.move(box.left + box.width * 0.6, middle, {steps: 8});
  await page.mouse.up();
}

async function selectedText(page: Page): Promise<string> {
  return page.evaluate(() => window.getSelection()?.toString() ?? '');
}

async function changes(page: Page, control: string): Promise<string | null> {
  return page.locator(control).getAttribute('data-changes');
}

for (const control of CASES) {
  test.describe(control.name, () => {
    test('a drag over the label selects its text and changes nothing', async ({page}) => {
      await open(page);

      const labelText = (await page.locator(control.item).textContent())?.trim() ?? '';

      await dragOverLabel(page, control.item);

      const selected = (await selectedText(page)).trim();

      expect(selected).not.toBe('');
      expect(labelText).toContain(selected);
      expect(selected.length).toBeLessThan(labelText.length);
      await expect(page.locator(control.item)).toHaveAttribute('aria-checked', 'false');
      expect(await changes(page, control.control)).toBe('0');
    });

    test('a click on the part without text changes it while the label is still selected by a drag', async ({page}) => {
      await open(page);
      await dragOverLabel(page, control.item);

      expect((await selectedText(page)).trim()).not.toBe('');

      await page.locator(control.itemPart).click();

      await expect(page.locator(control.item)).toHaveAttribute('aria-checked', 'true');
      expect(await changes(page, control.control)).toBe('1');
    });

    test('the label of a disabled control can be selected too', async ({page}) => {
      await open(page);
      await dragOverLabel(page, control.disabledItem);

      expect((await selectedText(page)).trim()).not.toBe('');
      await expect(page.locator(control.disabledItem)).toHaveAttribute('aria-checked', 'false');
    });

    test('a click changes it, also while other text of the page is selected', async ({page}) => {
      await open(page);
      await page.evaluate(() => {
        const range = document.createRange();

        range.selectNodeContents(document.getElementById('other') as Node);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
      });

      const box = await labelBox(page, control.item);

      await page.mouse.click(box.left + box.width / 2, box.top + box.height / 2);

      await expect(page.locator(control.item)).toHaveAttribute('aria-checked', 'true');
      expect(await changes(page, control.control)).toBe('1');

      await page.locator(control.part).click();

      await expect(page.locator(control.item)).toHaveAttribute('aria-checked', control.afterPart.checked);
      expect(await changes(page, control.control)).toBe(control.afterPart.changes);
    });

    test('a double click changes it as it did before', async ({page}) => {
      await open(page);

      const box = await labelBox(page, control.item);

      await page.mouse.dblclick(box.left + box.width / 2, box.top + box.height / 2);

      await expect(page.locator(control.item)).toHaveAttribute('aria-checked', control.afterDouble.checked);
      expect(await changes(page, control.control)).toBe(control.afterDouble.changes);
    });

    test('keeps the pointer cursor on the label and no selection on the part without text', async ({page}) => {
      await open(page);

      const host = await page.locator(control.item).evaluate((element) => {
        const style = getComputedStyle(element);

        return {cursor: style.cursor, userSelect: style.userSelect};
      });
      const partSelect = await page.locator(control.part).evaluate((element) => getComputedStyle(element).userSelect);

      expect(host.cursor).toBe('pointer');
      expect(host.userSelect).not.toBe('none');
      expect(partSelect).toBe('none');
    });
  });
}
