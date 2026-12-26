import {type Column, type MndwSortChangeDetail, type MndwTable} from '@mndw/ui';

interface ClientRow {
  id: string;
  name: string;
  ip: string;
  mac: string;
  traffic: number;
}

const columns: Column<ClientRow>[] = [
  {id: 'name', label: 'Name', accessor: 'name', sortable: true, hideable: false},
  {id: 'ip', label: 'IP address', accessor: 'ip'},
  {id: 'mac', label: 'MAC address', accessor: 'mac'},
  {id: 'traffic', label: 'Traffic (MB)', accessor: 'traffic', kind: 'number', align: 'end', sortable: true},
];

const rows: ClientRow[] = [
  {id: 'client-01', name: 'Studio laptop', ip: '192.168.1.24', mac: '24:6F:28:10:4A:01', traffic: 842.6},
  {id: 'client-02', name: 'Living room TV', ip: '192.168.1.31', mac: '24:6F:28:10:4A:02', traffic: 625.3},
  {id: 'client-03', name: 'Workstation', ip: '192.168.1.42', mac: '24:6F:28:10:4A:03', traffic: 412.8},
  {id: 'client-04', name: 'Tablet', ip: '192.168.1.58', mac: '24:6F:28:10:4A:04', traffic: 206.4},
  {id: 'client-05', name: 'Game console', ip: '192.168.1.77', mac: '24:6F:28:10:4A:05', traffic: 178.9},
  {id: 'client-06', name: 'Network printer', ip: '192.168.1.90', mac: '24:6F:28:10:4A:06', traffic: 12.1},
];

function mountTable(root: HTMLElement, demo: 'sorting' | 'visibility'): void {
  const table = document.createElement('mndw-table');

  table.dataset.demo = demo;
  table.style.width = '100%';

  if (demo === 'sorting') {
    table.caption = 'Connected clients and recent traffic';
  } else {
    table.label = 'Connected clients without a visible caption';
  }

  table.layout = 'auto';
  table.rowKey = 'id';
  table.columns = columns;
  table.rows = rows;
  table.sort = {columnId: 'traffic', direction: 'desc'};

  table.addEventListener(
    'mndwsortchange',
    (event: Event): void => {
      table.sort = (event as CustomEvent<MndwSortChangeDetail>).detail.sort;
    },
  );

  root.appendChild(table);
}

export function mountSorting(root: HTMLElement): void {
  mountTable(root, 'sorting');
}

export function mountVisibility(root: HTMLElement): void {
  mountTable(root, 'visibility');
}

interface EventRow {
  id: string;
  time: string;
  level: 'info' | 'warning' | 'error';
  message: string;
}

const EVENT_COUNT = 5000;
const EVENT_MESSAGES = [
  'Client connected',
  'Client roamed to another access point',
  'DHCP lease renewed',
  'Wi-Fi channel changed',
  'Firewall dropped a packet',
  'DNS cache flushed',
];
const EVENT_START = Date.UTC(2026, 0, 1);

const eventColumns: Column<EventRow>[] = [
  {
    id: 'id',
    label: 'Event',
    accessor: 'id',
    nowrap: true,
  },
  {
    id: 'time',
    label: 'Time (UTC)',
    accessor: 'time',
    nowrap: true,
  },
  {
    id: 'level',
    label: 'Level',
    accessor: 'level',
    kind: 'badge',
    badge: (value) => {
      const level = String(value);

      return {text: level, tone: level === 'error' ? 'danger' : level === 'warning' ? 'warning' : 'neutral'};
    },
  },
  {
    id: 'message',
    label: 'Message',
    accessor: 'message',
  },
];

function buildEvents(): EventRow[] {
  return Array.from(
    {length: EVENT_COUNT},
    (_value, index) => {
      const number = index + 1;
      const time = new Date(EVENT_START + number * 17_000).toISOString();

      return {
        id: `event-${number}`,
        time: `${time.slice(0, 10)} ${time.slice(11, 19)}`,
        level: number % 11 === 0 ? 'error' : number % 5 === 0 ? 'warning' : 'info',
        message: EVENT_MESSAGES[number % EVENT_MESSAGES.length] ?? '',
      };
    },
  );
}

/**
 * Virtual mode renders only the rows near the viewport, so the viewport needs a bounded height. The table's scroll
 * area is a shadow part, so the limit is a `::part(viewport)` rule, not a style on the element.
 */
export function mountVirtualization(root: HTMLElement): () => void {
  const wrapper = document.createElement('div');
  const style = document.createElement('style');
  const controls = document.createElement('div');
  const field = document.createElement('mndw-field');
  const input = document.createElement('mndw-input');
  const jump = document.createElement('mndw-button');
  const counter = document.createElement('p');
  const table = document.createElement('mndw-table') as MndwTable<EventRow>;
  let observer: MutationObserver | undefined;
  let disposed = false;

  style.textContent = 'mndw-table[data-demo="virtual"]::part(viewport) { max-height: 20rem; }';

  wrapper.style.cssText = 'display: flex; flex-direction: column; gap: 12px; width: 100%;';
  controls.style.cssText = 'display: flex; flex-wrap: wrap; align-items: end; gap: 12px;';
  counter.style.cssText = 'margin: 0; font: var(--mndw-type-caption); color: var(--mndw-text-muted);';
  counter.dataset.virtualCounter = '';

  field.setAttribute('label', 'Row number');
  input.setAttribute('type', 'number');
  input.setAttribute('min', '1');
  input.setAttribute('max', String(EVENT_COUNT));
  input.setAttribute('value', '2500');

  jump.textContent = 'Jump to row';

  field.appendChild(input);
  controls.append(field, jump);

  table.dataset.demo = 'virtual';
  table.style.width = '100%';
  table.caption = 'Event log';
  table.rowKey = 'id';
  table.columns = eventColumns;
  table.rows = buildEvents();
  table.virtual = true;

  const showRenderedCount = (): void => {
    const rendered = table.shadowRoot?.querySelectorAll('tbody tr:not([part="virtual-spacer"])').length ?? 0;

    counter.textContent = `Rendered rows: ${rendered} of ${EVENT_COUNT.toLocaleString('en-US')}`;
  };

  jump.addEventListener(
    'click',
    () => {
      const number = Math.min(EVENT_COUNT, Math.max(1, Math.round(Number(input.value)) || 1));

      table.scrollToRow(`event-${number}`, {align: 'center'});
    },
  );

  wrapper.append(style, controls, table, counter);
  root.appendChild(wrapper);
  showRenderedCount();

  // The table has no event for its window, and its rows live in the shadow root: watch the rows come and go.
  void customElements.whenDefined('mndw-table')
    .then(() => table.updateComplete)
    .then(() => {
      if (disposed || table.shadowRoot === null) {
        return;
      }

      observer = new MutationObserver(showRenderedCount);

      observer.observe(table.shadowRoot, {childList: true, subtree: true});
      showRenderedCount();
    });

  return (): void => {
    disposed = true;

    observer?.disconnect();
  };
}
