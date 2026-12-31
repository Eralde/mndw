/* eslint id-blacklist: 0 */
import {type Page, type Route, expect, test} from '@playwright/test';
import {mkdirSync} from 'node:fs';
import path from 'node:path';

declare global {
  interface Window {
    iconFixture: {signIn: () => void; openDrawer: () => void};
    cspViolations: string[];
  }
}

const GLYPHS: Record<string, string> = {
  alpha: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  beta: '<circle cx="12" cy="12" r="8"/><path d="M12 4v16M4 12h16"/>',
  gamma: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12l3 3 5-6"/>',
};
const svgOf = (name: string): string => {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2">${
    GLYPHS[name] ?? ''
  }</svg>`;
};
// What a plugin file may answer: a good drawing, or something the host's check refuses.
const BROKEN = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><script>alert(1)</script></svg>';
// The device's policy for the page: the enforced part and the report-only part of the 0.9 policy.
const ENFORCED = 'object-src \'none\'; base-uri \'none\'; form-action \'self\'; worker-src \'self\' blob:';
const REPORT_ONLY = 'connect-src \'self\' ws://127.0.0.1:4175; img-src \'self\' data: blob:; font-src \'self\' data:; '
  + 'media-src \'self\' data: blob:; style-src \'self\' \'unsafe-inline\'; frame-src \'self\'';
const SHOTS = process.env.MNDW_SHOTS;

interface Served {
  urls: string[];
}

const serveIcons = async (page: Page, delayMs = 0): Promise<Served> => {
  const served: Served = {urls: []};

  await page.route(
    /\/plugins\/[^/]+\/assets\/icon\.svg/u,
    async (route: Route) => {
      const url = new URL(route.request().url());
      const name = url.pathname.split('/')[2] ?? '';

      served.urls.push(`${url.pathname}${url.search}`);

      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }

      await route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: name === 'epsilon' ? BROKEN : svgOf(name),
      });
    },
  );

  return served;
};

const withPolicy = async (page: Page): Promise<void> => {
  await page.addInitScript(() => {
    window.cspViolations = [];

    document.addEventListener(
      'securitypolicyviolation',
      (event) => {
        window.cspViolations.push(`${event.violatedDirective} ${event.blockedURI.slice(0, 40)}`);
      },
    );
  });
  await page.route(
    /\/plugin-icons\.html/u,
    async (route) => {
      const response = await route.fetch();

      await route.fulfill({
        response,
        headers: {
          ...response.headers(),
          'content-security-policy': ENFORCED,
          'content-security-policy-report-only': REPORT_ONLY,
        },
      });
    },
  );
};

const open = async (page: Page, query: string): Promise<void> => {
  await page.goto(`/plugin-icons.html?${query}`);
};

const shoot = async (page: Page, name: string): Promise<void> => {
  if (SHOTS === undefined) {
    return;
  }

  mkdirSync(SHOTS, {recursive: true});

  await page.waitForTimeout(150);
  await page.screenshot({path: path.join(SHOTS, `${name}.png`)});
};

const link = (page: Page, label: string) => page.locator('.mndw-sidebar__link', {hasText: label});

test.describe('plugin icons', () => {
  test.use({viewport: {width: 1280, height: 800}});

  test('a slot has its size from the start, so no text moves when the file arrives', async ({page}) => {
    await serveIcons(page, 400);
    await open(page, 'view=sidebar&signin=later');

    const labelLeft = (): Promise<number[]> => {
      return page.locator('.mndw-sidebar__link').evaluateAll((links) => {
        return links.map((anchor) => {
          const range = document.createRange();
          const text = [...anchor.childNodes].find((node) =>
            node.nodeType === Node.TEXT_NODE && node.textContent?.trim()
          );

          range.selectNodeContents(text as Node);

          return Math.round(range.getBoundingClientRect().left * 100) / 100;
        });
      });
    };
    const before = await labelLeft();

    await page.evaluate(() => window.iconFixture.signIn());
    await expect(page.locator('.item-icon[style*="mask-image"]')).toHaveCount(3);

    expect(await labelLeft()).toEqual(before);

    const sizes = await page.locator('.mndw-sidebar__link .item-icon').evaluateAll((slots) => {
      return slots.map((slot) => `${slot.getBoundingClientRect().width}x${slot.getBoundingClientRect().height}`);
    });

    expect(new Set(sizes)).toEqual(new Set(['16x16']));
  });

  test('the drawing takes the text color: active, focused and in high contrast', async ({page}) => {
    await serveIcons(page);
    await open(page, 'view=sidebar&at=/alpha');
    await expect(page.locator('.item-icon[style*="mask-image"]')).toHaveCount(3);
    await expect(link(page, 'Traffic map')).toHaveClass(/active/u);

    const colorsOf = async (label: string): Promise<{text: string; icon: string}> => {
      return link(page, label).evaluate((anchor) => {
        const icon = anchor.querySelector('.item-icon') as HTMLElement;

        return {text: getComputedStyle(anchor).color, icon: getComputedStyle(icon).backgroundColor};
      });
    };

    for (const state of ['rest', 'focus', 'hover', 'forced']) {
      if (state === 'focus') {
        await link(page, 'Traffic map').focus();
      } else if (state === 'hover') {
        await link(page, 'Traffic map').hover();
      } else if (state === 'forced') {
        await page.emulateMedia({forcedColors: 'active'});
      }

      const {text, icon} = await colorsOf('Traffic map');

      expect(icon, state).toBe(text);
    }
  });

  test('a long name wraps inside the sidebar, which gets no horizontal scroll bar', async ({page}) => {
    await serveIcons(page);
    await open(page, 'view=sidebar&long=1');
    await expect(page.locator('.item-icon[style*="mask-image"]')).toHaveCount(3);

    const overflow = await page.locator('.mndw-sidebar, .mndw-sidebar__list').evaluateAll((boxes) => {
      return boxes.map((box) => box.scrollWidth - box.clientWidth);
    });

    await shoot(page, 'sidebar-long-name-1280');

    expect(overflow.every((extra) => extra <= 0), overflow.join(',')).toBe(true);
  });

  test('draws the masks under the 0.9 policy without a report from the browser', async ({page}) => {
    await withPolicy(page);
    await serveIcons(page);
    await open(page, 'view=sidebar');
    await expect(page.locator('.item-icon[style*="mask-image"]')).toHaveCount(3);

    const mask = await page.locator('.item-icon[style*="mask-image"]').first()
      .evaluate((slot) => {
        return getComputedStyle(slot).maskImage;
      });

    expect(mask).toContain('data:image/svg+xml;base64,');
    expect(await page.evaluate(() => window.cspViolations)).toEqual([]);
  });

  test.describe('on a phone', () => {
    test.use({viewport: {width: 360, height: 740}});

    // The left edge of the name in a row, whether the row is a link or the header of a group.
    const nameLefts = (page: Page): Promise<number[]> => {
      return page.locator('.mndw-sidebar__list > :is(a, mndw-tooltip, button)').evaluateAll((rows) => {
        return rows.map((row) => {
          const holder = row.matches('mndw-tooltip') ? row.firstElementChild as Element : row;
          const text = [...holder.childNodes].find((node) =>
            node.nodeType === Node.TEXT_NODE && node.textContent?.trim()
          ) ?? holder.querySelector('.mndw-sidebar__group-title') as Node;
          const range = document.createRange();

          range.selectNodeContents(text);

          return Math.round(range.getBoundingClientRect().left * 100) / 100;
        });
      });
    };

    test('the menu is as wide as the screen, with 20 px icons and the names in one column', async ({page}) => {
      await serveIcons(page);
      await open(page, 'view=sidebar&drawer=1');
      await expect(page.locator('.item-icon[style*="mask-image"]')).toHaveCount(3);

      const box = await page.locator('.mndw-sidebar').boundingBox();
      const sizes = await page.locator('.mndw-sidebar .item-icon, .mndw-sidebar .menu-icon').evaluateAll((slots) => {
        return slots.map((slot) => `${slot.getBoundingClientRect().width}x${slot.getBoundingClientRect().height}`);
      });
      const firstGlyph = page.locator('.item-icon mndw-icon').first();
      const glyph = await firstGlyph.boundingBox();

      expect(box?.width).toBe(360);
      expect(new Set(sizes)).toEqual(new Set(['20x20']));
      expect(glyph?.width).toBe(20);
      expect(new Set(await nameLefts(page)).size).toBe(1);
    });

    test('a row is as high as a control and its text is 16 px', async ({page}) => {
      await serveIcons(page);
      await open(page, 'view=sidebar&drawer=1');

      const rows = await page.locator('.mndw-sidebar__link, .mndw-sidebar__group').evaluateAll((items) => {
        return items.map((item) => ({height: item.getBoundingClientRect().height,
          text: getComputedStyle(item).fontSize})
        );
      });

      expect(new Set(rows.map((row) => row.text))).toEqual(new Set(['16px']));
      expect(Math.min(...rows.map((row) => row.height))).toBeGreaterThanOrEqual(40);
    });

    test('the menu does not slide when the person asks for less motion', async ({page}) => {
      await page.emulateMedia({reducedMotion: 'reduce'});
      await open(page, 'view=sidebar&drawer=1');

      expect(await page.locator('.mndw-sidebar').evaluate((nav) => getComputedStyle(nav).transitionDuration)).toBe(
        '0s',
      );
    });

    test('above 720 px the same menu is the desktop one: 16 px icons and a narrow column', async ({page}) => {
      await page.setViewportSize({width: 721, height: 740});
      await serveIcons(page);
      await open(page, 'view=sidebar');

      const sizes = await page.locator('.mndw-sidebar .item-icon').evaluateAll((slots) => {
        return slots.map((slot) => `${slot.getBoundingClientRect().width}x${slot.getBoundingClientRect().height}`);
      });
      const box = await page.locator('.mndw-sidebar').boundingBox();

      expect(new Set(sizes)).toEqual(new Set(['16x16']));
      expect(box?.width).toBeLessThan(300);
    });
  });

  test.describe('screens', () => {
    test.skip(SHOTS === undefined, 'MNDW_SHOTS names the folder for the screens');

    for (const theme of ['light', 'dark']) {
      test(`English at 1280, ${theme}`, async ({page}) => {
        await serveIcons(page);

        for (const view of ['sidebar', 'dialog', 'editor']) {
          await open(page, `view=${view}&theme=${theme}&lang=en`);
          await expect(page.locator('.item-icon[style*="mask-image"]')).not.toHaveCount(0);
          await shoot(page, `${view}-1280-en-${theme}`);
        }
      });

      test(`Russian at 360, ${theme}`, async ({page}) => {
        await page.setViewportSize({width: 360, height: 740});
        await serveIcons(page);

        for (const [view, extra] of [['sidebar', '&drawer=1'], ['dialog', ''], ['editor', '']] as const) {
          await open(page, `view=${view}&theme=${theme}&lang=ru${extra}`);
          await expect(page.locator('.item-icon[style*="mask-image"]')).not.toHaveCount(0);
          await shoot(page, `${view === 'sidebar' ? 'drawer' : view}-360-ru-${theme}`);
        }
      });
    }
  });
});
