import {type Page, expect, test} from '@playwright/test';

test.beforeEach(async ({page}) => {
  await page.goto('/e2e/fixtures/geometry.html');
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
});

test('keeps DOM rows bounded and contributes positive native spacers', async ({page}) => {
  const table = page.locator('#geometry-table');
  const rows = table.locator('[part="row"]');
  const spacers = table.locator('[part="virtual-spacer"]');

  await expect.poll(async () => rows.count()).toBeLessThan(1000);
  await expect.poll(async () => spacers.count()).toBeLessThanOrEqual(2);

  const heights = await spacers.evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));

  expect(heights.every((height) => height > 0)).toBe(true);
});

test('scrolls instantly to deep rows while preserving logical accessibility totals', async ({page}) => {
  const table = page.locator('#geometry-table');
  const viewport = table.locator('[part="viewport"]');

  await expect(table.locator('[part="table"]')).toHaveAttribute('aria-rowcount', '1001');
  await table.evaluate((element) => {
    const tableElement = element as HTMLElement & {scrollToRow: (key: string, options: {align: 'start'}) => boolean};

    if (!tableElement.scrollToRow('row-800', {align: 'start'})) {
      throw new Error('scrollToRow rejected a logical row');
    }
  });
  await expect.poll(async () => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(1000);
  await expect(viewport.locator('[part="row"]').first()).toBeAttached();
});

test('reserves scrollbar width and keeps sticky header visible during vertical scroll', async ({page}) => {
  const table = page.locator('#geometry-table');
  const viewport = table.locator('[part="viewport"]');
  const header = table.locator('[part="header-row"]');
  const width = await viewport.evaluate((element) => element.clientWidth);
  const gutter = await viewport.evaluate((element) => getComputedStyle(element).scrollbarGutter);

  expect(gutter).toContain('stable');
  await viewport.evaluate((element) => {
    element.scrollTop = 500;
  });
  await expect.poll(async () => viewport.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  expect(await viewport.evaluate((element) => element.clientWidth)).toBe(width);
  await expect(header).toBeVisible();
});

test('keeps table controls outside the bounded horizontal scroll owner', async ({page}) => {
  const table = page.locator('#geometry-table');
  const controls = page.locator('#geometry-controls');
  const viewport = table.locator('[part="viewport"]');

  await expect(controls).toBeVisible();
  await expect(viewport).toBeAttached();
  expect(await controls.evaluate((element) => element.contains(document.querySelector('#geometry-table')))).toBe(false);

  const geometry = await page.evaluate(() => {
    const cardElement = document.querySelector<HTMLElement>('#geometry-table-card');
    const tableElement = document.querySelector<HTMLElement>('#geometry-table');
    const viewportElement = tableElement?.shadowRoot?.querySelector<HTMLElement>('[part="viewport"]');

    if (!cardElement || !tableElement || !viewportElement) {
      throw new Error('table geometry fixture missing');
    }

    return {
      cardClientWidth: cardElement.clientWidth,
      cardScrollWidth: cardElement.scrollWidth,
      documentClientWidth: document.documentElement.clientWidth,
      documentScrollWidth: document.documentElement.scrollWidth,
      tableClientWidth: tableElement.clientWidth,
      viewportClientWidth: viewportElement.clientWidth,
      viewportScrollWidth: viewportElement.scrollWidth,
      viewportOverflowX: getComputedStyle(viewportElement).overflowX,
    };
  });

  expect(geometry.viewportScrollWidth).toBeGreaterThan(geometry.viewportClientWidth);
  expect(geometry.viewportOverflowX).toBe('auto');
  expect(geometry.cardScrollWidth).toBeLessThanOrEqual(geometry.cardClientWidth);
  expect(geometry.documentScrollWidth).toBeLessThanOrEqual(geometry.documentClientWidth);
  expect(geometry.tableClientWidth).toBe(geometry.viewportClientWidth);
});

test('keeps shared scroll-area scrolling bounded and exposes a visible themed thumb', async ({page}) => {
  const area = page.locator('#geometry-scroll-area');
  // The scroll area is its own viewport; the shadow root only holds the bar layer.
  const bar = area.locator('[part="scrollbar"][data-axis="y"]');
  const thumb = bar.locator('[part="thumb"]');

  await expect(area).toBeAttached();
  await expect.poll(async () => area.evaluate((element) => element.scrollHeight)).toBeGreaterThan(
    await area.evaluate((element) => element.clientHeight),
  );
  await expect.poll(async () => bar.evaluate((element) => getComputedStyle(element).display)).toBe('block');

  await area.evaluate((element) => {
    element.scrollTop = 100;
  });
  await expect.poll(async () => area.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  const thumbColor = await thumb.evaluate((element) => getComputedStyle(element).backgroundColor);

  expect(thumbColor).not.toBe('rgba(0, 0, 0, 0)');
});

test('keeps switch field label and control on one line with a positive gap', async ({page}) => {
  const geometry = await page.evaluate(() => {
    const label = document.querySelector<HTMLElement>('#geometry-field .mndw-field__label');
    const control = document.querySelector<HTMLElement>('#geometry-switch');

    if (!label || !control) {
      throw new Error('field geometry fixture missing');
    }

    const labelRect = label.getBoundingClientRect();
    const controlRect = control.getBoundingClientRect();

    return {
      horizontalGap: controlRect.left - labelRect.right,
      verticalOverlap: controlRect.top - labelRect.bottom,
    };
  });

  expect(geometry.horizontalGap).toBeGreaterThan(0);
  expect(geometry.verticalOverlap).toBeLessThan(0);
});

test('evacuates focus before scroll-out removes focused custom content', async ({page}) => {
  const table = page.locator('#geometry-table');

  const focusedKey = await table.evaluate((element) => {
    const first = element.shadowRoot?.querySelector<HTMLElement>('[part="row"]');

    if (first === null || first === undefined) {
      throw new Error('first row is not mounted');
    }

    first.tabIndex = 0;
    first.focus();

    return first.getAttribute('data-row-key');
  });

  if (focusedKey === null) {
    throw new Error('focused row has no key');
  }

  await table.evaluate((element) => {
    const tableElement = element as HTMLElement & {scrollToRow: (key: string, options: {align: 'start'}) => boolean};

    tableElement.scrollToRow('row-800', {align: 'start'});
  });
  await expect.poll(async () =>
    table.evaluate((element) => {
      const viewport = element.shadowRoot?.querySelector<HTMLElement>('[part="viewport"]');

      return viewport !== null && element.shadowRoot?.activeElement === viewport;
    })
  ).toBe(true);
});

test('centers an icon in a glyph button that sets its own font size and line height', async ({page}) => {
  const geometry = await page.evaluate(() => {
    const host = document.querySelector<HTMLElement>('#geometry-icon-button');
    const part = host?.shadowRoot?.querySelector<HTMLElement>('[part="button"]');
    const icon = host?.querySelector<HTMLElement>('mndw-icon');

    if (!host || !part || !icon) {
      throw new Error('icon button fixture missing');
    }

    const partRect = part.getBoundingClientRect();
    const iconRect = icon.getBoundingClientRect();

    return {
      hostLineHeight: getComputedStyle(host).lineHeight,
      partLineHeight: getComputedStyle(part).lineHeight,
      offset: iconRect.top + iconRect.height / 2 - (partRect.top + partRect.height / 2),
    };
  });

  expect(geometry.partLineHeight).toBe(geometry.hostLineHeight);
  expect(Math.abs(geometry.offset)).toBeLessThanOrEqual(1);
});

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

interface ChartBoxes {
  svg: Box;
  plot: Box;
  value: Box[];
  time: Box[];
}

const chartBoxes = async (page: Page, selector: string): Promise<ChartBoxes> => {
  await expect.poll(async () =>
    page.evaluate((chartSelector) => {
      const axes = document.querySelector(chartSelector)?.shadowRoot?.querySelectorAll('[part="axis"]');

      return axes?.length === 2 && axes[1]?.querySelector('text') !== null;
    }, selector)
  ).toBe(true);

  return page.evaluate((chartSelector) => {
    const root = document.querySelector(chartSelector)?.shadowRoot;
    const axes = root?.querySelectorAll('[part="axis"]');
    const svg = root?.querySelector('svg');
    const plot = root?.querySelector('rect[fill="transparent"]');

    if (!axes || !svg || !plot) {
      throw new Error('chart geometry fixture missing');
    }

    const box = (node: Element): Box => {
      const {left, right, top, bottom} = node.getBoundingClientRect();

      return {left, right, top, bottom};
    };
    const labels = (axis: Element | undefined): Box[] => {
      return [...axis?.querySelectorAll('text') ?? []].filter((node) => node.textContent !== '').map(box);
    };

    return {svg: box(svg), plot: box(plot), value: labels(axes[0]), time: labels(axes[1])};
  }, selector);
};

const insideSvg = (boxes: Box[], svg: Box): boolean => {
  return boxes.every((item) =>
    item.left >= svg.left - 0.5 && item.right <= svg.right + 0.5 && item.top >= svg.top - 0.5
    && item.bottom <= svg.bottom + 0.5
  );
};

const overlapping = (boxes: Box[]): boolean => {
  const ordered = [...boxes].sort((first, second) => first.left - second.left);

  return ordered.some((item, index) => index > 0 && item.left < (ordered[index - 1]?.right ?? 0));
};

test.describe('charts at the smallest tx-rx tile (125x133)', () => {
  test('keep the line chart axis labels inside the SVG and apart from the plot', async ({page}) => {
    const {svg, plot, value, time} = await chartBoxes(page, '#geometry-line-chart');

    expect(value.length).toBeGreaterThan(0);
    expect(insideSvg(value, svg)).toBe(true);
    expect(value.every((item) => item.right <= plot.left + 0.5)).toBe(true);
    expect(time.length).toBeGreaterThan(0);
    expect(insideSvg(time, svg)).toBe(true);
    expect(time.every((item) => item.top >= plot.bottom - 0.5)).toBe(true);
    expect(overlapping(time)).toBe(false);
    expect(plot.right).toBeLessThanOrEqual(svg.right + 0.5);
  });

  test('keep the bar chart value labels inside the SVG and draw only time labels that fit', async ({page}) => {
    const {svg, plot, value, time} = await chartBoxes(page, '#geometry-bar-chart');

    expect(value.length).toBeGreaterThan(0);
    expect(insideSvg(value, svg)).toBe(true);
    expect(value.every((item) => item.right <= plot.left + 0.5)).toBe(true);
    expect(time.length).toBeGreaterThan(0);
    expect(insideSvg(time, svg)).toBe(true);
    expect(overlapping(time)).toBe(false);
    expect(plot.right).toBeLessThanOrEqual(svg.right + 0.5);
  });
});

test.describe('the docs bar chart demo (270x150)', () => {
  test('keeps the axis labels inside the SVG and the time labels apart', async ({page}) => {
    const {svg, plot, value, time} = await chartBoxes(page, '#geometry-docs-bar-chart');

    expect(value.length).toBeGreaterThan(0);
    expect(insideSvg(value, svg)).toBe(true);
    expect(value.every((item) => item.right <= plot.left + 0.5)).toBe(true);
    expect(time.length).toBeGreaterThan(0);
    expect(insideSvg(time, svg)).toBe(true);
    expect(overlapping(time)).toBe(false);
  });
});
