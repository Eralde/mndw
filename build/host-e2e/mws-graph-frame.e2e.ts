import {type Page, expect, test} from '@playwright/test';

type Rgb = [number, number, number];

const THEMES = ['light', 'dark'] as const;

const open = async (page: Page, theme: string, scale = 1): Promise<void> => {
  await page.goto(`/mws-graph-frame.html?theme=${theme}&scale=${scale}`);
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

      for (const line of ['text.name', 'text.status-line']) {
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

for (const theme of THEMES) {
  test.describe(`the text of a node block, ${theme}`, () => {
    test('uses two fonts: the name, and every other line in one size and one gray', async ({page}) => {
      await open(page, theme);

      const fonts = await page.evaluate(() => {
        const read = (selector: string): string[] =>
          [...document.querySelectorAll(`g.node ${selector}`)].map((element) => {
            const style = getComputedStyle(element);

            return `${style.fontSize} ${style.fontWeight} ${style.fontFamily}`;
          });

        return {
          name: read('text.name'),
          lines: read('text.status-line, text.load-line, text.controller-badge'),
        };
      });

      expect(new Set(fonts.name)).toEqual(new Set([expect.stringMatching(/^14px 600 /)]));
      expect(new Set(fonts.lines)).toEqual(new Set([expect.stringMatching(/^12px 400 /)]));
      expect(new Set([...fonts.name, ...fonts.lines].map((font) => font.replace(/^\S+ \S+ /, ''))).size).toBe(1);

      const subtle = await resolved(page, {token: '--mndw-text-subtle'});
      const online = part('online', 'text.status-line');

      expect(near(await resolved(page, {selector: online, property: 'fill'}), subtle)).toBe(true);
      expect(near(await resolved(page, {selector: part('online', 'text.load-line'), property: 'fill'}), subtle))
        .toBe(true);
    });

    for (const scale of [1, 1.25, 1.5, 2]) {
      test(`keeps the short load line whole inside the block at ${scale * 100} % text`, async ({page}) => {
        await open(page, theme, scale);

        const free = await page.evaluate(() => {
          const line = document.querySelector('g.node[data-case="online"] text.load-line') as SVGTextContentElement;
          const body = (line.closest('g.node')?.querySelector('rect.node-body') as SVGGraphicsElement).getBBox();
          const start = (line as unknown as SVGGraphicsElement).getBBox().x;

          // The longest short lines of the two languages, with the room left up to the inset of the block, 12 px.
          return ['2,4 ГГц: 100%', '2.4 GHz: 100%', '2,4 ГГц: 86%'].map((text) => {
            line.textContent = text;

            return {text, free: body.x + body.width - 12 - start - line.getComputedTextLength()};
          });
        });

        for (const {text, free: room} of free) {
          expect(room, text).toBeGreaterThanOrEqual(0);
        }
      });
    }

    for (const scale of [1, 2]) {
      test(`keeps the lines and the marks apart and inside the block at ${scale * 100} % text`, async ({page}) => {
        await open(page, theme, scale);

        const layout = await page.evaluate(() =>
          [...document.querySelectorAll('g.node')].map((node) => {
            const box = (element: Element): {top: number; bottom: number} => {
              const {y, height} = (element as SVGGraphicsElement).getBBox();

              return {top: y, bottom: y + height};
            };
            const body = node.querySelector('rect.node-body');

            return {
              id: node.getAttribute('data-case'),
              height: Number(body?.getAttribute('height')),
              lines: [...node.querySelectorAll('text.name, text.status-line, text.load-line')].map(box),
              icon: box(node.querySelector('svg.node-icon') as Element),
            };
          })
        );

        for (const block of layout) {
          expect(block.lines[0]?.top, block.id ?? '').toBeGreaterThanOrEqual(0);
          expect(block.lines.at(-1)?.bottom, block.id ?? '').toBeLessThanOrEqual(block.height);
          expect(block.icon.bottom, block.id ?? '').toBeLessThanOrEqual(block.height);

          block.lines.slice(1).forEach((line, index) => {
            expect(line.top, `${block.id} line ${index + 1}`).toBeGreaterThanOrEqual(block.lines[index]?.bottom ?? 0);
          });
        }
      });
    }
  });
}
