import '@mndw/sdk/tokens.css';
import '../../src/styles/kit.css';
import iconSpriteUrl from '../../src/icon/generated/sprite.svg?url&no-inline';
import {type CellRenderer, type Column, type MndwTable, defineMndwUi} from '../../src/index';

defineMndwUi({iconSpriteUrl});

interface Row {
  id: string;
  name: string;
}

const rows: Row[] = Array.from({length: 12}, (_, index) => ({id: `row-${index + 1}`, name: `Service ${index + 1}`}));

const buttonCell: CellRenderer<Row> = {
  mount(context) {
    const button = document.createElement('mndw-button');

    button.textContent = 'Restart';

    button.setAttribute('data-test-id', `button-${context.row.id}`);
    context.node.appendChild(button);
  },
  update() {},
  destroy() {},
};

const switchCell: CellRenderer<Row> = {
  mount(context) {
    const toggle = document.createElement('mndw-switch');

    toggle.setAttribute('aria-label', `Enable ${context.row.name}`);
    toggle.setAttribute('data-test-id', `switch-${context.row.id}`);
    context.node.appendChild(toggle);
  },
  update() {},
  destroy() {},
};

const controlsTable = document.querySelector<MndwTable<Row>>('#controls-table');
const plainTable = document.querySelector<MndwTable<Row>>('#plain-table');

if (!controlsTable || !plainTable) {
  throw new Error('table fixtures missing');
}

const controlColumns: Column<Row>[] = [
  {id: 'name', label: 'Name', accessor: (row) => row.name},
  {id: 'restart', label: 'Restart', renderer: () => buttonCell},
  {id: 'enabled', label: 'Enabled', renderer: () => switchCell},
];

const plainColumns: Column<Row>[] = [
  {id: 'id', label: 'Id', accessor: (row) => row.id},
  {id: 'name', label: 'Name', accessor: (row) => row.name},
];

controlsTable.rowKey = 'id';
controlsTable.columns = controlColumns;
controlsTable.rows = rows;
plainTable.rowKey = 'id';
plainTable.columns = plainColumns;
plainTable.rows = rows;

await Promise.all([controlsTable.updateComplete, plainTable.updateComplete]);

document.documentElement.dataset.ready = 'true';
