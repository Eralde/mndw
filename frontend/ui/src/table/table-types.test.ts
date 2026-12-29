// @vitest-environment happy-dom
import {expect, it} from 'vitest';
import {
  DETAIL_COL_ID,
  MNDW_ROW_ACTIVATE_EVENT,
  MNDW_ROW_EXPAND_EVENT,
  type MndwRowActivateDetail,
  type MndwRowExpandDetail,
  type MndwTableProps,
  type ScrollToRowOptions,
} from './table-types.js';

it('exposes table interaction API types and constants', () => {
  expect(MNDW_ROW_EXPAND_EVENT).toBe('mndwrowexpand');
  expect(MNDW_ROW_ACTIVATE_EVENT).toBe('mndwrowactivate');
  expect(DETAIL_COL_ID).toBe('__mndw_detail__');

  const detail: MndwRowExpandDetail = {expanded: ['a']};
  const activate: MndwRowActivateDetail = {key: 'a'};
  const props: MndwTableProps<{id: string}> = {
    columns: [],
    rows: [],
    rowKey: 'id',
    expandable: true,
    expandOn: 'row',
    activateOn: 'row',
    toggleCell: 'trailing',
    toggleAfterColumn: 'id',
    expanded: ['a'],
    expandedRenderer: () => ({mount() {}, update() {}, destroy() {}}),
    virtual: true,
    estimatedRowHeight: 42,
    overscan: 0,
  };
  const scrollOptions: ScrollToRowOptions = {align: 'nearest'};

  expect(props.expandable).toBe(true);
  expect(props.activateOn).toBe('row');
  expect(detail.expanded).toEqual(['a']);
  expect(activate.key).toBe('a');
  expect(props.virtual).toBe(true);
  expect(scrollOptions.align).toBe('nearest');
});
