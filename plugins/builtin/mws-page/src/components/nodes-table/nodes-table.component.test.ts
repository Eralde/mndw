import {readFileSync} from 'node:fs';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {beforeEach, describe, expect, it} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import {FakePluginStorage} from '../../test-support/plugin-storage.fake';
import {PLUGIN_STORAGE, TRANSLATOR} from '../../tokens';
import {NODE_TABLE_COLUMNS_KEY, NodeTableColumnsStore} from '../../services/node-table-columns.store';
import tableStyles from './nodes-table.component.scss?raw';
import tableTemplate from './nodes-table.component.html?raw';
import {MwsNodesTableComponent} from './nodes-table.component';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';

// The Angular compiler treats a relative `.scss` import as a component stylesheet, so the raw import is empty.
const tableScss = readFileSync('src/components/nodes-table/nodes-table.component.scss', 'utf8');

function node(id: string, name: string, children: MwsNode[] = []): MwsNode {
  return {
    id,
    cid: null,
    name,
    model: null,
    ip: id === 'node-a' ? '10.0.0.2' : null,
    mac: id,
    isController: id === 'node-a',
    isOnline: true,
    fw: '5.2',
    fwAvailable: null,
    system: {cpuload: null, memoryUsed: null, memoryTotal: null, uptime: 120},
    backhaul: {
      ap: null,
      rssi: -52,
      txrate: 866,
      mode: '11ax',
      security: null,
      speed: null,
      duplex: null,
      portLabel: null,
    },
    parent: null,
    children: children.map((child) => ({type: 'wireless', node: child})),
    clients: [],
    dualBand: true,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
  };
}

function roots(): MwsNode[] {
  return [node('node-a', 'Node A', [node('node-b', 'Node B')])];
}

interface TableElement extends HTMLElement {
  shadowRoot: ShadowRoot;
  updateComplete: Promise<unknown>;
  columns: {id: string; width?: string; sticky?: 'start'; align?: 'start' | 'center' | 'end'}[];
  layout: 'fixed' | 'auto';
  columnMenu: boolean;
  hiddenColumns: string[];
}

function tableOf(fixture: ReturnType<typeof TestBed.createComponent<MwsNodesTableComponent>>): TableElement {
  return fixture.nativeElement.querySelector('mndw-table') as TableElement;
}

function shadowRows(table: TableElement): HTMLTableRowElement[] {
  return [...table.shadowRoot.querySelectorAll<HTMLTableRowElement>('tbody tr')];
}

function rowKeys(table: TableElement): (string | null)[] {
  return shadowRows(table).map((row) => row.getAttribute('data-row-key'));
}

function render(
  value: MwsNode[],
  storage?: FakePluginStorage,
): ReturnType<typeof TestBed.createComponent<MwsNodesTableComponent>> {
  if (storage !== undefined) {
    TestBed.overrideProvider(PLUGIN_STORAGE, {useValue: storage});
  }

  const fixture = TestBed.createComponent(MwsNodesTableComponent);

  fixture.componentRef.setInput('roots', value);
  fixture.detectChanges();

  return fixture;
}

async function settle(table: TableElement): Promise<void> {
  await Promise.resolve();
  await table.updateComplete;
}

describe('MwsNodesTableComponent', () => {
  let testI18n: TestI18n;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    testI18n = createTestI18n(enCatalog);

    await resolveComponentResources((url: string) => {
      if (url.endsWith('nodes-table.component.html')) {
        return Promise.resolve(tableTemplate);
      }

      if (url.endsWith('nodes-table.component.scss')) {
        return Promise.resolve(tableStyles);
      }

      throw new Error('resource URL: ' + url);
    });
    await TestBed.configureTestingModule({
      imports: [MwsNodesTableComponent],
      providers: [
        NodeTableColumnsStore,
        {provide: PLUGIN_STORAGE, useValue: new FakePluginStorage()},
        {provide: TRANSLATOR, useValue: testI18n},
      ],
    }).compileComponents();
  });

  it('renders the eight columns and controller badge in the shared table', async () => {
    const fixture = render(roots());
    const table = tableOf(fixture);
    const controls = fixture.nativeElement.querySelector('.mndw-table-controls');

    await settle(table);

    const headers = [...table.shadowRoot.querySelectorAll('th[scope="col"]')];

    expect(table.columns.map(({id}) => id)).toEqual([
      'name',
      'alert',
      'clients',
      'uptime',
      'ip',
      'via',
      'connection',
      'firmware',
    ]);
    expect(headers).toHaveLength(8);
    expect(table.querySelector('.node-name')?.textContent).toContain('Node A');
    expect(table.querySelector('.node-name')?.textContent).toContain('Controller');
    expect(table.shadowRoot.querySelector('caption')).toBeNull();
    expect(table.shadowRoot.querySelector('table')?.getAttribute('aria-label')).toBe('All mesh nodes');
    expect(table.getAttribute('aria-label')).toBeNull();
    expect(controls).not.toBeNull();
    expect(controls?.contains(table)).toBe(false);
  });

  it('keeps the fill floor while columns size by content with the name column pinned', async () => {
    const table = tableOf(render(roots()));

    await settle(table);

    expect(tableScss).toMatch(/mndw-table::part\(table\)\s*\{[^}]*min-width: 100%;/);
    expect(tableScss).toMatch(
      /\.node-name\s*\{[^}]*max-width: calc\(18\.75rem - 2 \* var\(--mndw-space-2\)\);/s,
    );
    expect(table.getAttribute('layout')).toBe('auto');
    expect(table.hasAttribute('min-width')).toBe(false);
    expect(table.hasAttribute('data-mndw-layout-inactive')).toBe(false);
    expect(table.hasAttribute('data-mndw-sticky-inactive')).toBe(false);
    expect(table.shadowRoot.querySelector('th[part~="header-cell"]')?.classList.contains('pinned')).toBe(true);
  });

  it('uses only unpinned name and fixed-width clients columns in compact mode', async () => {
    const fixture = render(roots());

    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();

    const table = tableOf(fixture);

    await settle(table);

    expect(table.columns.map(({id}) => id)).toEqual(['name', 'clients']);
    expect(table.columns[0]).not.toHaveProperty('width');
    expect(table.columns[0]).not.toHaveProperty('sticky');
    expect(table.columns[1]?.width).toBe('6.75rem');
    expect(table.columns[1]?.align).toBe('end');
    expect(table.layout).toBe('fixed');
    expect(table.columnMenu).toBe(false);
    expect(table.hiddenColumns).toEqual([]);
    expect(table.shadowRoot.querySelector('[part="column-menu-trigger"]')).toBeNull();
    expect(tableScss).toMatch(/\.node-meta-text\s*\{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/s);
  });

  it('extends the name button tap area across its cell at every width', async () => {
    const fixture = render(roots());

    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();

    const table = tableOf(fixture);

    await settle(table);

    const button = table.querySelector<HTMLButtonElement>('.node-name');
    const details = table.querySelector<HTMLElement>('.node-meta');

    expect(table.classList.contains('compact')).toBe(true);
    expect(button?.getAttribute('aria-label')).toBe('Open Node A');
    expect(button?.contains(details ?? null)).toBe(false);
    expect(tableScss).toMatch(/mndw-table\.compact::part\(cell\)\s*\{[^}]*position: relative;/s);
    // The click area is for every width: the rule stands before the compact block, not inside it.
    expect(tableScss.split(/^mndw-table\.compact\s*\{/m)[0]).toMatch(
      /\.node-name::after\s*\{[^{}]*content: '';[^{}]*position: absolute;[^{}]*inset: 0;[^{}]*\}/s,
    );

    fixture.componentInstance.compact.set(false);
    fixture.detectChanges();
    await settle(table);

    expect(table.classList.contains('compact')).toBe(false);
  });

  it('shows controller, parent connection, offline, and firmware update details beside the name button', async () => {
    const extender = node('node-b', 'Extender');
    const offline = node('node-c', 'Offline device');
    const updated = node('node-d', 'Updated device');
    const controller = node('node-a', 'Controller', [extender, offline, updated]);

    extender.parent = {type: 'wireless', node: controller};
    offline.parent = {type: 'wireless', node: controller};
    offline.isOnline = false;
    updated.parent = {type: 'wireless', node: controller};
    updated.fwUpdateAvailable = true;

    const fixture = render([controller]);

    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();

    const table = tableOf(fixture);

    await settle(table);

    const details = [...table.querySelectorAll<HTMLElement>('.node-meta')];

    expect(details.map((detail) => {
      return detail.querySelector('.node-meta-text')?.textContent?.trim();
    })).toEqual([
      'Controller · 10.0.0.2',
      'Via Controller · 866 Mb/s · 11ax',
      'Offline',
      'Via Controller · 866 Mb/s · 11ax',
    ]);
    expect(details[3]?.querySelector('.update-mark')?.getAttribute('aria-label')).toBe('Update available');
    expect(table.querySelector('.node-name')?.getAttribute('aria-label')).toBe('Open Controller');
    expect(table.querySelector('.node-name')?.contains(details[0] ?? null)).toBe(false);
  });

  it('preserves the stored column choice while compact mode is active', async () => {
    const storedChoice = JSON.stringify({version: 2, columns: ['via', 'firmware']});
    const storage = new FakePluginStorage({values: {[NODE_TABLE_COLUMNS_KEY]: storedChoice}});
    const fixture = render(roots(), storage);
    const store = fixture.debugElement.injector.get(NodeTableColumnsStore);

    await store.load();
    storage.set.mockClear();
    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();

    const table = tableOf(fixture);

    await settle(table);
    await store.flush();

    expect(table.hiddenColumns).toEqual([]);
    expect([...store.visibleColumns()]).toEqual(['via', 'firmware']);
    expect(storage.set).not.toHaveBeenCalled();
    expect(storage.read(NODE_TABLE_COLUMNS_KEY)).toBe(storedChoice);
  });

  it('starts unsorted with the controller first and restores natural order when sorting is cleared', async () => {
    const fixture = render([node('node-a', 'Z Controller', [node('node-b', 'A Extender')])]);
    const table = tableOf(fixture);

    await settle(table);

    expect(table.shadowRoot.querySelector('th[aria-sort]')).toBeNull();
    expect(rowKeys(table)).toEqual(['node-a', 'node-b']);

    table.shadowRoot.querySelector<HTMLButtonElement>('button[data-sort-column="name"]')?.click();
    fixture.detectChanges();
    await settle(table);

    expect(table.shadowRoot.querySelector('th[aria-sort="ascending"]')).not.toBeNull();
    expect(rowKeys(table)).toEqual(['node-b', 'node-a']);

    table.shadowRoot.querySelector<HTMLButtonElement>('button[data-sort-column="name"]')?.click();
    fixture.detectChanges();
    await settle(table);
    table.shadowRoot.querySelector<HTMLButtonElement>('button[data-sort-column="name"]')?.click();
    fixture.detectChanges();
    await settle(table);

    expect(table.shadowRoot.querySelector('th[aria-sort]')).toBeNull();
    expect(rowKeys(table)).toEqual(['node-a', 'node-b']);
  });

  it('emits node ID from the Node name activation button', async () => {
    const fixture = render(roots());
    const table = tableOf(fixture);

    await settle(table);

    const activated: string[] = [];

    fixture.componentInstance.nodeActivated.subscribe((id) => activated.push(id));
    table.querySelector<HTMLButtonElement>('.node-name')?.click();

    expect(activated).toEqual(['node-a']);
  });

  it('opens the node from the Internet badge in the second line of the compact table', async () => {
    const fixture = render(roots().map((root) => ({...root, hasModem: true})));

    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();

    const table = tableOf(fixture);

    await settle(table);

    const activated: string[] = [];

    fixture.componentInstance.nodeActivated.subscribe((id) => activated.push(id));
    table.querySelector<HTMLElement>('.node-meta .internet-badge')?.click();

    expect(activated).toEqual(['node-a']);
  });

  it('formats uptime as human-readable text', async () => {
    const fixture = render(roots());
    const table = tableOf(fixture);

    await settle(table);

    const uptimeMarker = table.querySelector('[data-testid="uptime-cell"]');

    expect(uptimeMarker?.textContent?.trim()).toBe('2m');
  });

  it('writes the connection rate in the host units', async () => {
    const table = tableOf(render(roots()));

    await settle(table);

    expect(shadowRows(table)[0].textContent).toContain('866 Mb/s · 11ax');
  });

  it('writes uptime and the connection rate in the host language', async () => {
    testI18n.setLocale('ru', ruCatalog);

    const fixture = render(roots());
    const table = tableOf(fixture);

    await settle(table);

    expect(fixture.nativeElement.querySelector('[data-testid="uptime-cell"]')?.textContent?.trim()).toBe('2 мин');
    expect(shadowRows(table)[0].textContent).toMatch(/866 Мбит\/с · 11ax/);
  });

  it('filters by node name and sorts only on explicit header interaction', async () => {
    const fixture = render(roots());
    const table = tableOf(fixture);

    await settle(table);

    const input = fixture.nativeElement.querySelector<HTMLElement & {value: string}>('mndw-input');

    if (input === null) {
      throw new Error('search input not found');
    }

    input.value = 'node b';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
    await settle(table);

    expect(shadowRows(table)).toHaveLength(1);
    expect(table.querySelector('.node-name')?.textContent).toContain('Node B');

    input.value = '';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
    await settle(table);

    const clientsButton = table.shadowRoot.querySelector<HTMLButtonElement>('button[data-sort-column="clients"]');

    clientsButton?.click();
    fixture.detectChanges();
    await settle(table);

    expect(table.shadowRoot.querySelector('th[aria-sort="ascending"]')?.textContent).toContain('Clients');
  });

  it('hides optional columns through the column menu without hiding Node name', async () => {
    const fixture = render(roots());
    const table = tableOf(fixture);

    await settle(table);

    const trigger = table.shadowRoot.querySelector<HTMLButtonElement>('[part="column-menu-trigger"]');

    expect(trigger?.closest('[part="toolbar"]')).not.toBeNull();
    trigger?.click();
    await settle(table);

    const menu = document.querySelector('mndw-column-menu') as unknown as TableElement | null;

    expect(menu).not.toBeNull();
    await menu?.updateComplete;

    const options = [...(menu?.shadowRoot.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]') ?? [])];

    expect(options.map((option) => option.dataset.columnId)).toEqual([
      'alert',
      'clients',
      'uptime',
      'ip',
      'via',
      'connection',
      'firmware',
    ]);

    menu?.shadowRoot.querySelector<HTMLButtonElement>('button[data-column-id="clients"]')?.click();
    fixture.detectChanges();
    await settle(table);

    expect(table.shadowRoot.querySelector('button[data-sort-column="clients"]')).toBeNull();
    expect(table.shadowRoot.querySelector('button[data-sort-column="name"]')).not.toBeNull();
  });

  it('clears sorting and restores controller-first order when hiding the active sort column', async () => {
    const controller = node('node-a', 'Z Controller', [node('node-b', 'A Extender')]);

    controller.clients.push({
      mac: 'client-1',
      name: 'Laptop',
      registered: false,
      ip: null,
      uptime: null,
      lastSeen: null,
      wired: false,
      active: true,
    });

    const fixture = render([controller]);
    const table = tableOf(fixture);

    await settle(table);

    table.shadowRoot.querySelector<HTMLButtonElement>('button[data-sort-column="clients"]')?.click();
    fixture.detectChanges();
    await settle(table);

    expect(table.shadowRoot.querySelector('th[aria-sort="ascending"]')?.textContent).toContain('Clients');
    expect(rowKeys(table)).toEqual(['node-b', 'node-a']);

    table.shadowRoot.querySelector<HTMLButtonElement>('[part="column-menu-trigger"]')?.click();
    await settle(table);

    const menu = document.querySelector('mndw-column-menu') as unknown as TableElement;

    await menu.updateComplete;
    menu.shadowRoot.querySelector<HTMLButtonElement>('button[data-column-id="clients"]')?.click();
    fixture.detectChanges();
    await settle(table);

    expect(table.shadowRoot.querySelector('th[aria-sort]')).toBeNull();
    expect(rowKeys(table)).toEqual(['node-a', 'node-b']);
  });
});
