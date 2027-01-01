// @vitest-environment happy-dom
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {createTestI18n} from '@mndw/sdk/testing';
import type {Column} from '@mndw/ui';
import {type App as VueApp, createApp, nextTick} from 'vue';
import type {ClientRecord} from '../services/clients.js';
import {NO_NODE_NAMES} from './remembered-link.js';
import {DEFAULT_RSSI_THRESHOLDS} from './rssi.js';
import ClientsTable from './ClientsTable.vue';

let host: HTMLElement;
let app: VueApp | null = null;

const translator = createTestI18n({
  'column.name': 'Name',
  'column.address': 'IP address',
  'column.connection': 'Connection',
  'column.uptime': 'Uptime',
  'column.last-seen': 'Last seen',
  'empty.found': 'No clients found',
  'empty.connected': 'No clients connected',
  'loading': 'Loading clients…',
  'error': 'Failed to show device list',
  'link.online': 'Online',
  'link.offline': 'Offline',
  'link.unavailable': 'Unavailable',
  'port': 'Port',
  'rssi': 'RSSI',
  'wake.label': 'WoL',
  'wake.aria': 'Wake {name}',
  'client-dialog.open': 'Client settings: {name}',
});

function client(overrides: Partial<ClientRecord> = {}): ClientRecord {
  return {
    mac: '02:00:00:00:00:01',
    displayName: 'Test client',
    hostname: 'test-client',
    ip: '192.168.1.2',
    link: 'up',
    active: true,
    connectionType: 'unknown',
    connection: null,
    uptime: null,
    lastSeen: null,
    traffic: null,
    remembered: null,
    ...overrides,
  };
}

function mount(props: Record<string, unknown> = {}): void {
  host = document.createElement('div');

  document.body.append(host);

  app = createApp(
    ClientsTable,
    {
      clients: [client()],
      columnVisibility: {address: true, connection: true, uptime: true, lastSeen: true},
      error: null,
      loading: false,
      nodeNames: NO_NODE_NAMES,
      rssiThresholds: DEFAULT_RSSI_THRESHOLDS,
      showOffline: false,
      translator,
      ...props,
    },
  );

  app.mount(host);
}

type MndwTableEl = HTMLElement & {
  activateOn: 'none' | 'row';
  columns: Column<ClientRecord>[];
  rows: ClientRecord[];
  rowKey: string;
  hiddenColumns?: string[];
  columnMenu: boolean;
  updateComplete: Promise<unknown>;
};

function table(): MndwTableEl | null {
  return host.querySelector<HTMLElement>('mndw-table') as MndwTableEl | null;
}

afterEach(() => {
  app?.unmount();

  app = null;

  host.remove();
});

function clickWithTablePath(targetTable: MndwTableEl, target: HTMLElement): void {
  const path: EventTarget[] = [];
  let node: Node | null = target;

  while (node !== null && node !== targetTable) {
    path.push(node);

    node = node.parentNode;
  }

  const slotted = [...path].reverse().find((candidate): candidate is HTMLElement =>
    candidate instanceof HTMLElement && candidate.hasAttribute('slot')
  );
  let shadowNode: Node | null = slotted === undefined
    ? null
    : targetTable.shadowRoot?.querySelector(`slot[name="${slotted.getAttribute('slot') ?? ''}"]`) ?? null;

  while (shadowNode !== null) {
    path.push(shadowNode);

    shadowNode = shadowNode.parentNode;
  }

  path.push(targetTable);

  const event = new MouseEvent('click', {bubbles: true, composed: true, button: 0});

  Object.defineProperty(event, 'composedPath', {value: () => path});
  target.dispatchEvent(event);
}

describe('ClientsTable', () => {
  it('shows the loading status when loading with no clients', () => {
    mount({clients: [], loading: true});

    expect(host.querySelector('mndw-table')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('Loading clients…');
  });

  it('shows an alert on error', () => {
    mount({clients: [], error: 'boom'});

    expect(host.querySelector('[role="alert"]')?.textContent).toContain('boom');
  });

  it('shows the connected-empty message when no clients and not showing offline', () => {
    mount({clients: []});

    expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('No clients connected');
  });

  it('shows the found-empty message when showing offline', () => {
    mount({clients: [], showOffline: true});

    expect(host.querySelector('[role="status"]')?.textContent?.trim()).toBe('No clients found');
  });

  it('renders a table with all columns and the given rows', () => {
    mount();

    const el = table();

    expect(el).not.toBeNull();
    expect(el?.columns.map((column) => column.id))
      .toEqual(['name', 'address', 'connection', 'uptime', 'lastSeen']);
    expect(el?.rows).toHaveLength(1);
    expect(el?.rowKey).toBe('mac');
    expect(el?.columnMenu).toBe(false);
    expect(el?.hiddenColumns ?? []).toEqual([]);
  });

  it('sizes the table for content width with a floor via attributes', async () => {
    mount();

    const el = table();

    await el?.updateComplete;

    expect(el?.getAttribute('layout')).toBe('auto');
    // The floor of 36rem keeps the columns readable; on a wider tile the table grows to fill it.
    expect(el?.getAttribute('min-width')).toBe('max(36rem, 100%)');
    expect(el?.hasAttribute('sticky-header')).toBe(true);
  });

  // happy-dom has no layout, so the rule is read from the stylesheet: a viewport that fills the tile leaves an
  // empty strip below the last row whenever the rows are shorter than the tile.
  describe('viewport height', () => {
    const source = readFileSync(join(import.meta.dirname, 'ClientsTable.vue'), 'utf8');
    const rule = (selector: string): string => {
      const match = new RegExp(`(?:^|\\n)${selector.replace(/[.()]/g, '\\$&')}\\s*\\{([^}]*)\\}`).exec(source);

      return match?.[1] ?? '';
    };

    it('lets the table hug its rows and scroll only past the tile height', () => {
      const tableRule = rule('.clients-table');

      expect(tableRule).toMatch(/max-height:\s*100%/);
      expect(tableRule).toMatch(/align-self:\s*start/);
      expect(tableRule).not.toMatch(/(?<!max-)height:\s*100%/);
    });

    it('drops the last row border that would double the viewport border', () => {
      expect(rule('.clients-table')).toMatch(/--mndw-table-last-row-border:\s*0/);
      expect(rule('.clients-table::part(viewport)')).toMatch(/border:\s*1px solid/);
    });

    it('does not stretch the scrolling viewport to the tile height', () => {
      expect(rule('.clients-table::part(viewport)')).not.toMatch(/(?<!max-|min-)height:\s*100%/);
    });
  });

  it('derives hiddenColumns from columnVisibility', async () => {
    mount({columnVisibility: {address: false, connection: true, uptime: false, lastSeen: true}});
    await nextTick();

    expect([...(table()?.hiddenColumns ?? [])].sort()).toEqual(['address', 'uptime']);
  });

  describe('client settings', () => {
    const offline = client({
      mac: '02:00:00:00:00:02',
      displayName: 'Offline client',
      active: false,
      link: 'down',
    });

    async function renderedTable(): Promise<MndwTableEl> {
      await nextTick();

      const el = table();

      if (el === null) {
        throw new Error('no table');
      }

      await el.updateComplete;

      return el;
    }

    it('activates rows and turns the name into a button only with an open handler', async () => {
      const openClient = vi.fn();

      mount({clients: [client(), offline], openClient});

      const el = await renderedTable();
      const button = host.querySelector<HTMLButtonElement>('.client-name--button');

      expect(el.activateOn).toBe('row');
      expect(el.getAttribute('activate-on')).toBe('row');
      expect(button?.type).toBe('button');
      expect(button?.textContent).toBe('Test client');
      expect(button?.getAttribute('aria-label')).toBe('Client settings: Test client');
      expect(button?.getAttribute('data-client-settings')).toBe('02:00:00:00:00:01');

      button?.click();
      expect(openClient).toHaveBeenCalledOnce();
      expect(openClient).toHaveBeenLastCalledWith(expect.objectContaining({mac: '02:00:00:00:00:01'}));
    });

    it('leaves the name as plain text and rows inactive without an open handler', async () => {
      mount({clients: [client(), offline]});

      const el = await renderedTable();

      expect(el.activateOn).toBe('none');
      expect(el.getAttribute('activate-on')).toBe('none');
      expect(host.querySelector('button')).toBeNull();
      expect(host.querySelector('.client-name')?.tagName).toBe('SPAN');
    });

    it('opens the dialog for the row from the table activation event, online or offline', async () => {
      const openClient = vi.fn();

      mount({clients: [client(), offline], openClient});

      const el = await renderedTable();

      el.dispatchEvent(new CustomEvent('mndwrowactivate', {detail: {key: offline.mac}, bubbles: true}));

      expect(openClient).toHaveBeenCalledWith(expect.objectContaining({mac: offline.mac}));

      el.dispatchEvent(new CustomEvent('mndwrowactivate', {detail: {key: client().mac}, bubbles: true}));

      expect(openClient).toHaveBeenCalledTimes(2);
    });

    it('does not open the dialog from the Wake on LAN button', async () => {
      const openClient = vi.fn();

      mount({clients: [offline], openClient, showOffline: true});

      const el = await renderedTable();
      const wake = host.querySelector<HTMLElement>('.client-name-cell__wake');

      expect(wake).not.toBeNull();

      if (wake !== null) {
        clickWithTablePath(el, wake);
      }

      expect(openClient).not.toHaveBeenCalled();
    });
  });
});
