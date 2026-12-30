import {readFileSync} from 'node:fs';
import {signal, ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {MwsClient, MwsNode} from '../../domain/mws/mws.types';
import {MwsClientsTableComponent} from './clients-table.component';
import tableStyles from './clients-table.component.scss?raw';
import tableTemplate from './clients-table.component.html?raw';
import {type ClientZones, ClientZonesStore} from '../../services/client-zones.store';
import {TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';

// The Angular compiler treats a relative `.scss` import as a component stylesheet, so the raw import is empty.
const tableScss = readFileSync('src/components/clients-table/clients-table.component.scss', 'utf8');

function client(mac: string, name: string, ip: string | null, uptime: number | null, wired: boolean): MwsClient {
  return {
    mac,
    name,
    registered: false,
    ip,
    uptime,
    lastSeen: null,
    connection: wired ? 'wired' : 'wifi',
    port: null,
    speed: null,
    active: true,
  };
}

function node(id: string, name: string, clients: MwsClient[] = []): MwsNode {
  return {
    id,
    cid: null,
    name,
    model: null,
    ip: null,
    mac: id,
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients,
  };
}

function fixtureRoots(): MwsNode[] {
  return [
    node(
      'node-a',
      'Node A',
      [
        client('client-1', 'Beta', '10.0.0.2', 20, false),
        client('client-2', 'Alpha', '10.0.0.10', null, true),
      ],
    ),
    node('node-b', 'Node B', [client('client-3', 'Gamma', null, 30, false)]),
  ];
}

interface TableElement extends HTMLElement {
  shadowRoot: ShadowRoot;
  updateComplete: Promise<unknown>;
  columns: {id: string; width?: string; sticky?: 'start'}[];
  layout: 'fixed' | 'auto';
}

function tableOf(fixture: ReturnType<typeof TestBed.createComponent<MwsClientsTableComponent>>): TableElement {
  return fixture.nativeElement.querySelector('mndw-table') as TableElement;
}

function shadowRows(table: TableElement): HTMLTableRowElement[] {
  return [...table.shadowRoot.querySelectorAll<HTMLTableRowElement>('tbody tr')];
}

/** The projected cell content of a shadow row's nth cell, which lives in the light DOM under a slot name. */
function slottedCellText(table: TableElement, row: HTMLTableRowElement | undefined, index: number): string | undefined {
  const slotName = row?.querySelectorAll('td slot')[index]?.getAttribute('name');

  return table.querySelector(`[slot="${slotName}"]`)?.textContent?.trim();
}

function render(roots: MwsNode[]): ReturnType<typeof TestBed.createComponent<MwsClientsTableComponent>> {
  const fixture = TestBed.createComponent(MwsClientsTableComponent);

  fixture.componentRef.setInput('roots', roots);
  fixture.detectChanges();

  return fixture;
}

async function settle(table: TableElement): Promise<void> {
  await Promise.resolve();
  await table.updateComplete;
}

describe('MwsClientsTableComponent', () => {
  let testI18n: TestI18n;
  let zones: ReturnType<typeof signal<ClientZones>>;
  let refreshZones: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    zones = signal<ClientZones>({entries: new Map(), controllerCid: null});
    refreshZones = vi.fn();
    testI18n = createTestI18n(enCatalog);

    await resolveComponentResources((url: string) => {
      if (url.endsWith('clients-table.component.html')) {
        return Promise.resolve(tableTemplate);
      }

      if (url.endsWith('clients-table.component.scss')) {
        return Promise.resolve(tableStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [MwsClientsTableComponent],
      providers: [
        {provide: TRANSLATOR, useValue: testI18n},
        {provide: ClientZonesStore, useValue: {zones, refresh: refreshZones}},
      ],
    }).compileComponents();
  });

  it('renders one row per client and accessible sortable headers', async () => {
    const fixture = render(fixtureRoots());
    const table = tableOf(fixture);
    const controls = fixture.nativeElement.querySelector('.mndw-table-controls');

    await settle(table);

    const headers = [...table.shadowRoot.querySelectorAll('th[scope="col"]')];

    expect(shadowRows(table)).toHaveLength(3);
    expect(headers).toHaveLength(6);
    expect(headers.every((header) => header.querySelector('button[type="button"]') !== null)).toBe(true);
    expect(table.shadowRoot.querySelector('th[aria-sort="ascending"] button[data-sort-column="name"]')).not.toBeNull();
    expect(table.querySelector('.name-text')?.textContent).toContain('Alpha');
    expect(table.querySelector('.client-meta')).toBeNull();
    expect(table.textContent).toContain('Node A');
    expect(table.shadowRoot.querySelector('caption')).toBeNull();
    expect(table.shadowRoot.querySelector('table')?.getAttribute('aria-label')).toBe('All mesh clients');
    expect(table.getAttribute('aria-label')).toBeNull();
    expect(controls).not.toBeNull();
    expect(controls?.contains(table)).toBe(false);
  });

  it('keeps the fill floor while columns size by content with the name column pinned', async () => {
    const table = tableOf(render(fixtureRoots()));

    await settle(table);

    expect(tableScss).toMatch(/mndw-table::part\(table\)\s*\{[^}]*min-width: 100%;/);
    expect(tableScss).toMatch(
      /\.client-name\s*\{[^}]*max-width: calc\(18\.75rem - 2 \* var\(--mndw-space-2\)\);/s,
    );
    expect(table.getAttribute('layout')).toBe('auto');
    expect(table.columns[0]?.width).toBe('300px');
    expect(table.columns[0]?.sticky).toBe('start');
    expect(table.hasAttribute('min-width')).toBe(false);
    expect(table.hasAttribute('data-mndw-layout-inactive')).toBe(false);
    expect(table.hasAttribute('data-mndw-sticky-inactive')).toBe(false);
    expect(table.shadowRoot.querySelector('th[part~="header-cell"]')?.classList.contains('pinned')).toBe(true);
  });

  it('uses only an unpinned name and link column in fixed compact layout', async () => {
    const fixture = render(fixtureRoots());

    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();

    const table = tableOf(fixture);

    await settle(table);

    expect(table.columns.map(({id}) => id)).toEqual(['name', 'link']);
    expect(table.columns[0]).not.toHaveProperty('width');
    expect(table.columns[0]).not.toHaveProperty('sticky');
    expect(table.columns[1]?.width).toBe('5.5rem');
    expect(table.layout).toBe('fixed');
    expect(table.classList.contains('compact')).toBe(true);
    expect(table.shadowRoot.querySelectorAll('th[scope="col"]')).toHaveLength(2);

    const nameButton = table.querySelector('.client-name');

    expect(nameButton?.tagName).toBe('BUTTON');
    expect(nameButton?.getAttribute('aria-label')).toBe('Open Alpha');
    expect(nameButton?.textContent).not.toContain('Node A');
    expect(nameButton?.parentElement?.querySelector('.client-meta')?.textContent).toContain('Node A');
    // The click area is for every width: the rule stands before the compact block, not inside it.
    expect(tableScss.split(/^mndw-table\.compact\s*\{/m)[0]).toMatch(
      /\.client-name::after\s*\{[^}]*position: absolute;[^}]*inset: 0;/s,
    );
  });

  it.each([false, true])('opens the client drawer from compact=%s layout', async (compact) => {
    const fixture = render(fixtureRoots());
    const activate = vi.fn();

    fixture.componentInstance.clientActivated.subscribe(activate);

    fixture.componentInstance.compact.set(compact);
    fixture.detectChanges();

    const table = tableOf(fixture);

    await settle(table);

    const button = table.querySelector<HTMLButtonElement>('.client-name');

    expect(button).not.toBeNull();
    expect(button?.type).toBe('button');
    expect(button?.getAttribute('aria-label')).toBe('Open Alpha');
    button?.click();
    expect(activate).toHaveBeenCalledWith('client-2');
  });

  it('shows node and IP by default, and node and MAC when search matches only the MAC', async () => {
    const fixture = render([
      node('node-a', 'Node A', [client('02:7D:4A:91:C3:43', 'Phone', '10.0.0.2', 20, false)]),
    ]);

    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();

    const table = tableOf(fixture);

    await settle(table);

    expect(table.querySelector('.client-meta')?.textContent?.trim()).toBe('Node A · 10.0.0.2');

    const input = fixture.nativeElement.querySelector<HTMLElement & {value: string}>('mndw-input');

    if (input === null) {
      throw new Error('search input not found');
    }

    input.value = '91:c3';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
    await settle(table);

    expect(table.querySelector('.client-meta')?.textContent?.trim()).toBe('Node A · 02:7D:4A:91:C3:43');

    input.value = '2';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
    await settle(table);

    expect(table.querySelector('.client-meta')?.textContent?.trim()).toBe('Node A · 10.0.0.2');
  });

  it('shows a dash for a client whose connection is unknown, in wide and compact mode', async () => {
    const unknown = {...client('client-9', 'Zeta', null, 5, false), connection: 'unknown' as const};
    const fixture = render([node('node-a', 'Node A', [unknown])]);
    const table = tableOf(fixture);

    await settle(table);

    expect([...table.querySelectorAll('.link-badge')].map((badge) => badge.textContent?.trim())).toEqual(['—']);

    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();
    await settle(table);

    expect([...table.querySelectorAll('.link-badge')].map((badge) => badge.textContent?.trim())).toEqual(['—']);
  });

  it('uses short link labels only in compact mode in both catalogs', async () => {
    const fixture = render(fixtureRoots());
    const table = tableOf(fixture);

    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();
    await settle(table);

    expect([...table.querySelectorAll('.link-badge')].map((badge) => badge.textContent?.trim())).toEqual([
      'Cable',
      'Wi-Fi',
      'Wi-Fi',
    ]);

    fixture.componentInstance.compact.set(false);
    fixture.detectChanges();
    await settle(table);

    expect([...table.querySelectorAll('.link-badge')].map((badge) => badge.textContent?.trim())).toEqual([
      'Wired',
      'Wireless',
      'Wireless',
    ]);

    testI18n.setLocale('ru', ruCatalog);
    fixture.componentInstance.compact.set(true);
    fixture.detectChanges();
    await settle(table);

    expect([...table.querySelectorAll('.link-badge')].map((badge) => badge.textContent?.trim())).toEqual([
      'Кабель',
      'Wi-Fi',
      'Wi-Fi',
    ]);

    fixture.componentInstance.compact.set(false);
    fixture.detectChanges();
    await settle(table);

    expect([...table.querySelectorAll('.link-badge')].map((badge) => badge.textContent?.trim())).toEqual([
      'проводное',
      'беспроводное',
      'беспроводное',
    ]);
  });

  it('filters rows from the input event value', async () => {
    const fixture = render(fixtureRoots());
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
    expect(table.querySelector('.name-text')?.textContent).toContain('Gamma');
  });

  it('sorts by a new header and toggles direction on the active header', async () => {
    const fixture = render(fixtureRoots());
    const table = tableOf(fixture);

    await settle(table);

    const nodeButton = table.shadowRoot.querySelector<HTMLButtonElement>('button[data-sort-column="node"]');

    nodeButton?.click();
    fixture.detectChanges();
    await settle(table);

    expect(table.shadowRoot.querySelector('th[aria-sort="ascending"] button[data-sort-column="node"]')).not.toBeNull();
    expect(table.textContent).toContain('Node A');

    table.shadowRoot.querySelector<HTMLButtonElement>('button[data-sort-column="node"]')?.click();
    fixture.detectChanges();
    await settle(table);

    expect(table.shadowRoot.querySelector('th[aria-sort="descending"] button[data-sort-column="node"]')).not.toBeNull();
    expect(slottedCellText(table, shadowRows(table)[0], 1)).toBe('Node B');
  });

  it('rerenders rows when the signal input receives a new roots array', async () => {
    const fixture = render(fixtureRoots());
    const table = tableOf(fixture);

    await settle(table);

    fixture.componentRef.setInput(
      'roots',
      [
        node('node-c', 'Node C', [client('client-4', 'New Client', null, 1, true)]),
      ],
    );
    fixture.detectChanges();
    await settle(table);

    expect(shadowRows(table)).toHaveLength(1);
    expect(table.querySelector('.name-text')?.textContent).toContain('New Client');
  });

  it('shows distinct empty mesh and no-match states', () => {
    const emptyFixture = render([]);

    expect((emptyFixture.nativeElement as HTMLElement).textContent).toContain('No clients connected.');

    const filteredFixture = render(fixtureRoots());

    const filteredInput = filteredFixture.nativeElement.querySelector<HTMLElement & {value: string}>('mndw-input');

    if (filteredInput === null) {
      throw new Error('search input not found');
    }

    filteredInput.value = 'does-not-exist';

    filteredInput.dispatchEvent(new Event('input', {bubbles: true}));
    filteredFixture.detectChanges();

    expect((filteredFixture.nativeElement as HTMLElement).textContent).toContain('No clients match your search.');
  });
  describe('clients limited to chosen nodes', () => {
    const limitedRoots = (): MwsNode[] => [
      {...node('node-a', 'Node A', [client('client-1', 'Beta', '10.0.0.2', 20, false)]), cid: 'cid-a'},
      {...node('node-b', 'Node B', [client('client-2', 'Alpha', '10.0.0.10', null, true)]), cid: 'cid-b'},
    ];

    const limit = (cids: string[]): void => {
      zones.set({entries: new Map([['client-1', cids]]), controllerCid: null});
    };

    const tooltips = (table: TableElement): HTMLElement[] => [...table.querySelectorAll<HTMLElement>('mndw-tooltip')];

    it('marks only the node name of a limited client, with a focusable trigger that names the allowed nodes', async () => {
      limit(['cid-a', 'cid-b']);

      const fixture = render(limitedRoots());
      const table = tableOf(fixture);

      await settle(table);

      const marks = tooltips(table);
      const trigger = marks[0]?.querySelector<HTMLElement>('.limited-node');

      expect(marks).toHaveLength(1);
      expect((marks[0] as unknown as {text: string}).text).toBe('Limited to nodes: Node A, Node B');
      expect(trigger?.textContent?.trim()).toBe('Node A');
      expect(trigger?.getAttribute('tabindex')).toBe('0');
      expect(table.querySelectorAll('.limited-node')).toHaveLength(1);
    });

    it('falls back to the general text when a cid has no node', async () => {
      limit(['cid-a', 'cid-removed']);

      const table = tableOf(render(limitedRoots()));

      await settle(table);

      expect((tooltips(table)[0] as unknown as {text: string}).text).toBe('Limited to chosen nodes');
    });

    it('marks nothing when no client has entries', async () => {
      const table = tableOf(render(limitedRoots()));

      await settle(table);

      expect(tooltips(table)).toHaveLength(0);
      expect(table.querySelector('.limited-node')).toBeNull();
    });

    it('marks the node name in the compact second line and keeps its text', async () => {
      limit(['cid-a']);

      const fixture = render(limitedRoots());
      const table = tableOf(fixture);

      fixture.componentInstance.compact.set(true);
      fixture.detectChanges();
      await settle(table);

      const meta = [...table.querySelectorAll('.client-meta')].find((item) => item.querySelector('mndw-tooltip'));

      expect(meta?.textContent?.trim()).toBe('Node A · 10.0.0.2');
      expect(meta?.querySelector('.limited-node')?.textContent?.trim()).toBe('Node A');
    });

    it('does not rely on color alone: a dotted underline and a token color, and a focus ring', () => {
      expect(tableScss).toMatch(
        /\.limited-node\s*\{[^}]*color: var\(--mndw-info\);[^}]*text-decoration: underline dotted;/s,
      );
      expect(tableScss).toMatch(/\.limited-node:focus-visible\s*\{[^}]*outline:/s);
      expect(tableScss).toMatch(
        /mndw-table\.compact \.limited-node\s*\{[^}]*display: inline-block;/s,
      );
      expect(tableScss).toMatch(
        /mndw-table\.compact \.limited-node:focus-visible\s*\{[^}]*outline-offset: calc\(-1 \* var\(--mndw-focus-w\)\);/s,
      );
    });

    it('reads the zones when created, and again each time the tab becomes active', () => {
      const fixture = TestBed.createComponent(MwsClientsTableComponent);

      fixture.componentRef.setInput('roots', limitedRoots());
      fixture.componentRef.setInput('active', false);
      fixture.detectChanges();
      expect(refreshZones).not.toHaveBeenCalled();

      fixture.componentRef.setInput('active', true);
      fixture.detectChanges();
      expect(refreshZones).toHaveBeenCalledTimes(1);

      fixture.componentRef.setInput('active', false);
      fixture.detectChanges();
      fixture.componentRef.setInput('active', true);
      fixture.detectChanges();
      expect(refreshZones).toHaveBeenCalledTimes(2);

      // The 3 s poll hands the table a new roots array each time; it must not cost a zone read.
      fixture.componentRef.setInput('roots', limitedRoots());
      fixture.detectChanges();
      fixture.componentRef.setInput('roots', limitedRoots());
      fixture.detectChanges();
      expect(refreshZones).toHaveBeenCalledTimes(2);
    });

    it('has both texts in both catalogs, with the node list placeholder', () => {
      for (const catalog of [enCatalog, ruCatalog]) {
        expect(catalog.clients.pinned).not.toBe('');
        expect(catalog.clients['pinned-nodes']).toContain('{nodes}');
      }

      expect(ruCatalog.clients.pinned).not.toBe(enCatalog.clients.pinned);
    });
  });
});
