import '@mndw/sdk/tokens.css';
import '../../src/styles/kit.css';
import {type ReorderMove, attachReorder} from '../../src/index';

export interface ReorderFixture {
  shape: (listId: string) => string;
  rerender: (listId: string) => boolean;
  replaceRow: (listId: string, rowId: string) => void;
  replaceHandle: (listId: string, rowId: string) => void;
  showStackingCover: () => void;
  lastMove: () => ReorderMove | undefined;
  moveCount: (listId: string) => number;
  escapeBubbles: () => number;
}

declare global {
  interface Window {
    reorderFixture: ReorderFixture;
  }
}

interface Item {
  id: string;
  label: string;
  children?: Item[];
}

interface ListState {
  root: HTMLUListElement;
  items: Item[];
  rows: Map<string, HTMLLIElement>;
  lastMove: ReorderMove | undefined;
  moveCount: number;
  render: () => void;
}

const findItem = (items: readonly Item[], id: string): Item | undefined => {
  for (const item of items) {
    if (item.id === id) {
      return item;
    }

    const child = item.children === undefined ? undefined : findItem(item.children, id);

    if (child !== undefined) {
      return child;
    }
  }

  return undefined;
};

const LIST_STYLE = `
  ul[data-fixture-list] { display: flex; flex-direction: column; gap: 12px; width: 440px; margin: 0; padding: 0; list-style: none; }
  [data-mndw-reorder-id] { box-sizing: border-box; min-height: 48px; border: 1px solid var(--mndw-border); border-radius: 6px; background: var(--mndw-surface); }
  .reorder-header, .reorder-row-content { display: flex; min-height: 46px; align-items: center; gap: 8px; padding: 6px 10px; }
  .reorder-label { flex: 1; }
  [data-mndw-reorder-handle], [data-mndw-reorder-move] { min-width: 34px; min-height: 32px; }
  .reorder-controls { display: flex; gap: 4px; }
  ul[data-mndw-reorder-container] { display: flex; flex-direction: column; gap: 12px; min-height: 42px; margin: 0 10px 0 28px; padding: 6px 6px 0; list-style: none; }
`;

const shapeOf = (items: readonly Item[]): string => {
  return items.map((item) => {
    return item.children === undefined ? item.id : `${item.id}[${shapeOf(item.children)}]`;
  }).join(' ');
};

const siblingsOf = (items: Item[], parentId: string | null): Item[] | undefined => {
  if (parentId === null) {
    return items;
  }

  return findItem(items, parentId)?.children;
};

const createRow = (item: Item): HTMLLIElement => {
  const row = document.createElement('li');
  const content = document.createElement('div');
  const label = document.createElement('span');
  const handle = document.createElement('button');
  const controls = document.createElement('span');
  const up = document.createElement('button');
  const down = document.createElement('button');

  row.dataset.mndwReorderId = item.id;
  content.className = item.children === undefined ? 'reorder-row-content' : 'reorder-header';

  if (item.children !== undefined) {
    content.dataset.mndwReorderHeader = '';
  }

  label.className = 'reorder-label';
  label.dataset.fixtureLabel = '';
  handle.type = 'button';
  handle.dataset.mndwReorderHandle = '';
  controls.className = 'reorder-controls';
  controls.dataset.mndwReorderSkip = '';
  up.type = 'button';
  up.dataset.mndwReorderMove = 'up';

  up.setAttribute('aria-label', 'Move up');

  up.textContent = 'Up';
  down.type = 'button';
  down.dataset.mndwReorderMove = 'down';

  down.setAttribute('aria-label', 'Move down');

  down.textContent = 'Down';

  controls.append(up, down);
  content.append(handle, label, controls);
  row.append(content);

  if (item.children !== undefined) {
    const children = document.createElement('ul');

    children.dataset.mndwReorderContainer = '';

    row.append(children);
  }

  return row;
};

const reconcileRows = (container: HTMLElement, rows: readonly HTMLLIElement[]): void => {
  for (const [index, row] of rows.entries()) {
    const current = container.children.item(index);

    if (current !== row) {
      container.insertBefore(row, current);
    }
  }

  while (container.children.length > rows.length) {
    container.lastElementChild?.remove();
  }
};

const renderRows = (state: ListState, siblings: Item[], topLevel: boolean): HTMLLIElement[] => {
  return siblings.map((item, index) => {
    let row = state.rows.get(item.id);

    if (row === undefined) {
      row = createRow(item);

      state.rows.set(item.id, row);
    }

    const handle = row.querySelector<HTMLButtonElement>('[data-mndw-reorder-handle]');
    const up = row.querySelector<HTMLButtonElement>('[data-mndw-reorder-move="up"]');
    const down = row.querySelector<HTMLButtonElement>('[data-mndw-reorder-move="down"]');
    const label = row.querySelector<HTMLElement>('[data-fixture-label]');

    if (!handle || !up || !down || !label) {
      throw new Error(`reorder row ${item.id} is missing controls`);
    }

    row.dataset.mndwReorderLabel = item.label;

    handle.setAttribute('aria-label', `Reorder ${item.label}`);

    handle.textContent = '↕';
    label.textContent = item.label;
    up.disabled = topLevel && index === 0;
    down.disabled = topLevel && index === siblings.length - 1;

    if (item.children !== undefined) {
      const container = row.querySelector<HTMLUListElement>('[data-mndw-reorder-container]');

      if (container === null) {
        throw new Error(`group row ${item.id} is missing its container`);
      }

      reconcileRows(container, renderRows(state, item.children, false));
    }

    return row;
  });
};

const createList = (root: HTMLUListElement, items: Item[]): ListState => {
  const state: ListState = {
    root,
    items,
    rows: new Map(),
    lastMove: undefined,
    moveCount: 0,
    render: () => undefined,
  };

  state.render = () => {
    reconcileRows(root, renderRows(state, items, true));
  };

  state.render();
  attachReorder(
    root,
    {
      onMove: (move) => {
        const source = siblingsOf(items, move.from.parentId);
        const destination = siblingsOf(items, move.to.parentId);

        if (source === undefined || destination === undefined) {
          return false;
        }

        const [moving] = source.splice(move.from.index, 1);

        if (moving === undefined) {
          return false;
        }

        destination.splice(move.to.index, 0, moving);

        state.lastMove = move;
        state.moveCount += 1;

        state.render();

        return true;
      },
    },
  );

  return state;
};

const makeRoot = (parent: ParentNode, id: string, label: string): HTMLUListElement => {
  const root = document.createElement('ul');

  root.id = `${id}-list`;
  root.dataset.fixtureList = id;

  root.setAttribute('aria-label', label);

  root.tabIndex = -1;

  parent.appendChild(root);

  return root;
};

const requireList = (selector: string): HTMLUListElement => {
  const list = document.querySelector<HTMLUListElement>(selector);

  if (list === null) {
    throw new Error(`missing ${selector}`);
  }

  return list;
};

const flat = createList(
  requireList('#flat-list'),
  [
    {id: 'flat-a', label: 'Alpha'},
    {id: 'flat-b', label: 'Bravo'},
    {id: 'flat-c', label: 'Charlie'},
    {id: 'flat-d', label: 'Delta'},
  ],
);

const groups = createList(
  requireList('#group-list'),
  [
    {
      id: 'group-free',
      label: 'Free row',
    },
    {
      id: 'group-main',
      label: 'Full group',
      children: [
        {id: 'group-one', label: 'One'},
        {id: 'group-two', label: 'Two'},
      ],
    },
    {
      id: 'group-empty',
      label: 'Empty group',
      children: [],
    },
    {
      id: 'group-after',
      label: 'After groups',
    },
  ],
);

const scrollItems: Item[] = Array.from(
  {length: 24},
  (_, index) => {
    const number = String(index).padStart(2, '0');

    return {id: `scroll-${number}`, label: `Scroll row ${number}`};
  },
);

const scroll = createList(requireList('#scroll-list'), scrollItems);
const shadowHost = document.querySelector<HTMLElement>('#shadow-host');

if (shadowHost === null) {
  throw new Error('shadow fixture missing');
}

const shadow = shadowHost.attachShadow({mode: 'open'});
const shadowStyle = document.createElement('style');

shadowStyle.textContent = LIST_STYLE;

shadow.append(shadowStyle);

const shadowList = createList(
  makeRoot(shadow, 'shadow', 'Shadow items'),
  [
    {id: 'shadow-a', label: 'Shadow Alpha'},
    {id: 'shadow-b', label: 'Shadow Bravo'},
    {id: 'shadow-c', label: 'Shadow Charlie'},
  ],
);

const rtl = createList(
  requireList('#rtl-list'),
  [
    {
      id: 'rtl-before',
      label: 'Before group',
    },
    {
      id: 'rtl-group',
      label: 'Right to left group',
      children: [
        {id: 'rtl-child-a', label: 'Nested Alpha'},
        {id: 'rtl-child-b', label: 'Nested Bravo'},
      ],
    },
    {
      id: 'rtl-after',
      label: 'After group',
    },
  ],
);

let escapeBubbles = 0;

document.addEventListener(
  'keydown',
  (event) => {
    if (event.key === 'Escape') {
      escapeBubbles += 1;
    }
  },
);

window.reorderFixture = {
  shape: (listId) => {
    const state = {flat, groups, scroll, shadow: shadowList, rtl}[listId];

    if (state === undefined) {
      throw new Error(`unknown reorder fixture ${listId}`);
    }

    return shapeOf(state.items);
  },
  rerender: (listId) => {
    const state = {flat, groups, scroll, shadow: shadowList, rtl}[listId];

    if (state === undefined) {
      throw new Error(`unknown reorder fixture ${listId}`);
    }

    const previousRows = [...state.rows.values()];

    state.render();

    return previousRows.every((row) => {
      const id = row.dataset.mndwReorderId;

      return id !== undefined && state.rows.get(id) === row && row.isConnected;
    });
  },
  replaceRow: (listId, rowId) => {
    const state = {flat, groups, scroll, shadow: shadowList, rtl}[listId];
    const row = state?.rows.get(rowId);

    if (state === undefined || row === undefined) {
      throw new Error(`unknown reorder row ${listId}/${rowId}`);
    }

    const replacement = row.cloneNode(true) as HTMLLIElement;

    row.replaceWith(replacement);
    state.rows.set(rowId, replacement);
  },
  replaceHandle: (listId, rowId) => {
    const state = {flat, groups, scroll, shadow: shadowList, rtl}[listId];
    const row = state?.rows.get(rowId);
    const handle = row?.querySelector<HTMLElement>('[data-mndw-reorder-handle]');

    if (state === undefined || row === undefined || handle === null || handle === undefined) {
      throw new Error(`unknown reorder handle ${listId}/${rowId}`);
    }

    handle.replaceWith(handle.cloneNode(true));
  },
  showStackingCover: () => {
    const cover = document.querySelector<HTMLElement>('#stacking-cover');

    if (cover === null) {
      throw new Error('stacking cover missing');
    }

    cover.hidden = false;
  },
  lastMove: () => groups.lastMove ?? flat.lastMove ?? scroll.lastMove ?? shadowList.lastMove ?? rtl.lastMove,
  moveCount: (listId) => {
    const state = {flat, groups, scroll, shadow: shadowList, rtl}[listId];

    if (state === undefined) {
      throw new Error(`unknown reorder fixture ${listId}`);
    }

    return state.moveCount;
  },
  escapeBubbles: () => escapeBubbles,
};

document.documentElement.dataset.ready = 'true';
