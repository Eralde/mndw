// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {defineComponents, resetUiTestState} from '../testing/index.js';
import {column} from './table-builder.js';
import {describePinnedOverflow, pinnedWidthToPx} from './table-pinned-width.js';
import {MNDW_TABLE_TAG, MndwTable} from './table.js';
import {type FakeTableGeometryProvider, createFakeTableGeometryProvider} from './table-test-geometry.js';

interface Row {
  id: string;
  name: string;
}

defineComponents([MNDW_TABLE_TAG, MndwTable]);

afterEach(() => {
  resetUiTestState();
  vi.restoreAllMocks();
});

describe('pinned width conversion and overflow', () => {
  it('converts px, rem and em and leaves relative units unknown', () => {
    expect(pinnedWidthToPx('192px')).toBe(192);
    expect(pinnedWidthToPx('12rem')).toBe(192);
    expect(pinnedWidthToPx('2.5em')).toBe(40);
    expect(pinnedWidthToPx('30%')).toBeUndefined();
    expect(pinnedWidthToPx('calc(10px + 2rem)')).toBeUndefined();
  });

  it('reports a run wider than half of the table, counting utility columns, and nothing at exactly half', () => {
    const run = [{id: 'name', width: '150px'}];

    expect(describePinnedOverflow(run, 0, 300)).toBeNull();
    expect(describePinnedOverflow(run, 0, 299)?.message).toContain('"name" 150px');
    expect(describePinnedOverflow(run, 40, 300)?.message).toContain('plus 40 px');
    expect(describePinnedOverflow(run, 0, 0)).toBeNull();
    expect(describePinnedOverflow([{id: 'name', width: '50%'}], 0, 100)).toBeNull();
  });
});

describe('MndwTable pinned columns wider than half of the table', () => {
  function makeTable(
    tableWidth: number,
    widths: readonly string[] = ['12rem'],
  ): {el: MndwTable<Row>; provider: FakeTableGeometryProvider} {
    const provider = createFakeTableGeometryProvider({
      viewport: {width: tableWidth, height: 200},
      header: {width: tableWidth, height: 32},
      rowHeights: new Map(),
      defaultSummaryHeight: 40,
      defaultDetailHeight: 160,
      scrollTop: 0,
    });
    const el = new MndwTable<Row>(provider);

    el.columns = [
      ...widths.map((width, index) =>
        column<Row>()({
          id: `pin${index}`,
          label: `Pin ${index}`,
          accessor: (row: Row) => row.name,
          sticky: 'start',
          width,
        })
      ),
      column<Row>()({id: 'rest', label: 'Rest', accessor: (row: Row) => row.name}),
    ];
    el.rows = [{id: 'a', name: 'Alpha'}];
    el.rowKey = 'id';
    el.label = 'Clients';
    el.columnMenu = false;

    document.body.append(el);

    return {el, provider};
  }

  const viewportOf = (el: MndwTable<Row>): Element => {
    const viewport = el.shadowRoot?.querySelector('[part="viewport"]');

    if (viewport === null || viewport === undefined) {
      throw new Error('missing viewport');
    }

    return viewport;
  };

  it('warns once, naming the table, the columns and the widths, and keeps the pinning', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {el} = makeTable(300, ['12rem', '4rem']);

    await el.updateComplete;
    expect(warn).toHaveBeenCalledOnce();

    const text = String(warn.mock.calls[0][0]);

    expect(text).toContain('"Clients"');
    expect(text).toContain('"pin0" 12rem, "pin1" 4rem');
    expect(text).toContain('256 px of 300 px');
    expect(el.hasAttribute('data-mndw-sticky-inactive')).toBe(false);
    expect(el.shadowRoot?.querySelector('[part~="cell"].pinned')).not.toBeNull();
  });

  it('does not warn when the pinned run fits in half of the table', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {el} = makeTable(400);

    await el.updateComplete;
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not warn again on later resizes of the same pinned columns', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {el, provider} = makeTable(500);

    await el.updateComplete;
    expect(warn).not.toHaveBeenCalled();

    provider.setViewportContentWidth(300);
    provider.deliverResize([viewportOf(el)]);
    provider.setViewportContentWidth(280);
    provider.deliverResize([viewportOf(el)]);
    provider.setViewportContentWidth(500);
    provider.deliverResize([viewportOf(el)]);
    provider.setViewportContentWidth(290);
    provider.deliverResize([viewportOf(el)]);
    expect(warn).toHaveBeenCalledOnce();
  });

  it('warns again when the pinned columns change to another wide set', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {el} = makeTable(300);

    await el.updateComplete;
    expect(warn).toHaveBeenCalledOnce();

    el.columns = [
      column<Row>()({id: 'other', label: 'Other', accessor: (row: Row) => row.name, sticky: 'start', width: '10rem'}),
    ];
    await el.updateComplete;
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[1][0])).toContain('"other" 10rem');
  });

  it('counts the selection column and ignores a table that has no width yet', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const {el, provider} = makeTable(0, ['4rem']);

    await el.updateComplete;
    expect(warn).not.toHaveBeenCalled();

    provider.setViewportContentWidth(200);

    el.selectable = true;
    await el.updateComplete;
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0][0])).toContain('plus 40 px');
  });
});
