// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {defineComponents, layoutReorderList, reorderPointerEvent, resetUiTestState} from '../testing/index.js';
import {MNDW_ICON_TAG, MndwIcon} from '../icon/icon.js';
import {findScrollParent} from '../reorder/edge-scroll.js';
import {MNDW_TABLE_TAG, MndwTable} from './table.js';
import {createTableReorderOptions} from './table-reorder.js';
import type {MndwTableLabels} from './table-types.js';

interface TestRow {
  id: string;
  name: string;
}

const rows: TestRow[] = [
  {id: 'a', name: 'Alpha'},
  {id: 'b', name: 'Beta'},
  {id: 'c', name: 'Gamma'},
];

const labels: MndwTableLabels = {
  selectRow: (name) => `Select ${name}`,
  selectAll: 'Select all',
  sortBy: (name) => `Sort by ${name}`,
  columnMenu: 'Column menu',
  rowFallback: (index) => `Row ${index}`,
  reorderRow: (name) => `Reorder ${name}`,
  moveRowUp: (name) => `Move ${name} up`,
  moveRowDown: (name) => `Move ${name} down`,
  reordered: (name, pos, total) => `${name} moved to ${pos} of ${total}`,
  invalidData: 'Invalid table',
  expandRow: (name) => `Expand ${name}`,
  collapseRow: (name) => `Collapse ${name}`,
};

defineComponents([MNDW_TABLE_TAG, MndwTable], [MNDW_ICON_TAG, MndwIcon]);

afterEach(() => {
  resetUiTestState();
  vi.restoreAllMocks();
});

const makeTable = async (): Promise<MndwTable<TestRow>> => {
  const table = document.createElement(MNDW_TABLE_TAG) as MndwTable<TestRow>;

  table.columns = [{id: 'name', label: 'Name', accessor: (row) => row.name, sortable: true}];
  table.rows = rows;
  table.rowKey = 'id';
  table.reorderable = true;

  document.body.append(table);
  await table.updateComplete;

  return table;
};

const setRect = (element: Element, rect: {top: number; bottom: number; left: number; right: number}): void => {
  Object.defineProperty(
    element,
    'getBoundingClientRect',
    {
      configurable: true,
      value: () => ({...rect, width: rect.right - rect.left, height: rect.bottom - rect.top}),
    },
  );
};

describe('MndwTable reorder controller integration', () => {
  it('dispatches one pointer reorder after release and follows controlled row write-back', async () => {
    const table = await makeTable();
    const tbody = table.shadowRoot?.querySelector<HTMLElement>('tbody');

    if (tbody === undefined || tbody === null) {
      throw new Error('table body missing');
    }

    const intents: Array<{key: string; beforeKey: string | null}> = [];

    table.addEventListener(
      'mndwrowreorder',
      (event) => {
        const {key, beforeKey} = (event as CustomEvent<{key: string; beforeKey: string | null}>).detail;
        const next = [...table.rows];
        const fromIndex = next.findIndex((row) => row.id === key);
        const [moved] = next.splice(fromIndex, 1);
        const beforeIndex = beforeKey === null ? next.length : next.findIndex((row) => row.id === beforeKey);

        intents.push({key, beforeKey});
        next.splice(beforeIndex, 0, moved);

        table.rows = next;
      },
    );

    layoutReorderList(tbody, {rowHeight: 30, gap: 0, width: 400});
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
      callback(0);

      return 1;
    });

    const handle = table.shadowRoot?.querySelector<HTMLElement>('[data-row-key="a"] [data-mndw-reorder-handle]');

    if (handle === null || handle === undefined) {
      throw new Error('reorder handle missing');
    }

    handle.dispatchEvent(reorderPointerEvent('pointerdown', {clientX: 10, clientY: 15}));
    document.dispatchEvent(reorderPointerEvent('pointermove', {clientX: 10, clientY: 60}));
    document.dispatchEvent(reorderPointerEvent('pointerup', {clientX: 10, clientY: 60}));
    await table.updateComplete;
    await Promise.resolve();
    await Promise.resolve();

    expect(intents).toEqual([{key: 'a', beforeKey: 'c'}]);
    expect([...tbody.querySelectorAll<HTMLElement>('[data-mndw-reorder-id]')].map((row) => row.dataset.mndwReorderId))
      .toEqual(['b', 'a', 'c']);
  });

  it('rebuilds the attachment when the tbody is recreated and detaches while sorted', async () => {
    const table = await makeTable();
    const originalBody = table.shadowRoot?.querySelector<HTMLElement>('tbody');

    expect(originalBody?.hasAttribute('data-mndw-reorder-root')).toBe(true);

    table.emptyLabel = 'No rows';
    table.rows = [];
    await table.updateComplete;

    expect(originalBody?.hasAttribute('data-mndw-reorder-root')).toBe(false);

    table.emptyLabel = '';
    table.rows = rows;
    await table.updateComplete;

    const newBody = table.shadowRoot?.querySelector<HTMLElement>('tbody');

    expect(newBody).not.toBe(originalBody);
    expect(newBody?.hasAttribute('data-mndw-reorder-root')).toBe(true);

    table.sort = {columnId: 'name', direction: 'asc'};
    await table.updateComplete;

    expect(table.shadowRoot?.querySelector('[data-mndw-reorder-handle]')).toBeNull();
    expect(newBody?.hasAttribute('data-mndw-reorder-root')).toBe(false);
  });

  it('does not dispatch an event when keyboard pick-up is dropped at the current place', async () => {
    const table = await makeTable();
    const list = table.shadowRoot?.querySelector<HTMLElement>('tbody');
    const handle = table.shadowRoot?.querySelector<HTMLButtonElement>('[data-mndw-reorder-handle]');
    const listener = vi.fn();

    table.addEventListener('mndwrowreorder', listener);
    handle?.click();

    expect(list?.hasAttribute('data-mndw-reorder-active')).toBe(true);

    handle?.click();
    await Promise.resolve();

    expect(listener).not.toHaveBeenCalled();
    expect(list?.hasAttribute('data-mndw-reorder-active')).toBe(false);
  });

  it('marks expanded detail rows as part of their summary row', async () => {
    const table = await makeTable();

    table.expandable = true;
    table.expanded = ['b'];
    table.expandedRenderer = () => ({mount() {}, update() {}, destroy() {}});
    await table.updateComplete;

    expect(table.shadowRoot?.querySelector('[part="detail-row"]')?.getAttribute('data-mndw-reorder-with')).toBe('b');
  });
});

describe('table reorder preview', () => {
  it('copies cell widths and custom slots, clips to the viewport, and removes cloned slot nodes', async () => {
    const table = document.createElement(MNDW_TABLE_TAG) as MndwTable<TestRow>;

    table.columns = [{
      id: 'name',
      label: 'Name',
      width: '560px',
      sticky: 'start',
      renderer: () => ({
        mount: (context) => {
          const label = document.createElement('span');
          const choice = document.createElement('input');

          label.textContent = context.row.name;
          choice.type = 'radio';
          choice.name = 'device-choice';

          context.node.append(label, choice);
        },
        update: () => {},
        destroy: () => {},
      }),
    }];
    table.rows = rows;
    table.rowKey = 'id';
    table.reorderable = true;

    document.body.append(table);
    await table.updateComplete;

    const viewport = table.shadowRoot?.querySelector<HTMLElement>('[part="viewport"]');
    const sourceRow = table.shadowRoot?.querySelector<HTMLElement>('[part="row"]');

    if (viewport === undefined || viewport === null || sourceRow === null || sourceRow === undefined) {
      throw new Error('table preview source missing');
    }

    Object.defineProperty(viewport, 'clientWidth', {configurable: true, value: 320});

    viewport.style.width = '320px';
    viewport.scrollLeft = 90;

    setRect(viewport, {top: 20, bottom: 220, left: 10, right: 330});

    const sourceTable = table.shadowRoot?.querySelector<HTMLTableElement>('table');

    if (sourceTable === null || sourceTable === undefined) {
      throw new Error('table preview table missing');
    }

    sourceTable.style.width = '600px';

    setRect(sourceTable, {top: 10, bottom: 300, left: -80, right: 520});
    setRect(sourceRow, {top: 60, bottom: 90, left: -80, right: 520});

    const sourceCells = [...sourceRow.children];

    (sourceCells[0] as HTMLElement).style.width = '40px';
    (sourceCells[1] as HTMLElement).style.width = '560px';

    setRect(sourceCells[0], {top: 60, bottom: 90, left: 10, right: 50});
    setRect(sourceCells[1], {top: 60, bottom: 90, left: -40, right: 520});

    const options = createTableReorderOptions({
      table,
      list: () => table.shadowRoot?.querySelector('tbody') ?? null,
      viewport: () => viewport,
      header: () => null,
      stickyHeader: () => false,
      labels: () => labels,
      onMove: () => undefined,
    });
    const result = options.preview?.(sourceRow);

    if (result === undefined || result instanceof HTMLElement) {
      throw new Error('table preview cleanup result missing');
    }

    const previewSlot = result.element.querySelector<HTMLSlotElement>('slot');
    const copiedSlotNode = table.querySelector<HTMLElement>(`[slot="${previewSlot?.name}"]`);
    const copiedPinnedCell = result.element.querySelector<HTMLElement>('td.pinned');
    const copiedRadio = copiedSlotNode?.querySelector<HTMLInputElement>('input[type="radio"]');
    const copiedHandleIcon = result.element.querySelector<MndwIcon>('button[part="drag-handle"] mndw-icon');

    expect(result.element.style.width).toBe('320px');
    expect(result.element.style.left).toBe('90px');
    expect(-80 + Number.parseFloat(result.element.style.left)).toBe(10);
    expect(result.element.querySelector('td')?.nextElementSibling).not.toBeNull();
    expect((result.element.querySelectorAll('td')[1] as HTMLElement).style.width).toBe('560px');
    expect(result.element.querySelector('table')?.getAttribute('style')).toContain('translateX(-90px)');
    expect(copiedPinnedCell?.style.position).toBe('static');
    expect(copiedPinnedCell?.style.transform).toBe('translateX(90px)');
    expect(copiedHandleIcon?.getAttribute('name')).toBe('menu');
    expect(copiedRadio?.hasAttribute('name')).toBe(false);
    expect(copiedSlotNode?.getAttribute('aria-hidden')).toBe('true');
    expect(copiedSlotNode?.hasAttribute('inert')).toBe(true);

    result.remove?.();

    expect(copiedSlotNode?.isConnected).toBe(false);
  });

  it('keeps the sticky header out of the drop-line bounds', () => {
    const table = document.createElement('mndw-table');
    const viewport = document.createElement('div');
    const header = document.createElement('tr');

    setRect(viewport, {top: 20, bottom: 220, left: 10, right: 330});
    setRect(header, {top: 20, bottom: 55, left: 10, right: 330});

    const options = createTableReorderOptions({
      table,
      list: () => null,
      viewport: () => viewport,
      header: () => header,
      stickyHeader: () => true,
      labels: () => labels,
      onMove: () => undefined,
    });

    expect(options.lineBounds?.()).toEqual({top: 55, bottom: 220, left: 10, right: 330, width: 320, height: 165});
  });

  it('clips line bounds to an ancestor scroller when the table viewport has no vertical scroll range', () => {
    const scroller = document.createElement('div');
    const table = document.createElement('div');
    const viewport = document.createElement('div');
    const header = document.createElement('tr');
    const list = document.createElement('tbody');

    scroller.style.overflowY = 'auto';

    Object.defineProperties(
      scroller,
      {
        scrollHeight: {configurable: true, value: 500},
        clientHeight: {configurable: true, value: 120},
      },
    );
    Object.defineProperties(
      viewport,
      {
        scrollHeight: {configurable: true, value: 200},
        clientHeight: {configurable: true, value: 200},
      },
    );
    setRect(scroller, {top: 40, bottom: 160, left: 20, right: 280});
    setRect(viewport, {top: 0, bottom: 400, left: 0, right: 360});
    setRect(header, {top: 20, bottom: 55, left: 0, right: 360});
    scroller.append(table);
    table.append(viewport);
    viewport.append(header, list);
    document.body.append(scroller);

    expect(getComputedStyle(scroller).overflowY).toBe('auto');
    expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight);

    const options = createTableReorderOptions({
      table,
      list: () => list,
      viewport: () => viewport,
      header: () => header,
      stickyHeader: () => true,
      labels: () => labels,
      onMove: () => undefined,
    });

    expect(options.scroller).toBeUndefined();
    expect(findScrollParent(list)).toBe(scroller);
    expect(options.lineBounds?.()).toEqual({top: 55, bottom: 160, left: 20, right: 280, width: 260, height: 105});
  });
});
