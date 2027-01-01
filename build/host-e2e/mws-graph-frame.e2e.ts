import {type Page, expect, test} from '@playwright/test';

type Rgb = [number, number, number];

const THEMES = ['light', 'dark'] as const;

const open = async (page: Page, theme: string): Promise<void> => {
  await page.goto(`/mws-graph-frame.html?theme=${theme}`);
  await page.locator('g.node[data-case="offline"]').waitFor();
};

// The colors of the page as the browser resolves them: a token by its name, a property of a node part by selector.
const resolved = (page: Page, read: {token: string} | {selector: string; property: string}): Promise<Rgb> =>
  page.evaluate(
    (what) => {
      const parse = (value: string): Rgb => {
        const numbers = value.match(/[\d.]+/g)?.map(Number) ?? [];

        if (value.startsWith('color(srgb')) {
          return [numbers[0] * 255, numbers[1] * 255, numbers[2] * 255];
        }

        if (value.startsWith('rgb')) {
          return [numbers[0], numbers[1], numbers[2]];
        }

        throw new Error(`Unexpected color ${value}`);
      };

      if ('token' in what) {
        const probe = document.createElement('span');

        probe.style.color = `var(${what.token})`;

        document.body.append(probe);

        const value = getComputedStyle(probe).color;

        probe.remove();

        return parse(value);
      }

      const element = document.querySelector(what.selector);

      if (element === null) {
        throw new Error(`No ${what.selector}`);
      }

      return parse(getComputedStyle(element).getPropertyValue(what.property));
    },
    read,
  );

const luminance = ([red, green, blue]: Rgb): number => {
  const channel = (value: number): number => {
    const unit = value / 255;

    return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
  };

  return 0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
};

const contrast = (first: Rgb, second: Rgb): number => {
  const [high, low] = [luminance(first), luminance(second)].sort((a, b) => b - a);

  return (high + 0.05) / (low + 0.05);
};

const near = (first: Rgb, second: Rgb): boolean => first.every((value, index) => Math.abs(value - second[index]) < 1.5);

const part = (id: string, selector: string): string => `g.node[data-case="${id}"] ${selector}`;

for (const theme of THEMES) {
  test.describe(`the frame of an offline node, ${theme}`, () => {
    test('is dashed and gray, not red, and keeps 3:1 against the page and the fill', async ({page}) => {
      await open(page, theme);

      const frame = await resolved(page, {selector: part('offline', 'rect.node-body'), property: 'stroke'});
      const fill = await resolved(page, {selector: part('offline', 'rect.node-body'), property: 'fill'});
      const background = await resolved(page, {token: '--mndw-bg'});
      const dash = await page.locator(part('offline', 'rect.node-body')).evaluate((element) =>
        getComputedStyle(element).strokeDasharray
      );

      expect(dash).not.toBe('none');
      expect(Math.max(...frame) - Math.min(...frame)).toBeLessThan(24);
      expect(contrast(frame, background)).toBeGreaterThanOrEqual(3);
      expect(contrast(frame, fill)).toBeGreaterThanOrEqual(3);
    });

    test('leaves the frame of an online node as it was: solid, in the border color', async ({page}) => {
      await open(page, theme);

      const frame = await resolved(page, {selector: part('online', 'rect.node-body'), property: 'stroke'});
      const border = await resolved(page, {token: '--mndw-border'});
      const dash = await page.locator(part('online', 'rect.node-body')).evaluate((element) =>
        getComputedStyle(element).strokeDasharray
      );

      expect(dash).toBe('none');
      expect(near(frame, border)).toBe(true);
    });

    test('keeps the text above 4.5:1 on the fill', async ({page}) => {
      await open(page, theme);

      const fill = await resolved(page, {selector: part('offline', 'rect.node-body'), property: 'fill'});

      for (const line of ['text.name', 'text.model', 'text.status-line']) {
        const text = await resolved(page, {selector: part('offline', line), property: 'fill'});

        expect(contrast(text, fill), line).toBeGreaterThanOrEqual(4.5);
      }
    });

    test('does not make the marks in its corner paler', async ({page}) => {
      await open(page, theme);

      const warning = await resolved(page, {token: '--mndw-warning'});
      const icon = await resolved(page, {selector: part('offline', 'svg.node-icon'), property: 'color'});
      const opacities = await page.locator(part('offline', 'svg.node-icon')).evaluate((element) => {
        const values: string[] = [];

        for (let current: Element | null = element; current !== null; current = current.parentElement) {
          values.push(getComputedStyle(current).opacity);
        }

        return values;
      });

      expect(near(icon, warning)).toBe(true);
      expect(new Set(opacities)).toEqual(new Set(['1']));
    });

    test('is selected and on the path like any other node: in the accent, not in a gray of its own', async ({page}) => {
      await open(page, theme);

      const accent = await resolved(page, {token: '--mndw-accent'});
      const ring = await resolved(
        page,
        {selector: part('offline-selected', 'rect.selection-ring'), property: 'stroke'},
      );
      const path = await resolved(page, {selector: part('offline-on-path', 'rect.node-body'), property: 'stroke'});

      expect(near(ring, accent)).toBe(true);
      expect(near(path, accent)).toBe(true);
    });
  });
}
