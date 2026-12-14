import {type Page, expect, test} from '@playwright/test';

test.beforeEach(async ({page}) => {
  await page.goto('/e2e/fixtures/geometry.html');
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
});

const selectedTabIsVisible = (page: Page): Promise<boolean> => {
  return page.evaluate(() => {
    const tabs = document.querySelector<HTMLElement>('#geometry-tabs');
    const tablist = tabs?.shadowRoot?.querySelector<HTMLElement>('[part=tablist]');
    const selected = tabs?.querySelector<HTMLElement>('mndw-tab[aria-selected=true]');

    if (!tablist || !selected) {
      return false;
    }

    const listRect = tablist.getBoundingClientRect();
    const selectedRect = selected.getBoundingClientRect();
    const visibleLeft = listRect.left + tablist.clientLeft;
    const visibleRight = visibleLeft + tablist.clientWidth;

    return selectedRect.left >= visibleLeft - 1 && selectedRect.right <= visibleRight + 1;
  });
};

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
      tableBorderBoxWidth: tableElement.getBoundingClientRect().width,
      viewportBorderBoxWidth: viewportElement.getBoundingClientRect().width,
      viewportScrollWidth: viewportElement.scrollWidth,
      viewportOverflowX: getComputedStyle(viewportElement).overflowX,
    };
  });

  expect(geometry.viewportScrollWidth).toBeGreaterThan(geometry.viewportClientWidth);
  expect(geometry.viewportOverflowX).toBe('auto');
  expect(geometry.cardScrollWidth).toBeLessThanOrEqual(geometry.cardClientWidth);
  expect(geometry.documentScrollWidth).toBeLessThanOrEqual(geometry.documentClientWidth);
  expect(geometry.tableBorderBoxWidth).toBe(geometry.viewportBorderBoxWidth);
});

test.describe('touch-sized selectable table', () => {
  test('gives row controls 44px targets and keeps plain data rows dense', async ({page}) => {
    await page.setViewportSize({width: 600, height: 900});

    const geometry = await page.evaluate(async () => {
      type Row = {id: string; name: string};
      type TableElement = HTMLElement & {
        columns: Array<{id: string; label: string; accessor: (row: Row) => string; sortable?: boolean}>;
        rows: Row[];
        rowKey: string;
        selectable: boolean;
        expandable: boolean;
        columnMenu: boolean;
        updateComplete: Promise<unknown>;
      };
      const card = document.createElement('section');

      card.style.cssText = 'width: 480px; max-width: 100%;';
      document.body.append(card);

      const createTable = async (id: string, controls: boolean): Promise<TableElement> => {
        const table = document.createElement('mndw-table') as TableElement;

        table.id = id;
        table.setAttribute('data-mndw-density', 'touch');
        table.columns = [{id: 'name', label: 'Name', accessor: (row) => row.name, sortable: true}];
        table.rows = [{id: 'row-1', name: 'Router'}, {id: 'row-2', name: 'Extender'}];
        table.rowKey = 'id';
        table.selectable = controls;
        table.expandable = controls;
        table.columnMenu = controls;
        card.append(table);
        await table.updateComplete;

        return table;
      };

      const touchTable = await createTable('geometry-touch-table', true);
      const plainTable = await createTable('geometry-plain-table', false);
      const root = touchTable.shadowRoot;
      const row = root?.querySelector<HTMLElement>('[part="row"]');
      const selectCell = row?.querySelector<HTMLElement>('[part~="select-cell"]');
      const sortButton = root?.querySelector<HTMLElement>('[data-sort-column="name"]');
      const sortCell = sortButton?.closest<HTMLElement>('th');
      const headerRow = root?.querySelector<HTMLElement>('[part="header-row"]');
      const expandToggle = row?.querySelector<HTMLElement>('[part="expand-toggle"]');
      const menuTrigger = root?.querySelector<HTMLElement>('[part="column-menu-trigger"]');
      const plainRow = plainTable.shadowRoot?.querySelector<HTMLElement>('[part="row"]');
      const viewport = root?.querySelector<HTMLElement>('[part="viewport"]');

      if (!row || !selectCell || !sortButton || !sortCell || !headerRow || !expandToggle || !menuTrigger
        || !plainRow || !viewport) {
        throw new Error('touch table geometry fixture missing');
      }

      const buttonBox = sortButton.getBoundingClientRect();
      const cellBox = sortCell.getBoundingClientRect();

      return {
        targetToken: getComputedStyle(touchTable).getPropertyValue('--mndw-target-min').trim(),
        headerHeight: headerRow.getBoundingClientRect().height,
        rowHeight: row.getBoundingClientRect().height,
        selectCellHeight: selectCell.getBoundingClientRect().height,
        plainRowHeight: plainRow.getBoundingClientRect().height,
        sortButtonWidth: buttonBox.width,
        sortCellWidth: cellBox.width,
        sortButtonLeft: buttonBox.left,
        sortCellLeft: cellBox.left,
        expandTargetWidth: getComputedStyle(expandToggle, '::after').width,
        expandTargetHeight: getComputedStyle(expandToggle, '::after').height,
        menuTargetWidth: getComputedStyle(menuTrigger, '::after').width,
        menuTargetHeight: getComputedStyle(menuTrigger, '::after').height,
        tableBorderBoxWidth: touchTable.getBoundingClientRect().width,
        viewportBorderBoxWidth: viewport.getBoundingClientRect().width,
      };
    });

    expect(geometry.targetToken).toBe('2.75rem');
    expect(geometry.headerHeight).toBeGreaterThanOrEqual(44);
    expect(geometry.rowHeight).toBeGreaterThanOrEqual(44);
    expect(geometry.selectCellHeight).toBeGreaterThanOrEqual(44);
    expect(geometry.plainRowHeight).toBeLessThan(44);
    expect(geometry.sortButtonWidth).toBeCloseTo(geometry.sortCellWidth, 0);
    expect(geometry.sortButtonLeft).toBeCloseTo(geometry.sortCellLeft, 0);
    expect(Number.parseFloat(geometry.expandTargetWidth)).toBeGreaterThanOrEqual(44);
    expect(Number.parseFloat(geometry.expandTargetHeight)).toBeGreaterThanOrEqual(44);
    expect(Number.parseFloat(geometry.menuTargetWidth)).toBeGreaterThanOrEqual(44);
    expect(Number.parseFloat(geometry.menuTargetHeight)).toBeGreaterThanOrEqual(44);
    expect(geometry.tableBorderBoxWidth).toBe(geometry.viewportBorderBoxWidth);
  });
});

test('keeps overflowing tabs inside a narrow container and the selected tab visible', async ({page}) => {
  await page.setViewportSize({width: 360, height: 800});
  await page.evaluate(() => {
    const card = document.createElement('section');

    card.id = 'geometry-tabs-card';
    card.style.cssText = 'display: flex; width: 240px; box-sizing: border-box; padding: 8px; border: 1px solid #999;';
    card.innerHTML = `
      <mndw-tabs id="geometry-tabs" value="system">
        <mndw-tab id="general">General settings</mndw-tab>
        <mndw-tab id="network">Network settings</mndw-tab>
        <mndw-tab id="wireless">Wireless settings</mndw-tab>
        <mndw-tab id="system">System settings</mndw-tab>
      </mndw-tabs>
    `;
    document.body.append(card);
  });

  await expect.poll(() => selectedTabIsVisible(page)).toBe(true);

  const initialGeometry = await page.evaluate(() => {
    const card = document.querySelector<HTMLElement>('#geometry-tabs-card');
    const tabs = document.querySelector<HTMLElement>('#geometry-tabs');
    const tablist = tabs?.shadowRoot?.querySelector<HTMLElement>('[part=\'tablist\']');

    if (!card || !tabs || !tablist) {
      throw new Error('tabs geometry fixture missing');
    }

    return {
      cardClientWidth: card.clientWidth,
      cardScrollWidth: card.scrollWidth,
      tablistClientWidth: tablist.clientWidth,
      tablistScrollWidth: tablist.scrollWidth,
      tablistScrollLeft: tablist.scrollLeft,
      tabsWidth: tabs.getBoundingClientRect().width,
    };
  });

  expect(initialGeometry.tablistScrollWidth).toBeGreaterThan(initialGeometry.tablistClientWidth);
  expect(initialGeometry.tablistScrollLeft).toBeGreaterThan(0);
  expect(initialGeometry.cardScrollWidth).toBeLessThanOrEqual(initialGeometry.cardClientWidth);
  expect(initialGeometry.tabsWidth).toBeLessThanOrEqual(initialGeometry.cardClientWidth);

  await page.locator('#geometry-tabs').scrollIntoViewIfNeeded();

  const pageScrollBeforeClick = await page.evaluate(() => window.scrollY);

  await page.evaluate(() => {
    const tab = document.querySelector<HTMLElement>('#geometry-tabs mndw-tab#general');

    if (!tab) {
      throw new Error('general tab is missing');
    }

    tab.click();
  });
  await expect(page.locator('#geometry-tabs mndw-tab#general')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => selectedTabIsVisible(page)).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(pageScrollBeforeClick);

  await page.evaluate(() => {
    const tab = document.querySelector<HTMLElement>('#geometry-tabs mndw-tab#general');

    if (!tab) {
      throw new Error('general tab is missing');
    }

    tab.dispatchEvent(new KeyboardEvent('keydown', {key: 'End', bubbles: true, composed: true}));
  });
  await expect(page.locator('#geometry-tabs mndw-tab#system')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => selectedTabIsVisible(page)).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(pageScrollBeforeClick);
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

test.describe('plugins tab at phone widths', () => {
  for (const locale of ['en', 'ru']) {
    for (const width of [360, 414]) {
      test(`shows all four ${locale} filters without sideways overflow at ${width}px`, async ({page}) => {
        await page.setViewportSize({width, height: 900});
        await page.goto(`/e2e/fixtures/geometry.html?locale=${locale}`);
        await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');

        const geometry = await page.evaluate(() => {
          const tab = document.querySelector<HTMLElement>('#geometry-plugin-tab');
          const installed = document.querySelector<HTMLElement>('#geometry-installed');
          const filter = document.querySelector<HTMLElement>('#geometry-plugin-filter');
          const segments = [...document.querySelectorAll<HTMLElement>('#geometry-plugin-filter mndw-segment')];

          if (!tab || !installed || !filter) {
            throw new Error('plugin tab geometry fixture missing');
          }

          const tabRect = tab.getBoundingClientRect();

          return {
            viewportWidth: window.innerWidth,
            documentClientWidth: document.documentElement.clientWidth,
            documentScrollWidth: document.documentElement.scrollWidth,
            tabClientWidth: tab.clientWidth,
            tabScrollWidth: tab.scrollWidth,
            tabLeft: tabRect.left,
            tabRight: tabRect.right,
            installedClientWidth: installed.clientWidth,
            installedScrollWidth: installed.scrollWidth,
            filterClientWidth: filter.clientWidth,
            filterScrollWidth: filter.scrollWidth,
            segmentBoxes: segments.map((segment) => {
              const {left, right, top, bottom} = segment.getBoundingClientRect();

              return {left, right, top, bottom};
            }),
            filterLabels: segments.map((segment) => segment.firstChild?.textContent?.trim() ?? ''),
          };
        });

        expect(geometry.viewportWidth).toBe(width);
        expect(geometry.documentScrollWidth).toBeLessThanOrEqual(geometry.documentClientWidth);
        expect(geometry.tabScrollWidth).toBeLessThanOrEqual(geometry.tabClientWidth);
        expect(geometry.installedScrollWidth).toBeLessThanOrEqual(geometry.installedClientWidth);
        expect(geometry.filterScrollWidth).toBeLessThanOrEqual(geometry.filterClientWidth);
        expect(geometry.segmentBoxes).toHaveLength(4);
        expect(geometry.segmentBoxes.every((box) => box.right > box.left && box.bottom > box.top)).toBe(true);
        expect(geometry.segmentBoxes.every((box) => box.left >= geometry.tabLeft && box.right <= geometry.tabRight))
          .toBe(true);
        expect(geometry.segmentBoxes.every((box) => box.top >= 0)).toBe(true);
        expect(geometry.segmentBoxes.every((box) => box.bottom <= 900)).toBe(true);
        expect(new Set(geometry.segmentBoxes.map((box) => Math.round(box.top))).size).toBe(2);
        expect(geometry.filterLabels).toEqual(
          locale === 'ru'
            ? ['Все', 'Включённые', 'Отключённые', 'Требуют внимания']
            : ['All', 'Enabled', 'Disabled', 'Needs attention'],
        );
      });
    }
  }
});
