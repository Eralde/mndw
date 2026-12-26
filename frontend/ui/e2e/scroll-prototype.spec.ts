/* eslint id-blacklist: 0, max-lines-per-function: 0 -- `x` is the horizontal axis name; scenarios are long */
import {type Page, expect, test} from '@playwright/test';
import type {Entry, MountOptions} from './fixtures/scroll-prototype';

/**
 * Checks for the throwaway one-scrollbar prototype in `fixtures/scroll-prototype.ts`: one test per thing the core
 * relies on, named by what it checks. Every test runs for both entries (`attach` on a div, `element`), against a
 * plain `none` control where a comparison is needed. The sticky-layer test guards the premise of the whole design:
 * its failure message says so.
 */

// Playwright's headless Chromium passes --hide-scrollbars, which would make the native-bar test vacuous there.
test.use({launchOptions: {ignoreDefaultArgs: ['--hide-scrollbars']}});

const FIXTURE = '/e2e/fixtures/scroll-prototype.html';
const ENTRIES: Entry[] = ['attach', 'element'];

/** `--mndw-scrollbar-size` is 0.625rem; the fixture keeps the root font size at 16px. */
const BAR = 10;

const BOTH = 'inline-size: 240px; block-size: 160px; overflow: auto;';
const BIG = '<div style="inline-size: 640px; block-size: 480px; background: #dde"></div>';

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface AxisBoxes {
  bar: Box | null;
  track: Box | null;
  thumb: Box | null;
}

interface Snapshot {
  client: Box;
  top: number;
  left: number;
  maxTop: number;
  maxLeft: number;
  y: AxisBoxes;
  x: AxisBoxes;
  corner: Box | null;
}

interface Metrics {
  offsetWidth: number;
  clientWidth: number;
  offsetHeight: number;
  clientHeight: number;
  scrollWidth: number;
  scrollHeight: number;
}

test.beforeEach(async ({page}) => {
  await page.goto(FIXTURE);
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
});

const mount = async (page: Page, entry: Entry, options: MountOptions = {}): Promise<string> => {
  return page.evaluate(
    ([kind, opts]) => window.__scrollProto.mount(kind, opts),
    [entry, options] as [Entry, MountOptions],
  );
};

const settle = async (page: Page): Promise<void> => {
  await page.evaluate(() => window.__scrollProto.settle());
};

const metrics = async (page: Page, id: string): Promise<Metrics> => {
  return page.evaluate(
    (hostId) => {
      const host = document.getElementById(hostId) as HTMLElement;

      return {
        offsetWidth: host.offsetWidth,
        clientWidth: host.clientWidth,
        offsetHeight: host.offsetHeight,
        clientHeight: host.clientHeight,
        scrollWidth: host.scrollWidth,
        scrollHeight: host.scrollHeight,
      };
    },
    id,
  );
};

/** Reads only the public DOM (parts and `data-axis`), so the checks survive the move to production code. */
const snapshot = async (page: Page, id: string): Promise<Snapshot> => {
  return page.evaluate(
    (hostId) => {
      const host = document.getElementById(hostId) as HTMLElement;
      const root = host.shadowRoot as ShadowRoot;
      const box = (element: Element | null | undefined): Box | null => {
        if (!element || element.getClientRects().length === 0) {
          return null;
        }

        const rect = element.getBoundingClientRect();

        return {
          left: rect.left,
          top: rect.top,
          right: rect.right,
          bottom: rect.bottom,
          width: rect.width,
          height: rect.height,
        };
      };
      const axis = (name: string): AxisBoxes => {
        const bar = root.querySelector(`[part="scrollbar"][data-axis="${name}"]`);

        return {
          bar: box(bar),
          track: box(bar?.querySelector('[part="track"]')),
          thumb: box(bar?.querySelector('[part="thumb"]')),
        };
      };
      const rect = host.getBoundingClientRect();
      const left = rect.left + host.clientLeft;
      const top = rect.top + host.clientTop;

      return {
        client: {
          left,
          top,
          right: left + host.clientWidth,
          bottom: top + host.clientHeight,
          width: host.clientWidth,
          height: host.clientHeight,
        },
        top: host.scrollTop,
        left: host.scrollLeft,
        maxTop: host.scrollHeight - host.clientHeight,
        maxLeft: host.scrollWidth - host.clientWidth,
        y: axis('y'),
        x: axis('x'),
        corner: box(root.querySelector('.corner')),
      };
    },
    id,
  );
};

/** Scrolls by a fraction of the range on each axis; RTL `scrollLeft` is negative. */
const scrollToFraction = async (page: Page, id: string, vertical: number, horizontal: number): Promise<void> => {
  await page.evaluate(
    ([hostId, fy, fx]) => {
      const host = document.getElementById(hostId as string) as HTMLElement;
      const sign = getComputedStyle(host).direction === 'rtl' ? -1 : 1;

      host.scrollTop = (fy as number) * (host.scrollHeight - host.clientHeight);
      host.scrollLeft = sign * (fx as number) * (host.scrollWidth - host.clientWidth);
    },
    [id, vertical, horizontal],
  );
  await settle(page);
};

const near0 = (value: number): number => Math.round(value * 10) / 10;

const must = <T>(value: T | null, what: string): T => {
  if (value === null) {
    throw new Error(`${what} is not drawn`);
  }

  return value;
};

const near = (actual: number, expected: number, what: string, tolerance = 1): void => {
  expect(Math.abs(actual - expected), `${what}: ${actual} vs ${expected}`).toBeLessThanOrEqual(tolerance);
};

/** Where the thumb sits along its track as a fraction of the travel; from the start edge, RTL-aware. */
const thumbFraction = (boxes: AxisBoxes, axis: 'x' | 'y', rtl: boolean): number => {
  const track = must(boxes.track, `${axis} track`);
  const thumb = must(boxes.thumb, `${axis} thumb`);
  const travel = axis === 'y' ? track.height - thumb.height : track.width - thumb.width;
  const offset = axis === 'y' ? thumb.top - track.top : rtl ? track.right - thumb.right : thumb.left - track.left;

  return travel > 0 ? offset / travel : 0;
};

/** Both bars and the corner sit on the scrollport edges (LTR). */
const expectPinned = (snap: Snapshot, label: string): void => {
  const {client} = snap;
  const y = must(snap.y.bar, `${label}: vertical bar`);
  const x = must(snap.x.bar, `${label}: horizontal bar`);
  const corner = must(snap.corner, `${label}: corner`);

  near(y.right, client.right, `${label}: vertical bar right edge`);
  near(y.top, client.top, `${label}: vertical bar top edge`);
  near(y.bottom, client.bottom - BAR, `${label}: vertical bar bottom edge`);
  near(x.bottom, client.bottom, `${label}: horizontal bar bottom edge`);
  near(x.left, client.left, `${label}: horizontal bar left edge`);
  near(x.right, client.right - BAR, `${label}: horizontal bar right edge`);
  near(corner.right, client.right, `${label}: corner right edge`);
  near(corner.bottom, client.bottom, `${label}: corner bottom edge`);
};

const expectThumbsFollow = (snap: Snapshot, rtl: boolean, label: string): void => {
  const fy = snap.maxTop > 0 ? snap.top / snap.maxTop : 0;
  const fx = snap.maxLeft > 0 ? Math.abs(snap.left) / snap.maxLeft : 0;

  near(thumbFraction(snap.y, 'y', rtl), fy, `${label}: vertical thumb fraction`, 0.03);
  near(thumbFraction(snap.x, 'x', rtl), fx, `${label}: horizontal thumb fraction`, 0.03);
};

test(':host { scrollbar-width: none } hides the native bar on a scrolling host', async ({page}) => {
  const control = await metrics(page, await mount(page, 'none', {style: BOTH, html: BIG}));

  if (control.offsetWidth === control.clientWidth) {
    test.info().annotations.push({
      type: 'vacuous',
      description: 'The unattached control shows no native bar in this engine, so this test proves nothing here.',
    });
  }

  for (const entry of ENTRIES) {
    const id = await mount(page, entry, {style: BOTH, html: BIG});

    await settle(page);

    const host = await metrics(page, id);

    expect(host.scrollHeight, `${entry}: the host really scrolls`).toBeGreaterThan(host.clientHeight);
    expect(host.scrollWidth, `${entry}: the host really scrolls sideways`).toBeGreaterThan(host.clientWidth);
    expect(host.offsetWidth, `${entry}: no native vertical bar`).toBe(host.clientWidth);
    expect(host.offsetHeight, `${entry}: no native horizontal bar`).toBe(host.clientHeight);
  }
});

// The whole design rests on this: a bar layer that moves or grows the scroll size rules out the one-scrollbar core.
test('the sticky layer stays pinned through the full range on both axes without growing the scroll size', async ({page}) => {
  const fractions = [0, 0.25, 0.5, 0.75, 1];

  try {
    const control = await metrics(
      page,
      await mount(page, 'none', {style: `${BOTH} scrollbar-width: none;`, html: BIG}),
    );

    for (const entry of ENTRIES) {
      const id = await mount(page, entry, {style: BOTH, html: BIG});

      await settle(page);

      for (
        const [vertical, horizontal] of [
          ...fractions.map((f) => [f, 0]),
          ...fractions.map((f) => [0, f]),
          ...fractions.map((f) => [f, f]),
        ]
      ) {
        const label = `${entry} at y=${vertical} x=${horizontal}`;

        await scrollToFraction(page, id, vertical, horizontal);

        const now = await metrics(page, id);

        expect(now.scrollHeight, `${label}: scrollHeight grew`).toBe(control.scrollHeight);
        expect(now.scrollWidth, `${label}: scrollWidth grew`).toBe(control.scrollWidth);
        expect(now.clientWidth, `${label}: clientWidth changed`).toBe(control.clientWidth);
        expect(now.clientHeight, `${label}: clientHeight changed`).toBe(control.clientHeight);

        const snap = await snapshot(page, id);

        expectPinned(snap, label);
        expectThumbsFollow(snap, false, label);
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);

    throw new Error(
      'STICKY LAYER FAILED: the sticky bar layer does not stay pinned, or it changes the scroll size. '
        + `The one-scrollbar core cannot rest on it.\n${reason}`,
    );
  }
});

test('a fixed height and a max-height alone both bound the host, and the bar follows', async ({page}) => {
  for (const entry of ENTRIES) {
    const fixed = await mount(page, entry, {style: BOTH, html: BIG});
    const capped = await mount(
      page,
      entry,
      {
        style: 'inline-size: 240px; max-block-size: 160px; overflow: auto;',
        html: BIG,
      },
    );
    const short = await mount(
      page,
      entry,
      {
        style: 'inline-size: 240px; max-block-size: 160px; overflow: auto;',
        html: '<div style="block-size: 60px"></div>',
      },
    );

    await settle(page);

    for (const id of [fixed, capped]) {
      const host = await metrics(page, id);
      const snap = await snapshot(page, id);

      expect(host.offsetHeight, `${entry} ${id}: the host height`).toBe(160);
      expect(host.scrollHeight, `${entry} ${id}: content overflows`).toBeGreaterThan(160);
      near(must(snap.y.bar, `${entry} ${id}: vertical bar`).height, 160 - BAR, `${entry} ${id}: bar height`);
    }

    const shortMetrics = await metrics(page, short);
    const shortSnap = await snapshot(page, short);

    expect(shortMetrics.offsetHeight, `${entry}: a short host is not stretched by the layer`).toBe(60);
    expect(shortMetrics.scrollHeight, `${entry}: a short host does not scroll`).toBe(shortMetrics.clientHeight);
    expect(shortSnap.y.bar, `${entry}: no bar without overflow`).toBeNull();
  }
});

test('a height: 100% child fills the host', async ({page}) => {
  for (const entry of ENTRIES) {
    const id = await mount(
      page,
      entry,
      {
        style: BOTH,
        html:
          '<div class="fill" style="block-size: 100%; inline-size: 640px; background: #fee"><div style="block-size: 600px"></div></div>',
      },
    );

    await settle(page);

    const heights = await page.evaluate(
      (hostId) => {
        const host = document.getElementById(hostId) as HTMLElement;
        const fill = host.querySelector('.fill') as HTMLElement;

        return {fill: fill.getBoundingClientRect().height, client: host.clientHeight};
      },
      id,
    );

    near(heights.fill, heights.client, `${entry}: the child fills the host`, 0.5);
  }
});

test('scrollTop and scrollLeft set from outside move the thumbs', async ({page}) => {
  for (const entry of ENTRIES) {
    const id = await mount(page, entry, {style: BOTH, html: BIG});

    await settle(page);
    // GridStack's auto-scroll sets scrollTop on the scroller; the real drag is checked by eye.
    await page.evaluate(
      (hostId) => {
        const host = document.getElementById(hostId) as HTMLElement;

        host.scrollTop = 80;
        host.scrollLeft = 120;
      },
      id,
    );
    await settle(page);

    const middle = await snapshot(page, id);

    expect(middle.top, `${entry}: scrollTop took`).toBe(80);
    expectThumbsFollow(middle, false, `${entry} after scrollTop = 80`);
    expect(thumbFraction(middle.y, 'y', false), `${entry}: the vertical thumb left the start`).toBeGreaterThan(0);

    await page.evaluate(
      (hostId) => {
        (document.getElementById(hostId) as HTMLElement).scrollTo({top: 99999, left: 99999, behavior: 'instant'});
      },
      id,
    );
    await settle(page);

    const end = await snapshot(page, id);

    near(thumbFraction(end.y, 'y', false), 1, `${entry}: the vertical thumb reaches the end`, 0.03);
    near(thumbFraction(end.x, 'x', false), 1, `${entry}: the horizontal thumb reaches the end`, 0.03);
  }
});

test('a window capture listener sees the scroll event of the host', async ({page}) => {
  interface SeenWindow extends Window {
    __seen: string[];
  }

  await page.evaluate(() => {
    const seen: string[] = [];

    (window as unknown as SeenWindow).__seen = seen;

    window.addEventListener(
      'scroll',
      (event) => {
        seen.push((event.target as HTMLElement).id ?? '');
      },
      true,
    );
  });

  for (const entry of ENTRIES) {
    const id = await mount(page, entry, {style: BOTH, html: BIG});

    await settle(page);
    await page.evaluate(
      (hostId) => {
        (document.getElementById(hostId) as HTMLElement).scrollTop = 40;
      },
      id,
    );
    await settle(page);

    const seen = await page.evaluate(() => (window as unknown as SeenWindow).__seen);

    expect(seen, `${entry}: the capture listener saw the host`).toContain(id);
  }
});

test('a wheel over a bar scrolls the area and does not chain to the page', async ({page}) => {
  for (const entry of ENTRIES) {
    const id = await mount(page, entry, {style: BOTH, html: BIG});

    await settle(page);
    await page.locator(`#${id}`).scrollIntoViewIfNeeded();

    const pageY = await page.evaluate(() => window.scrollY);
    const snap = await snapshot(page, id);
    const barY = must(snap.y.bar, 'vertical bar');
    const barX = must(snap.x.bar, 'horizontal bar');

    await page.mouse.move(barY.left + barY.width / 2, barY.top + barY.height / 2);
    await page.mouse.wheel(0, 120);
    await expect.poll(async () => (await snapshot(page, id)).top, {message: `${entry}: wheel over the vertical bar`})
      .toBeGreaterThan(0);

    await page.mouse.move(barX.left + barX.width / 2, barX.top + barX.height / 2);
    await page.mouse.wheel(120, 0);
    await expect.poll(async () => (await snapshot(page, id)).left, {message: `${entry}: wheel over the horizontal bar`})
      .toBeGreaterThan(0);

    expect(await page.evaluate(() => window.scrollY), `${entry}: the page did not scroll`).toBe(pageY);
  }
});

test('tabindex="0" makes the host keyboard-scrollable', async ({page}) => {
  // Horizontal arrow scrolling is not guaranteed for a focused scroller in every engine (WebKit, in an earlier run), so the
  // attached host is held to what an unattached scroller does. The scrollbar-width: none control is the closest
  // plain equivalent of the attached host.
  const pressRight = async (id: string): Promise<boolean> => {
    await page.locator(`#${id}`).focus();
    await page.keyboard.press('ArrowRight');

    try {
      await expect.poll(async () => (await snapshot(page, id)).left, {timeout: 1500}).toBeGreaterThan(0);

      return true;
    } catch {
      return false;
    }
  };
  const attrs = {tabindex: '0'};
  const plain = await mount(page, 'none', {style: BOTH, html: BIG, attrs});
  const hidden = await mount(page, 'none', {style: `${BOTH} scrollbar-width: none;`, html: BIG, attrs});
  const plainRight = await pressRight(plain);
  const hiddenRight = await pressRight(hidden);

  test.info().annotations.push(
    {type: 'ArrowRight scrolls a plain scroller', description: String(plainRight)},
    {type: 'ArrowRight scrolls a scrollbar-width: none scroller', description: String(hiddenRight)},
  );

  for (const entry of ENTRIES) {
    const id = await mount(page, entry, {style: BOTH, html: BIG, attrs});

    await settle(page);
    await page.locator(`#${id}`).focus();
    expect(await page.evaluate(() => document.activeElement?.id), `${entry}: the host is focused`).toBe(id);

    await page.keyboard.press('PageDown');
    await expect.poll(async () => (await snapshot(page, id)).top, {message: `${entry}: PageDown`}).toBeGreaterThan(0);

    const right = await pressRight(id);

    if (hiddenRight) {
      expect(right, `${entry}: ArrowRight scrolls like the scrollbar-width: none control`).toBe(true);
    } else {
      test.info().annotations.push({
        type: `${entry}: ArrowRight`,
        description:
          `finding, not a prototype bug: the plain scrollbar-width: none control does not scroll either (${right})`,
      });
    }
  }
});

test('RTL puts the vertical bar on the left, maps scrollLeft, and follows a later dir change', async ({page}) => {
  for (const entry of ENTRIES) {
    const id = await mount(page, entry, {style: BOTH, html: BIG, attrs: {dir: 'rtl'}});

    await settle(page);

    const start = await snapshot(page, id);
    const startThumb = must(start.x.thumb, 'x thumb');
    const startTrack = must(start.x.track, 'x track');

    near(must(start.y.bar, 'vertical bar').left, start.client.left, `${entry} RTL: vertical bar on the left edge`);
    near(startThumb.right, startTrack.right, `${entry} RTL: the horizontal thumb starts at the right`);

    for (const fraction of [0.5, 1]) {
      await scrollToFraction(page, id, fraction, fraction);

      const snap = await snapshot(page, id);

      expect(snap.left, `${entry} RTL: scrollLeft is negative`).toBeLessThan(0);
      expectThumbsFollow(snap, true, `${entry} RTL at ${fraction}`);
    }

    await page.evaluate(
      (hostId) => {
        (document.getElementById(hostId) as HTMLElement).dir = 'ltr';
      },
      id,
    );
    await settle(page);

    const flipped = await snapshot(page, id);

    near(
      must(flipped.y.bar, 'vertical bar').right,
      flipped.client.right,
      `${entry} after dir=ltr: bar on the right edge`,
    );
    expectThumbsFollow(flipped, false, `${entry} after dir=ltr`);

    await scrollToFraction(page, id, 1, 1);

    const end = await snapshot(page, id);

    expect(end.left, `${entry} LTR: scrollLeft is positive again`).toBeGreaterThan(0);
    expectThumbsFollow(end, false, `${entry} LTR at the end`);
  }
});

test.skip('by eye: 30 live tiles cause no forced layout per frame', () => {
  // The owner looks at this one. Open /e2e/fixtures/scroll-prototype.html?tiles=30 (pnpm exec vite in
  // frontend/ui), open DevTools > Performance, record 5 s of wheel scrolling over the tile grid, and look at the
  // Main track: in a scroll frame there must be no purple Layout slice and no "Forced reflow" flag under the
  // rAF callback. The HUD in the corner counts flushes and read-after-write violations (must stay 0).
});

test('30 tiles share one flush per frame and read before they write', async ({page}) => {
  await page.goto(`${FIXTURE}?tiles=30`);
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
  await settle(page);
  expect(await page.locator('#tiles .tile').count()).toBe(30);

  await page.evaluate(() => {
    Object.assign(window.__scrollProto.stats, {flushes: 0, maxBatch: 0, violations: 0});
    document.querySelectorAll<HTMLElement>('#tiles .tile').forEach((tile) => {
      tile.scrollTop = 20;
    });
  });
  await settle(page);

  const stats = await page.evaluate(() => ({...window.__scrollProto.stats}));

  expect(stats.maxBatch, 'all 30 scrolled tiles were handled in one flush').toBeGreaterThanOrEqual(30);
  expect(stats.flushes, 'one scroll round costs one flush, not one per tile').toBeLessThanOrEqual(2);
  expect(stats.violations, 'no read ran after a write').toBe(0);

  const moved = await page.evaluate(() => {
    return Array.from(document.querySelectorAll<HTMLElement>('#tiles .tile')).filter((tile) => {
      const thumb = tile.shadowRoot?.querySelector<HTMLElement>('[part="thumb"]');

      return thumb !== null && thumb !== undefined && thumb.style.transform !== ''
        && thumb.style.transform !== 'translateY(0px)';
    }).length;
  });

  expect(moved, 'every tile moved its thumb').toBe(30);
});

test('the layer adds no gap in a flex column and takes no grid cell (a finding for attach; the wrapper fallback holds)', async ({page}) => {
  interface Case {
    name: string;
    style: string;
    controlStyle: string;
    html: string;
  }

  const kids = (count: number, size: string): string => {
    return Array.from({length: count}, (_value, index) => `<div style="${size}">${index}</div>`).join('');
  };
  const cases: Case[] = [
    {
      name: 'flex column with gap',
      style:
        'display: flex; flex-direction: column; gap: 8px; inline-size: 240px; block-size: 160px; overflow-y: auto;',
      controlStyle:
        'display: flex; flex-direction: column; gap: 8px; inline-size: 240px; block-size: 160px; overflow-y: auto;',
      html: kids(5, 'flex: none; block-size: 40px;'),
    },
    {
      name: 'two-column grid with gap',
      style:
        'display: grid; grid-template-columns: 1fr 1fr; gap: 8px; inline-size: 240px; block-size: 160px; overflow-y: auto;',
      controlStyle:
        'display: grid; grid-template-columns: 1fr 1fr; gap: 8px; inline-size: 240px; block-size: 160px; overflow-y: auto;',
      html: kids(6, 'block-size: 40px;'),
    },
  ];

  const positions = async (id: string, within = ''): Promise<number[][]> => {
    return page.evaluate(
      ([hostId, selector]) => {
        const host = document.getElementById(hostId) as HTMLElement;
        const parent = selector === '' ? host : host.querySelector(selector) as HTMLElement;
        const origin = parent.getBoundingClientRect();

        return Array.from(parent.children).map((child) => {
          const rect = child.getBoundingClientRect();

          return [rect.left - origin.left, rect.top - origin.top, rect.width, rect.height].map((value) =>
            Math.round(value)
          );
        });
      },
      [id, within],
    );
  };

  for (const entry of ENTRIES) {
    for (const item of cases) {
      // The element forces display: block !important, so its control is a plain block, whatever the page asks for.
      const controlStyle = entry === 'element'
        ? `${item.controlStyle.replace(/display: [a-z]+;/, 'display: block;')} scrollbar-width: none;`
        : item.controlStyle;
      const control = await mount(page, 'none', {style: controlStyle, html: item.html});
      const host = await mount(page, entry, {style: item.style, html: item.html});

      await settle(page);

      const expected = await positions(control);
      const actual = await positions(host);

      if (entry === 'element') {
        expect(actual, `${entry}, ${item.name}: children keep the control's positions`).toEqual(expected);
      } else {
        // A platform constraint (an earlier run measured 8 px, the gap): the in-flow layer is a flex item and a grid
        // cell. The wrapper fallback applies: the host wraps its children in one plain div. The wrapped case below proves it.
        const shifts = actual.map((box, index) =>
          `${box[0] - (expected[index]?.[0] ?? 0)},${box[1] - (expected[index]?.[1] ?? 0)}`
        );

        test.info().annotations.push({
          type: `finding: ${entry}, ${item.name}`,
          description: `child shift (dx,dy) per child vs the control: ${shifts.join(' | ')}`,
        });
      }
    }
  }

  // The wrapper fallback: layout lives on a plain wrapper child, so the layer is the host's only sibling.
  for (const entry of ENTRIES) {
    for (const item of cases) {
      const wrapStyle = item.style.replace(/(inline-size|block-size|overflow-y)[^;]*;\s*/g, '');
      const html = `<div class="wrap" style="${wrapStyle}">${item.html}</div>`;
      const host = await mount(page, entry, {style: BOTH, html});
      const control = await mount(page, 'none', {style: `${BOTH} scrollbar-width: none;`, html});

      await settle(page);
      expect(await positions(host, '.wrap'), `${entry}, ${item.name} on a wrapper: positions equal the control`)
        .toEqual(await positions(control, '.wrap'));
    }
  }
});

test('on a padded host the bars sit at the scrollport edges, and the gutter variable reserves space without a loop', async ({page}) => {
  const padded =
    `${BOTH} box-sizing: border-box; padding: 1rem; padding-inline-end: calc(1rem + var(--mndw-scrollbar-gutter, 0px));`;
  const vertical = 'inline-size: 240px; block-size: 160px; overflow-y: auto; box-sizing: border-box; padding: 1rem; '
    + 'padding-inline-end: calc(1rem + var(--mndw-scrollbar-gutter, 0px));';

  for (const entry of ENTRIES) {
    const id = await mount(page, entry, {style: padded, html: BIG});
    const text = await mount(
      page,
      entry,
      {style: vertical, html: '<div class="body" style="block-size: 480px"></div>'},
    );

    await settle(page);

    // Information only: without the layer's padding compensation, does sticky alone put the bars on the edges?
    await page.evaluate(
      (hostId) => {
        window.__scrollProto.options.compensatePadding = false;

        (document.getElementById(hostId) as HTMLElement).dispatchEvent(new Event('scroll'));
      },
      id,
    );
    await settle(page);

    // Bare sticky, no compensation: where do the bars sit at scroll 0 and mid-range? 0 means on the edge. An offset
    // of one padding at 0 but none at 50 % means sticky pins to the scrollport (the layer only rests at the content
    // corner); an offset at both means the engine pins to the content box.
    const offsets: string[] = [];

    for (const fraction of [0, 0.5]) {
      await scrollToFraction(page, id, fraction, fraction);

      const bare = await snapshot(page, id);

      offsets.push(
        `at ${fraction}: right ${near0(bare.client.right - must(bare.y.bar, 'vertical bar').right)}, `
          + `bottom ${near0(bare.client.bottom - must(bare.x.bar, 'horizontal bar').bottom)}`,
      );
    }

    test.info().annotations.push({type: `${entry}: bare sticky bar offset from the corner (px)`,
      description: offsets.join('; ')});
    await page.evaluate(
      (hostId) => {
        window.__scrollProto.options.compensatePadding = true;

        (document.getElementById(hostId) as HTMLElement).dispatchEvent(new Event('scroll'));
      },
      id,
    );
    await settle(page);

    // Evidence for a failure below: what the engine measured and what the layer got. If `translate` is not the
    // negative padding, the style never applied; if it is and the layer is still off, the pin is not where assumed.
    const diagnosis = await page.evaluate(
      (hostId) => {
        const host = document.getElementById(hostId) as HTMLElement;
        const layer = host.shadowRoot?.querySelector('.layer') as HTMLElement;
        const style = getComputedStyle(layer);
        const client = host.getBoundingClientRect();

        return {
          stickyBase: window.__scrollProto.stickyBase,
          translate: style.translate,
          insetTop: style.top,
          insetLeft: style.left,
          layerFromCorner: [
            layer.getBoundingClientRect().left - client.left,
            layer.getBoundingClientRect().top - client.top,
          ],
        };
      },
      id,
    );

    test.info().annotations.push({type: `${entry}: layer diagnosis at scroll 0`,
      description: JSON.stringify(diagnosis)});

    for (const fraction of [0, 0.5, 1]) {
      await scrollToFraction(page, id, fraction, fraction);
      expectPinned(await snapshot(page, id), `${entry} padded at ${fraction}`);
    }

    const gutter = await page.evaluate(
      (hostId) => {
        const style = getComputedStyle(document.getElementById(hostId) as HTMLElement);

        return {variable: style.getPropertyValue('--mndw-scrollbar-gutter').trim(), paddingRight: style.paddingRight};
      },
      text,
    );

    expect(gutter.variable, `${entry}: the variable resolves on the host`).not.toBe('');
    expect(gutter.paddingRight, `${entry}: 1rem + the ${BAR}px gutter`).toBe(`${16 + BAR}px`);

    const overlap = await page.evaluate(
      (hostId) => {
        const host = document.getElementById(hostId) as HTMLElement;
        const bar = host.shadowRoot?.querySelector('[part="scrollbar"][data-axis="y"]');

        return {
          contentRight: (host.querySelector('.body') as HTMLElement).getBoundingClientRect().right,
          barLeft: bar?.getBoundingClientRect().left ?? Number.NaN,
        };
      },
      text,
    );

    expect(overlap.contentRight, `${entry}: content ends before the bar`).toBeLessThanOrEqual(overlap.barLeft + 0.5);

    const before = await page.evaluate((hostId) => window.__scrollProto.passes(hostId), text);

    for (let index = 0; index < 10; index++) {
      await settle(page);
    }

    expect(await page.evaluate((hostId) => window.__scrollProto.passes(hostId), text), `${entry}: no resize loop`).toBe(
      before,
    );
  }
});

test('a fixed-size child whose content grows shows the bar after pointerenter, without a scroll', async ({page}) => {
  for (const entry of ENTRIES) {
    const id = await mount(
      page,
      entry,
      {
        style: 'inline-size: 240px; block-size: 160px; overflow-y: auto;',
        // margin: 0, or the paragraph's margin collapses out of the 100% child and pushes it 16 px past the host
        // (in an earlier run that overflow, not the layer, showed the bar before the content grew).
        html: '<div class="child" style="block-size: 100%"><p style="margin: 0">short</p></div>',
      },
    );

    await page.mouse.move(1, 1);
    await settle(page);
    expect((await snapshot(page, id)).y.bar, `${entry}: no bar while the content fits`).toBeNull();

    // Grows inside a fixed-size child: neither the host nor the child changes size, so no observer fires.
    await page.evaluate(
      (hostId) => {
        const grown = document.createElement('div');

        grown.style.blockSize = '600px';

        (document.getElementById(hostId) as HTMLElement).querySelector('.child')?.append(grown);
      },
      id,
    );
    await settle(page);

    const visibleBefore = (await snapshot(page, id)).y.bar !== null;

    test.info().annotations.push({type: `${entry}: bar before pointerenter`, description: String(visibleBefore)});

    const box = must(await page.locator(`#${id}`).boundingBox(), 'host box');

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, {steps: 4});
    await expect.poll(
      async () => (await snapshot(page, id)).y.bar !== null,
      {
        message: `${entry}: bar after pointerenter`,
      },
    )
      .toBe(true);
  }
});

test('clicks and selections reach the content, and a content sticky header sits under the bar', async ({page}) => {
  for (const entry of ENTRIES) {
    const id = await mount(
      page,
      entry,
      {
        style: 'inline-size: 240px; block-size: 160px; overflow-y: auto;',
        html:
          '<header class="sticky" style="position: sticky; top: 0; z-index: 1; block-size: 24px; background: #cdd">Sticky</header>'
          + '<p class="text" style="margin: 0">Selectable words under the layer</p>'
          + '<button class="press" style="margin-block: 8px" onclick="this.dataset.clicks = String(Number(this.dataset.clicks ?? 0) + 1)">Press</button>'
          + '<div style="block-size: 480px"></div>',
      },
    );

    await settle(page);

    const host = page.locator(`#${id}`);

    // Playwright refuses a click when something else would receive it, so this fails if the layer intercepts.
    await host.locator('.press').click();
    await expect(host.locator('.press'), `${entry}: the click reached the button`).toHaveAttribute('data-clicks', '1');

    const text = must(await host.locator('.text').boundingBox(), 'text box');

    await page.mouse.move(text.x + 2, text.y + text.height / 2);
    await page.mouse.down();
    await page.mouse.move(text.x + 150, text.y + text.height / 2, {steps: 8});
    await page.mouse.up();
    expect(
      await page.evaluate(() => window.getSelection()?.toString() ?? ''),
      `${entry}: a text selection started under the layer`,
    )
      .not.toBe('');

    const snap = await snapshot(page, id);
    const bar = must(snap.y.bar, 'vertical bar');
    const hits = await page.evaluate(
      ([hostId, x, y, offset]) => {
        const element = document.getElementById(hostId as string) as HTMLElement;
        const barHit = element.shadowRoot?.elementFromPoint(x as number, y as number);
        const headerHit = document.elementFromPoint((x as number) - (offset as number), y as number);

        return {
          bar: barHit?.closest('[part="scrollbar"]') !== null && barHit !== undefined,
          header: headerHit?.classList.contains('sticky') ?? false,
        };
      },
      [id, bar.left + bar.width / 2, snap.client.top + 10, 40],
    );

    expect(hits.bar, `${entry}: the bar is above the sticky header at its right end`).toBe(true);
    expect(hits.header, `${entry}: the sticky header still takes hits left of the bar`).toBe(true);
  }
});

test('a tile body with the bar and a mount child lets a widget use attachShadow, slot attributes and height: 100%', async ({page}) => {
  const tile = await page.evaluate(() => window.__scrollProto.mountWidgetTile());

  expect(tile.mountAttachShadowOk, 'the widget could attachShadow on its mount child').toBe(true);
  expect(tile.slottedTextRendered, 'a slot-attributed child rendered inside the widget shadow').toBe(true);
  near(tile.rootHeight, tile.bodyClientHeight, 'the widget root fills the body', 0.5);
  expect(await page.evaluate(() => window.__scrollProto.attachToForeignRoot()), 'a foreign shadow root is left alone')
    .toBe(false);
});
