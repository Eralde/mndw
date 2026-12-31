import {type Page, expect, test} from '@playwright/test';

test.beforeEach(async ({page}) => {
  await page.goto('/e2e/fixtures/typography.html');
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
});

test('sets the 14 px body role on component hosts', async ({page}) => {
  const fontSize = await page.locator('#emphasis-checkbox').evaluate((element) => getComputedStyle(element).fontSize);

  expect(fontSize).toBe('14px');
});

test('keeps surrounding weight and style on a checkbox label', async ({page}) => {
  const label = await page.locator('#emphasis-checkbox').evaluate((element) => {
    const part = element.shadowRoot?.querySelector('[part="label"]');

    if (!part) {
      throw new Error('checkbox label part missing');
    }

    const style = getComputedStyle(part);

    return {fontWeight: style.fontWeight, fontStyle: style.fontStyle};
  });

  expect(label).toEqual({fontWeight: '600', fontStyle: 'italic'});
});

test('keeps surrounding tabular figures in an input', async ({page}) => {
  const numerals = await page.locator('#numerals-input').evaluate((element) => {
    const input = element.shadowRoot?.querySelector('input');

    if (!input) {
      throw new Error('inner input missing');
    }

    return getComputedStyle(input).fontVariantNumeric;
  });

  expect(numerals).toBe('tabular-nums');
});

const TEXT_FIELDS = [
  'field-md',
  'field-sm',
  'field-number',
  'field-password',
  'field-affixes',
  'field-textarea',
  'field-textarea-sm',
] as const;

interface FieldText {
  fontSize: number;
  lineHeight: number;
  fieldHeight: number;
  minHeight: number;
}

const readFieldText = async (page: Page, id: string): Promise<FieldText> => {
  return page.locator(`#${id}`).evaluate((host) => {
    const inner = host.shadowRoot?.querySelector('input, textarea');
    const field = host.shadowRoot?.querySelector('[part="field"]');

    if (!inner || !field) {
      throw new Error('field parts missing');
    }

    const style = getComputedStyle(inner);

    return {
      fontSize: Number.parseFloat(style.fontSize),
      lineHeight: Number.parseFloat(style.lineHeight),
      fieldHeight: field.getBoundingClientRect().height,
      minHeight: Number.parseFloat(getComputedStyle(field).minHeight),
    };
  });
};

test.describe('text fields with a mouse', () => {
  for (const id of TEXT_FIELDS) {
    test(`${id} keeps the 14 px body text`, async ({page}) => {
      expect((await readFieldText(page, id)).fontSize).toBe(14);
    });
  }
});

// iOS Safari zooms the page in when a field with text below 16 px takes focus.
test.describe('text fields on a touch screen', () => {
  test.use({hasTouch: true});

  for (const id of TEXT_FIELDS) {
    test(`${id} has text of 16 px`, async ({page}) => {
      expect((await readFieldText(page, id)).fontSize).toBe(16);
    });

    test(`${id} keeps its line height, so its height does not grow`, async ({page}) => {
      const text = await readFieldText(page, id);

      expect(text.lineHeight).toBe(20);

      // An input is as high as the control token; a textarea is its rows of lines plus padding and border.
      if (id.startsWith('field-textarea')) {
        const padding = id === 'field-textarea-sm' ? 4 + 4 : 8 + 8;

        expect(text.fieldHeight).toBe(2 * 20 + padding + 2);
      } else {
        expect(text.fieldHeight).toBe(text.minHeight);
      }
    });
  }

  for (const id of ['field-large', 'field-textarea-large']) {
    test(`${id} follows larger text around it`, async ({page}) => {
      expect((await readFieldText(page, id)).fontSize).toBe(24);
    });
  }

  test('the prefix, the suffix and the reveal button stay centered with the text', async ({page}) => {
    const centers = await page.locator('#field-affixes').evaluate((host) => {
      const input = host.shadowRoot?.querySelector('input')?.getBoundingClientRect();
      const prefix = host.querySelector('[slot="prefix"]')?.getBoundingClientRect();
      const suffix = host.querySelector('[slot="suffix"]')?.getBoundingClientRect();

      if (!input || !prefix || !suffix) {
        throw new Error('field parts missing');
      }

      return [input, prefix, suffix].map((box) => box.top + box.height / 2);
    });
    const toggle = await page.locator('#field-password').evaluate((host) => {
      const input = host.shadowRoot?.querySelector('input')?.getBoundingClientRect();
      const button = host.shadowRoot?.querySelector('[part="password-toggle"]')?.getBoundingClientRect();

      if (!input || !button) {
        throw new Error('field parts missing');
      }

      return [input, button].map((box) => box.top + box.height / 2);
    });

    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(0.5);
    expect(Math.max(...toggle) - Math.min(...toggle)).toBeLessThanOrEqual(0.5);
  });
});
