import '@mndw/sdk/tokens.css';
import '../../src/styles/kit.css';
import iconSpriteUrl from '../../src/icon/generated/sprite.svg?url&no-inline';
import {type Column, type MndwSortChangeDetail, type MndwTable, defineMndwUi} from '../../src/index';

defineMndwUi({iconSpriteUrl});

interface Row {
  id: string;
  name: string;
  count: number;
  load: number;
  level: number;
  rate: number;
}

// Values of different lengths, so that a wrong edge shows as a difference of several pixels.
const rows: Row[] = Array.from(
  {length: 24},
  (_, index) => ({
    id: `row-${index + 1}`,
    name: `Node ${index + 1}`,
    count: index % 3 === 0 ? 7 : index * 41 + 3,
    load: (index * 13) % 100,
    level: index % 4 === 0 ? 1 : index * 977,
    rate: index * 3 + 1,
  }),
);

const params = new URLSearchParams(location.search);
const table = document.querySelector<MndwTable<Row>>('#heading-table');

if (params.get('dir') === 'rtl') {
  document.documentElement.dir = 'rtl';
}

if (table === null) {
  throw new Error('heading table missing');
}

// `widths=1` gives every column an explicit width wider than its content, `pin=1` pins the first column,
// `sorted=<column>:<direction>` starts with that column sorted.
const widths = params.get('widths') === '1';
const pin = params.get('pin') === '1';
const width = (value: string): {width?: string} => widths ? {width: value} : {};

const columns: Column<Row>[] = [
  {id: 'name', label: 'Name', accessor: 'name', sortable: true, ...(pin ? {sticky: 'start', width: '7rem'} : {})},
  {id: 'plain', label: 'Plain', accessor: 'rate'},
  {id: 'count', label: 'Clients', accessor: 'count', kind: 'number', sortable: true, align: 'end', ...width('9rem')},
  {id: 'load', label: 'Load', accessor: 'load', kind: 'number', align: 'end', ...width('7rem')},
  {id: 'level', label: 'Level', accessor: 'level', kind: 'number', sortable: true, align: 'center', ...width('8rem')},
  {id: 'rate', label: 'Rate', accessor: 'rate', kind: 'number', align: 'center', ...width('6rem')},
  {id: 'start', label: 'Start', accessor: 'name', sortable: true, align: 'start', ...width('7rem')},
];

if (widths) {
  table.style.width = '820px';
}

table.rowKey = 'id';
table.columns = columns;
table.rows = rows;

if (params.get('sticky') === '1') {
  table.stickyHeader = true;
}

if (params.get('layout') === 'auto') {
  table.layout = 'auto';
}

const [sortedColumn, sortedDirection] = (params.get('sorted') ?? '').split(':');

if (sortedColumn !== undefined && sortedColumn !== '') {
  table.sort = {columnId: sortedColumn, direction: sortedDirection === 'desc' ? 'desc' : 'asc'};
}

table.addEventListener(
  'mndwsortchange',
  (event) => {
    table.sort = (event as CustomEvent<MndwSortChangeDetail>).detail.sort;
  },
);

await table.updateComplete;

document.documentElement.dataset.ready = 'true';
