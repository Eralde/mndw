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

for (const key of ['row-1', 'row-800']) {
  test(`scrolls ${key} to the top of the free area below a sticky header`, async ({page}) => {
    const table = page.locator('#geometry-table');

    await table.evaluate(
      (element, rowKey) => {
        const tableElement = element as HTMLElement & {
          scrollToRow: (key: string, options: {align: 'start'}) => boolean;
        };

        tableElement.scrollToRow(rowKey, {align: 'start'});
      },
      key,
    );

    // The row starts where the header cells end; a row of the list before the scroll stands far below, a hidden one above.
    await expect.poll(async () =>
      table.evaluate(
        (element, rowKey) => {
          const root = element.shadowRoot;
          const row = root?.querySelector(`[part="row"][data-row-key="${rowKey}"]`);
          const headerCell = root?.querySelector('[part~="header-cell"]');

          return row && headerCell
            ? Math.abs(Math.round(row.getBoundingClientRect().top - headerCell.getBoundingClientRect().bottom))
            : null;
        },
        key,
      )
    ).toBeLessThanOrEqual(3);
  });
}

test('reserves the scrollbar gutter and keeps sticky header visible during vertical scroll', async ({page}) => {
  const table = page.locator('#geometry-table');
  const viewport = table.locator('[part="viewport"]');
  const header = table.locator('[part="header-row"]');
  const width = await viewport.evaluate((element) => element.clientWidth);
  const reservation = await viewport.evaluate((element) => {
    const probe = document.createElement('div');

    probe.style.width = 'var(--mndw-scrollbar-gutter)';

    element.append(probe);

    const gutter = probe.getBoundingClientRect().width;

    probe.remove();

    element.scrollLeft = element.scrollWidth;

    const tableRight = element.querySelector('[part="table"]')?.getBoundingClientRect().right ?? Number.NaN;

    return {
      gutter,
      paddingInlineEnd: Number.parseFloat(getComputedStyle(element).paddingInlineEnd),
      clearance: element.getBoundingClientRect().right - tableRight,
    };
  });

  expect(reservation.gutter).toBeGreaterThan(0);
  expect(reservation.paddingInlineEnd).toBeCloseTo(reservation.gutter, 1);
  // Scrolled fully to the end, the table stops short of the bar instead of running under it.
  expect(reservation.clearance).toBeGreaterThanOrEqual(reservation.gutter - 1);
  await viewport.evaluate((element) => {
    element.scrollLeft = 0;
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
      viewportClientWidth: viewportElement.clientWidth,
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

interface TouchTableGeometry {
  targetToken: string;
  headerHeight: number;
  unsortableHeaderHeight: number;
  rowHeight: number;
  selectCellHeight: number;
  plainRowHeight: number;
  sortButtonWidth: number;
  sortButtonHeight: number;
  sortCellHeight: number;
  sortCellWidth: number;
  sortButtonLeft: number;
  sortCellLeft: number;
  sortButtonTop: number;
  sortCellTop: number;
  sortCellPadding: string;
  expandTargetWidth: string;
  expandTargetHeight: string;
  menuTargetWidth: string;
  menuTargetHeight: string;
  toolbarHeight: number;
  desktopTargetToken: string;
  desktopHeaderHeight: number;
  desktopRowHeight: number;
  tableBorderBoxWidth: number;
  viewportBorderBoxWidth: number;
  boundedTableBorderBoxWidth: number;
  boundedViewportBorderBoxWidth: number;
  boundedViewportPaddingInlineEnd: number;
  boundedViewportGutter: number;
}

const mountTouchTableGeometry = async (): Promise<void> => {
  interface Row {
    id: string;
    name: string;
  }

  interface TableElement extends HTMLElement {
    columns: Array<{id: string; label: string; accessor: (row: Row) => string; sortable?: boolean}>;
    rows: Row[];
    rowKey: string;
    selectable: boolean;
    expandable: boolean;
    columnMenu: boolean;
    updateComplete: Promise<unknown>;
  }

  const card = document.createElement('section');

  card.style.cssText = 'width: 480px; max-width: 100%;';

  document.body.append(card);

  const createTable = async (
    id: string,
    controls: boolean,
    density: 'touch' | 'default' = 'touch',
    sortable: boolean = true,
  ): Promise<TableElement> => {
    const table = document.createElement('mndw-table') as unknown as TableElement;

    table.id = id;

    if (density === 'touch') {
      table.setAttribute('data-mndw-density', density);
    }

    table.columns = [{id: 'name', label: 'Name', accessor: (row) => row.name, sortable}];
    table.rows = [{id: 'row-1', name: 'Router'}, {id: 'row-2', name: 'Extender'}];
    table.rowKey = 'id';
    table.selectable = controls;
    table.expandable = controls;
    table.columnMenu = controls;

    card.append(table);
    await table.updateComplete;

    return table;
  };

  await createTable('geometry-touch-table', true);
  await createTable('geometry-plain-table', false, 'touch');
  await createTable('geometry-unsortable-table', false, 'touch', false);
  await createTable('geometry-desktop-table', true, 'default');
};

const readTouchTableGeometry = (): TouchTableGeometry => {
  const touchTable = document.querySelector<HTMLElement>('#geometry-touch-table');
  const plainTable = document.querySelector<HTMLElement>('#geometry-plain-table');
  const unsortableTable = document.querySelector<HTMLElement>('#geometry-unsortable-table');
  const desktopTable = document.querySelector<HTMLElement>('#geometry-desktop-table');
  const boundedTable = document.querySelector<HTMLElement>('#geometry-table');
  const root = touchTable?.shadowRoot;
  const desktopRoot = desktopTable?.shadowRoot;
  const boundedViewport = boundedTable?.shadowRoot?.querySelector<HTMLElement>('[part="viewport"]');
  const viewport = root?.querySelector<HTMLElement>('[part="viewport"]');
  const headerRow = root?.querySelector<HTMLElement>('[part="header-row"]');
  const row = root?.querySelector<HTMLElement>('[part="row"]');
  const selectCell = row?.querySelector<HTMLElement>('[part~="select-cell"]');
  const sortButton = root?.querySelector<HTMLElement>('[data-sort-column="name"]');
  const sortCell = sortButton?.closest<HTMLElement>('th');
  const expandToggle = row?.querySelector<HTMLElement>('[part="expand-toggle"]');
  const menuTrigger = root?.querySelector<HTMLElement>('[part="column-menu-trigger"]');
  const toolbar = root?.querySelector<HTMLElement>('[part="toolbar"]');
  const plainRow = plainTable?.shadowRoot?.querySelector<HTMLElement>('[part="row"]');
  const unsortableHeaderRow = unsortableTable?.shadowRoot?.querySelector<HTMLElement>('[part="header-row"]');
  const desktopRow = desktopRoot?.querySelector<HTMLElement>('[part="row"]');
  const desktopHeaderRow = desktopRoot?.querySelector<HTMLElement>('[part="header-row"]');

  if (
    !touchTable || !desktopTable || !boundedTable || !boundedViewport || !root || !row || !selectCell || !sortButton
    || !sortCell || !headerRow
    || !expandToggle || !menuTrigger || !toolbar || !plainRow || !unsortableHeaderRow || !desktopRow
    || !desktopHeaderRow || !viewport
  ) {
    throw new Error('touch table geometry fixture missing');
  }

  const buttonBox = sortButton.getBoundingClientRect();
  const cellBox = sortCell.getBoundingClientRect();
  // The core declares the gutter on the viewport; a child sized by it shows the width in pixels.
  const gutterProbe = document.createElement('div');

  gutterProbe.style.width = 'var(--mndw-scrollbar-gutter)';

  boundedViewport.append(gutterProbe);

  const boundedViewportGutter = gutterProbe.getBoundingClientRect().width;

  gutterProbe.remove();

  return {
    targetToken: getComputedStyle(touchTable)
      .getPropertyValue('--mndw-target-min')
      .trim(),
    headerHeight: headerRow.getBoundingClientRect().height,
    unsortableHeaderHeight: unsortableHeaderRow.getBoundingClientRect().height,
    rowHeight: row.getBoundingClientRect().height,
    selectCellHeight: selectCell.getBoundingClientRect().height,
    plainRowHeight: plainRow.getBoundingClientRect().height,
    sortButtonWidth: buttonBox.width,
    sortButtonHeight: buttonBox.height,
    sortCellHeight: cellBox.height,
    sortCellWidth: cellBox.width,
    sortButtonLeft: buttonBox.left,
    sortCellLeft: cellBox.left,
    sortButtonTop: buttonBox.top,
    sortCellTop: cellBox.top,
    sortCellPadding: getComputedStyle(sortCell).padding,
    expandTargetWidth: getComputedStyle(expandToggle, '::after').width,
    expandTargetHeight: getComputedStyle(expandToggle, '::after').height,
    menuTargetWidth: getComputedStyle(menuTrigger, '::after').width,
    menuTargetHeight: getComputedStyle(menuTrigger, '::after').height,
    toolbarHeight: toolbar.getBoundingClientRect().height,
    desktopTargetToken: getComputedStyle(desktopTable)
      .getPropertyValue('--mndw-target-min')
      .trim(),
    desktopHeaderHeight: desktopHeaderRow.getBoundingClientRect().height,
    desktopRowHeight: desktopRow.getBoundingClientRect().height,
    tableBorderBoxWidth: touchTable.getBoundingClientRect().width,
    viewportBorderBoxWidth: viewport.getBoundingClientRect().width,
    boundedTableBorderBoxWidth: boundedTable.getBoundingClientRect().width,
    boundedViewportBorderBoxWidth: boundedViewport.getBoundingClientRect().width,
    boundedViewportPaddingInlineEnd: Number.parseFloat(getComputedStyle(boundedViewport).paddingInlineEnd),
    boundedViewportGutter,
  };
};

const expectTouchTableGeometry = (geometry: TouchTableGeometry): void => {
  expect(geometry.targetToken).toBe('2.75rem');
  expect(geometry.headerHeight).toBeGreaterThanOrEqual(44);
  expect(geometry.unsortableHeaderHeight).toBeGreaterThanOrEqual(44);
  expect(geometry.rowHeight).toBeGreaterThanOrEqual(44);
  expect(geometry.selectCellHeight).toBeGreaterThanOrEqual(44);
  expect(geometry.plainRowHeight).toBeLessThan(44);
  expect(geometry.toolbarHeight).toBeGreaterThanOrEqual(44);
  expect(geometry.sortButtonWidth).toBeCloseTo(geometry.sortCellWidth, 0);
  expect(geometry.sortButtonLeft).toBeCloseTo(geometry.sortCellLeft, 0);
  expect(geometry.sortCellPadding).toBe('0px');
  expect(geometry.sortButtonHeight).toBeGreaterThanOrEqual(44);
  expect(Math.abs(geometry.sortButtonHeight - geometry.sortCellHeight)).toBeLessThanOrEqual(1);
  expect(Math.abs(geometry.sortButtonTop - geometry.sortCellTop)).toBeLessThanOrEqual(1);
  expect(Number.parseFloat(geometry.expandTargetWidth)).toBeGreaterThanOrEqual(44);
  expect(Number.parseFloat(geometry.expandTargetHeight)).toBeGreaterThanOrEqual(44);
  expect(Number.parseFloat(geometry.menuTargetWidth)).toBeGreaterThanOrEqual(44);
  expect(Number.parseFloat(geometry.menuTargetHeight)).toBeGreaterThanOrEqual(44);
  expect(geometry.desktopTargetToken).toBe('0px');
  expect(Math.round(geometry.desktopHeaderHeight)).toBe(37);
  expect(Math.round(geometry.desktopRowHeight)).toBe(42);
  expect(geometry.tableBorderBoxWidth).toBe(geometry.viewportBorderBoxWidth);
  expect(geometry.boundedViewportGutter).toBeGreaterThan(0);
  expect(geometry.boundedViewportPaddingInlineEnd).toBeCloseTo(geometry.boundedViewportGutter, 1);
  expect(geometry.boundedTableBorderBoxWidth).toBe(geometry.boundedViewportBorderBoxWidth);
};

interface AncestorDensityGeometry {
  targetToken: string;
  pointerCoarse: boolean;
  headerHeight: number;
  rowHeight: number;
  selectCellHeight: number;
  sortButtonWidth: number;
  sortButtonHeight: number;
  sortCellWidth: number;
}

const mountAncestorDensityTable = async (density: string): Promise<void> => {
  if (density !== 'touch' && density !== 'compact') {
    throw new Error('unsupported ancestor density');
  }

  interface Row {
    id: string;
    name: string;
  }

  interface TableElement extends HTMLElement {
    columns: Array<{id: string; label: string; accessor: (row: Row) => string; sortable: boolean}>;
    rows: Row[];
    rowKey: string;
    selectable: boolean;
    expandable: boolean;
    columnMenu: boolean;
    updateComplete: Promise<unknown>;
  }

  const root = document.createElement('section');

  root.id = 'geometry-density-root';

  root.setAttribute('data-mndw-density', density);

  root.style.cssText = 'width: 480px; max-width: 100%;';

  const table = document.createElement('mndw-table') as unknown as TableElement;

  table.id = 'geometry-density-table';
  table.columns = [{id: 'name', label: 'Name', accessor: (row) => row.name, sortable: true}];
  table.rows = [{id: 'row-1', name: 'Router'}];
  table.rowKey = 'id';
  table.selectable = true;
  table.expandable = true;
  table.columnMenu = true;

  root.append(table);
  document.body.append(root);
  await table.updateComplete;
};

const readAncestorDensityGeometry = (): AncestorDensityGeometry => {
  const table = document.querySelector<HTMLElement>('#geometry-density-table');
  const root = table?.shadowRoot;
  const header = root?.querySelector<HTMLElement>('[part="header-row"]');
  const row = root?.querySelector<HTMLElement>('[part="row"]');
  const selectCell = row?.querySelector<HTMLElement>('[part~="select-cell"]');
  const sortButton = root?.querySelector<HTMLElement>('[data-sort-column="name"]');
  const sortCell = sortButton?.closest<HTMLElement>('th');

  if (!table || !header || !row || !selectCell || !sortButton || !sortCell) {
    throw new Error('ancestor density table geometry missing');
  }

  const targetToken = getComputedStyle(table).getPropertyValue('--mndw-target-min');

  return {
    targetToken: targetToken.trim(),
    pointerCoarse: matchMedia('(pointer: coarse)').matches,
    headerHeight: header.getBoundingClientRect().height,
    rowHeight: row.getBoundingClientRect().height,
    selectCellHeight: selectCell.getBoundingClientRect().height,
    sortButtonWidth: sortButton.getBoundingClientRect().width,
    sortButtonHeight: sortButton.getBoundingClientRect().height,
    sortCellWidth: sortCell.getBoundingClientRect().width,
  };
};

test('sizes selectable table controls for touch and preserves fine-pointer geometry', async ({page}) => {
  await page.setViewportSize({width: 600, height: 900});
  await page.evaluate(mountTouchTableGeometry);
  expectTouchTableGeometry(await page.evaluate(readTouchTableGeometry));
});

test('inherits table density from ancestor roots across pointer modes', async ({browser, page}) => {
  await page.setViewportSize({width: 600, height: 900});
  expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(false);
  await page.evaluate(mountAncestorDensityTable, 'touch');

  const touchRootGeometry = await page.evaluate(readAncestorDensityGeometry);

  expect(touchRootGeometry.targetToken).toBe('2.75rem');
  expect(touchRootGeometry.pointerCoarse).toBe(false);
  expect(touchRootGeometry.headerHeight).toBeGreaterThanOrEqual(44);
  expect(touchRootGeometry.rowHeight).toBeGreaterThanOrEqual(44);
  expect(touchRootGeometry.selectCellHeight).toBeGreaterThanOrEqual(44);
  expect(touchRootGeometry.sortButtonWidth).toBeCloseTo(touchRootGeometry.sortCellWidth, 0);
  expect(touchRootGeometry.sortButtonHeight).toBeGreaterThanOrEqual(44);

  const context = await browser.newContext({
    viewport: {width: 600, height: 900},
    isMobile: true,
    hasTouch: true,
  });

  try {
    const touchPage = await context.newPage();

    await touchPage.goto(await page.evaluate(() => location.href));
    await expect(touchPage.locator('html')).toHaveAttribute('data-ready', 'true');
    expect(await touchPage.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    await touchPage.evaluate(mountAncestorDensityTable, 'compact');

    const compactRootGeometry = await touchPage.evaluate(readAncestorDensityGeometry);

    expect(compactRootGeometry.targetToken).toBe('0px');
    expect(compactRootGeometry.pointerCoarse).toBe(true);
    expect(Math.round(compactRootGeometry.headerHeight)).toBe(37);
    expect(Math.round(compactRootGeometry.rowHeight)).toBe(42);
    expect(compactRootGeometry.sortButtonWidth).toBeCloseTo(compactRootGeometry.sortCellWidth, 0);
  } finally {
    await context.close();
  }
});

/** The gap between the middle of the select-all check box and the middle of the heading beside it, per table. */
const mountSelectAllTables = async (): Promise<Array<{label: string; gap: number}>> => {
  interface TableElement extends HTMLElement {
    columns: Array<{id: string; label: string; accessor: (row: {id: string}) => string; sortable: boolean}>;
    rows: Array<{id: string}>;
    rowKey: string;
    selectable: boolean;
    updateComplete: Promise<unknown>;
  }

  const gaps: Array<{label: string; gap: number}> = [];

  for (const density of ['default', 'touch']) {
    for (const size of ['100%', '200%']) {
      for (const sticky of [false, true]) {
        document.documentElement.style.fontSize = size;

        const card = document.createElement('section');
        const table = document.createElement('mndw-table') as unknown as TableElement;

        card.style.width = '480px';

        if (density === 'touch') {
          card.setAttribute('data-mndw-density', 'touch');
        }

        table.columns = [{id: 'name', label: 'Package', accessor: (row) => row.id, sortable: true}];
        table.rows = [{id: 'htop'}];
        table.rowKey = 'id';
        table.selectable = true;

        table.toggleAttribute('sticky-header', sticky);

        card.append(table);
        document.body.append(card);
        await table.updateComplete;

        const checkbox = table.shadowRoot?.querySelector('thead mndw-checkbox');
        const heading = table.shadowRoot?.querySelector('thead [data-sort-column]');
        const label = heading && document.createTreeWalker(heading, NodeFilter.SHOW_TEXT).nextNode();

        if (!checkbox || !label) {
          throw new Error('select-all table missing');
        }

        const range = document.createRange();

        range.selectNodeContents(label);

        const box = checkbox.getBoundingClientRect();
        const words = range.getBoundingClientRect();

        gaps.push({
          label: `${density}, text ${size}, sticky ${sticky}`,
          gap: (box.top + box.bottom) / 2 - (words.top + words.bottom) / 2,
        });
        card.remove();
      }
    }
  }

  document.documentElement.style.fontSize = '';

  return gaps;
};

test('puts the select-all check box on the middle of the heading beside it', async ({page}) => {
  for (const {label, gap} of await page.evaluate(mountSelectAllTables)) {
    expect(Math.abs(gap), label).toBeLessThanOrEqual(1);
  }
});

const SELECT_SHEET_URL = '/e2e/fixtures/sheet.html?count=80';

/** The gaps between the first row of an open select panel and the two edges of the panel, and the bar's width. */
const readSelectRowGaps = async (page: Page): Promise<{left: number; right: number; bar: number}> => {
  await page.goto(SELECT_SHEET_URL);
  await expect(page.locator('html')).toHaveAttribute('data-ready', 'true');
  await page.locator('mndw-select [part="trigger"]').click();
  await expect(page.locator('mndw-select-panel [role="option"]').first()).toBeVisible();

  return page.evaluate(() => {
    const panel = document.querySelector('mndw-select-panel')?.getBoundingClientRect();
    const row = document.querySelector('mndw-select-panel')?.shadowRoot?.querySelector('[role="option"]')
      ?.getBoundingClientRect();
    const probe = document.createElement('div');

    probe.style.width = 'var(--mndw-scrollbar-size)';

    document.body.append(probe);

    const bar = probe.getBoundingClientRect().width;

    probe.remove();

    if (!panel || !row) {
      throw new Error('select panel fixture missing');
    }

    return {left: row.left - panel.left, right: panel.right - row.right, bar};
  });
};

test('keeps room for the drawn bar in a select panel and gives it back where the bar is native', async ({browser, page}) => {
  for (const width of [375, 1280]) {
    await page.setViewportSize({width, height: 667});

    const gaps = await readSelectRowGaps(page);

    expect(gaps.right - gaps.left).toBeCloseTo(gaps.bar, 0);
  }

  const context = await browser.newContext({
    viewport: {width: 375, height: 667},
    isMobile: true,
    hasTouch: true,
  });

  try {
    const touchPage = await context.newPage();
    const gaps = await readSelectRowGaps(touchPage);

    expect(await touchPage.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    expect(gaps.left).toBeGreaterThan(0);
    expect(gaps.right).toBeCloseTo(gaps.left, 0);
  } finally {
    await context.close();
  }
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
    page.evaluate(
      (chartSelector) => {
        const axes = document.querySelector(chartSelector)?.shadowRoot?.querySelectorAll('[part="axis"]');

        return axes?.length === 2 && axes[1]?.querySelector('text') !== null;
      },
      selector,
    )
  ).toBe(true);

  return page.evaluate(
    (chartSelector) => {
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
    },
    selector,
  );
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

interface SegmentedGridCase {
  labels: string[];
  size: string;
  root: number;
  boxWidth: number;
}

const measureSegmentedGrid = (page: Page, input: SegmentedGridCase) => {
  return page.evaluate(
    async ({labels, size, root, boxWidth}) => {
      document.documentElement.style.fontSize = `${root}%`;

      const box = document.createElement('div');
      const group = document.createElement('mndw-segmented') as HTMLElement & {updateComplete: Promise<boolean>};

      box.style.width = `${boxWidth}px`;

      group.setAttribute('layout', 'grid');
      group.setAttribute('size', size);

      for (const [index, text] of labels.entries()) {
        const segment = document.createElement('mndw-segment');

        segment.setAttribute('value', String(index));

        segment.textContent = text;

        group.append(segment);
      }

      box.append(group);
      document.body.append(box);

      await Promise.all([group, ...group.children].map((element) => (element as typeof group).updateComplete));

      return [...group.children].map((segment) => {
        const host = segment.getBoundingClientRect();
        const part = segment.shadowRoot?.querySelector<HTMLElement>('[part=segment]');
        const range = document.createRange();
        const lines = new Map<number, number[]>();

        range.selectNodeContents(segment);

        for (const {left, right, top} of range.getClientRects()) {
          const line = lines.get(Math.round(top)) ?? [Infinity, -Infinity];

          lines.set(Math.round(top), [Math.min(line[0] ?? left, left), Math.max(line[1] ?? right, right)]);
        }

        const inner = part?.getBoundingClientRect() ?? host;
        const middle = (inner.left + inner.right) / 2;

        return {
          host: {left: host.left, right: host.right, top: host.top, height: host.height},
          part: {left: inner.left, right: inner.right, top: inner.top, height: inner.height},
          overflow: (part?.scrollWidth ?? 0) - (part?.clientWidth ?? 0),
          offCenter: Math.max(
            ...[...lines.values()].map(([left = 0, right = 0]) => Math.abs((left + right) / 2 - middle)),
          ),
        };
      });
    },
    input,
  );
};

test.describe('segmented grid at phone widths', () => {
  const cases = [
    {name: 'two short labels', size: 'md', root: 100, labels: ['Busier', 'Both']},
    {name: 'one label that wraps', size: 'md', root: 100, labels: ['Only the busier one of the bands', 'Both']},
    {name: 'an odd number of choices', size: 'md', root: 100, labels: ['Day', 'Week', 'A very long month label']},
    {name: 'the small size', size: 'sm', root: 100, labels: ['Only the busier one of the bands', 'Both']},
    {name: 'text at 200 % with long words', size: 'md', root: 200, labels: ['Самый загруженный', 'Одновременно']},
  ];

  for (const width of [320, 375]) {
    for (const item of cases) {
      test(`fills each cell with its colored part for ${item.name} at ${width}px`, async ({page}) => {
        await page.setViewportSize({width, height: 900});

        const cells = await measureSegmentedGrid(
          page,
          {labels: item.labels, size: item.size, root: item.root, boxWidth: width},
        );

        const widths = cells.map((cell) => cell.part.right - cell.part.left);

        for (const cell of cells) {
          // The colored part is the whole cell, not only as wide as its text.
          expect(cell.part.left).toBeCloseTo(cell.host.left, 0);
          expect(cell.part.right).toBeCloseTo(cell.host.right, 0);
          expect(cell.part.top).toBeCloseTo(cell.host.top, 0);
          expect(cell.part.height).toBeCloseTo(cell.host.height, 0);
          // A word longer than the cell breaks inside it and never runs into the next cell.
          expect(cell.overflow).toBeLessThanOrEqual(0);
          // Wrapped lines sit in the middle of the cell.
          expect(cell.offCenter).toBeLessThanOrEqual(1);
        }

        // Both halves are equally wide, and a wrapping label does not make one taller.
        expect(widths[0]).toBeCloseTo(widths[1] ?? 0, 0);
        expect(cells[0]?.part.height).toBeCloseTo(cells[1]?.part.height ?? 0, 0);
        // The last of an odd number of choices takes the left cell of its own row.
        expect(widths[2] ?? widths[0]).toBeCloseTo(widths[0] ?? 0, 0);
      });
    }
  }
});
