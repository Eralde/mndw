import type {AttachedReorder, ReorderMove} from '@mndw/ui';

interface DemoRow {
  id: string;
  label: string;
  children?: DemoRow[];
}

const rows: DemoRow[] = [
  {
    id: 'status',
    label: 'Status',
  },
  {
    id: 'network',
    label: 'Home network',
    children: [
      {id: 'clients', label: 'Connected clients'},
      {id: 'wifi', label: 'Wi-Fi'},
      {id: 'internet', label: 'Internet'},
    ],
  },
  {
    id: 'log',
    label: 'System log',
  },
];

const STYLE = `
.reorder-demo {
  display: flex;
  flex-direction: column;
  gap: 4px;
  width: min(100%, 28rem);
  margin: 0;
  padding: 0;
  list-style: none;
}
.reorder-demo__row {
  display: flex;
  align-items: center;
  gap: var(--mndw-space-2);
  padding: var(--mndw-space-2) var(--mndw-space-3);
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  background: var(--mndw-surface-raised);
}
.reorder-demo__label {
  flex: 1;
  min-width: 0;
}
.reorder-demo__group {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: var(--mndw-space-2);
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  background: var(--mndw-surface);
  list-style: none;
}
.reorder-demo__header {
  border: 0;
  padding: 0;
  background: transparent;
}
.reorder-demo__children {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 0;
  padding: 0 0 0 var(--mndw-space-4);
  list-style: none;
}
`;

const makeButton = (iconName: string, accessibleName: string): HTMLElement => {
  const button = document.createElement('mndw-button');
  const icon = document.createElement('mndw-icon');

  button.setAttribute('variant', 'ghost');
  button.setAttribute('size', 'sm');
  button.setAttribute('aria-label', accessibleName);
  button.setAttribute('data-mndw-reorder-skip', '');
  icon.setAttribute('name', iconName);
  button.append(icon);

  return button;
};

const makeRowContent = (
  row: DemoRow,
  disabledUp: boolean,
  disabledDown: boolean,
): HTMLElement[] => {
  const handle = makeButton('menu', `Reorder ${row.label}`);
  const up = makeButton('arrow-up', `Move ${row.label} up`);
  const down = makeButton('arrow-down', `Move ${row.label} down`);
  const label = document.createElement('span');

  handle.setAttribute('data-mndw-reorder-handle', '');
  up.setAttribute('data-mndw-reorder-move', 'up');
  down.setAttribute('data-mndw-reorder-move', 'down');

  if (disabledUp) {
    up.setAttribute('disabled', '');
  }

  if (disabledDown) {
    down.setAttribute('disabled', '');
  }

  label.className = 'reorder-demo__label';
  label.textContent = row.label;

  return [handle, label, up, down];
};

const renderRow = (row: DemoRow, index: number, total: number | undefined): HTMLLIElement => {
  const item = document.createElement('li');
  const disabledUp = total !== undefined && index === 0;
  const disabledDown = total !== undefined && index === total - 1;
  const content = makeRowContent(row, disabledUp, disabledDown);

  item.dataset.mndwReorderId = row.id;
  item.dataset.mndwReorderLabel = row.label;

  if (row.children === undefined) {
    item.className = 'reorder-demo__row';

    item.append(...content);

    return item;
  }

  const header = document.createElement('div');
  const container = document.createElement('ul');

  item.className = 'reorder-demo__group';
  header.className = 'reorder-demo__row reorder-demo__header';
  container.className = 'reorder-demo__children';

  header.setAttribute('data-mndw-reorder-header', '');
  container.setAttribute('data-mndw-reorder-container', '');
  header.append(...content);

  for (const child of row.children) {
    container.append(renderRow(child, 0, undefined));
  }

  item.append(header, container);

  return item;
};

const renderList = (list: HTMLUListElement): void => {
  list.replaceChildren(...rows.map((row, index) => renderRow(row, index, rows.length)));
};

const containerFor = (parentId: string | null): DemoRow[] | undefined => {
  if (parentId === null) {
    return rows;
  }

  return rows.find((row) => row.id === parentId)?.children;
};

export function mount(root: HTMLElement): () => void {
  const style = document.createElement('style');
  const list = document.createElement('ul');

  style.textContent = STYLE;
  list.className = 'reorder-demo';
  list.tabIndex = -1;

  list.setAttribute('aria-label', 'Dashboard sections');

  const removeRow = (id: string): DemoRow | undefined => {
    const containers: DemoRow[][] = [rows, ...rows.map((row) => row.children ?? [])];

    for (const container of containers) {
      const index = container.findIndex((row) => row.id === id);

      if (index !== -1) {
        return container.splice(index, 1)[0];
      }
    }

    return undefined;
  };

  const onMove = (move: ReorderMove): boolean => {
    const target = containerFor(move.to.parentId);

    if (target === undefined) {
      return false;
    }

    const row = removeRow(move.id);

    if (row === undefined) {
      return false;
    }

    target.splice(Math.min(move.to.index, target.length), 0, row);
    renderList(list);

    return true;
  };
  let disposed = false;
  let attached: AttachedReorder | undefined;

  // VitePress renders pages in Node, so the browser package is imported when the demo mounts.
  void import('@mndw/ui').then(({attachReorder}) => {
    if (disposed) {
      return;
    }

    renderList(list);

    attached = attachReorder(list, {onMove});

    root.append(style, list);
  });

  return (): void => {
    disposed = true;

    attached?.detach();
  };
}
