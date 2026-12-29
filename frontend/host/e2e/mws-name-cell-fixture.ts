import '@mndw/sdk/tokens.css';
import '@mndw/ui/styles.css';
import {type CellContext, type MndwTable, column, defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import clientsStyles from '../../../plugins/builtin/mws-page/src/components/clients-table/clients-table.component.scss?inline';
import nodesStyles from '../../../plugins/builtin/mws-page/src/components/nodes-table/nodes-table.component.scss?inline';
import '../src/styles/global.css';

interface Row {
  id: string;
  name: string;
}

declare global {
  interface Window {
    mwsNameCellFixture: {clicks: string[]};
  }
}

defineMndwUi({iconSpriteUrl});

document.documentElement.dataset.theme = 'light';

const params = new URLSearchParams(location.search);
const kind = params.get('table') === 'clients' ? 'clients' : 'nodes';
const compact = params.get('compact') === '1';
const clicks: string[] = [];

window.mwsNameCellFixture = {clicks};

const style = document.createElement('style');

style.textContent = kind === 'clients' ? clientsStyles : nodesStyles;

document.head.append(style);

const span = (className: string, text = ''): HTMLSpanElement => {
  const element = document.createElement('span');

  element.className = className;
  element.textContent = text;

  return element;
};

const badge = (): HTMLSpanElement => {
  const element = span('role-badge internet-badge', 'Internet');

  element.title = 'Internet through this device';

  return element;
};

// The same elements and classes as the templates of the two tables.
const nameCell = {
  mount: ({node, row}: CellContext<Row>): void => {
    const button = document.createElement('button');

    button.type = 'button';
    button.className = kind === 'clients' ? 'client-name' : 'node-name';

    button.setAttribute('aria-label', `Open ${row.name}`);
    button.addEventListener('click', () => clicks.push(row.id));
    button.append(span(kind === 'clients' ? 'status-dot active' : 'status-dot online'), span('name-text', row.name));

    if (kind === 'nodes' && !compact) {
      button.append(span('role-badge', 'Controller'), badge());
    }

    if (kind === 'clients') {
      const cell = span('client-cell');

      cell.append(button);

      if (compact) {
        const meta = span('client-meta');
        const limited = span('limited-node', 'Node A');

        limited.tabIndex = 0;
        limited.title = 'Limited to Node A';

        meta.append(limited, ' · 5 GHz');
        cell.append(meta);
      }

      node.append(cell);

      return;
    }

    node.append(button);

    if (compact) {
      const meta = span('node-meta');

      const internet = badge();

      internet.addEventListener('click', () => clicks.push(row.id));
      meta.append(
        span('node-meta-text', '192.168.1.2 · Buddy 6'),
        span('update-mark', '↑'),
        span('alert-mark', '⚠'),
        internet,
      );
      node.append(meta);
    }
  },
  update: (): void => undefined,
  destroy: (): void => undefined,
};

const table = document.createElement('mndw-table') as MndwTable<Row>;

table.rowKey = 'id';
table.label = 'Names';
table.columnMenu = false;
table.layout = compact ? 'fixed' : 'auto';

table.classList.toggle('compact', compact);

table.columns = compact
  ? [column<Row>()({id: 'name', label: 'Name', accessor: (row) => row.name, renderer: () => nameCell})]
  : [
    column<Row>()({
      id: 'name',
      label: 'Name',
      accessor: (row) => row.name,
      width: '300px',
      sticky: 'start',
      renderer: () => nameCell,
    }),
    ...['a', 'b', 'c', 'd'].map((id) =>
      column<Row>()({id, label: id.toUpperCase(), accessor: (row) => row.id, width: '220px'})
    ),
  ];
table.rows = [{id: 'one', name: 'Hall extender'}, {id: 'two', name: 'A much longer name of a device in the hallway'}];

document.getElementById('host')?.append(table);
