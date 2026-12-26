import '@angular/compiler';
import {readFileSync} from 'node:fs';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {beforeEach, describe, expect, it} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import type {NodeAlert} from '../../domain/mws/node-alerts';
import type {NodeAlertsById} from '../../domain/mws/node-alerts-map';
import type {ParentHint} from '../../domain/mws/parent-hints';
import {NODE_TABLE_COLUMNS_KEY, NodeTableColumnsStore} from '../../services/node-table-columns.store';
import {FakePluginStorage} from '../../test-support/plugin-storage.fake';
import {SHARED_PLUGIN_STORAGE, TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import tableTemplate from './nodes-table.component.html?raw';
import tableStyles from './nodes-table.component.scss?raw';
import {MwsNodesTableComponent} from './nodes-table.component';
import type {NodeHintsByMac} from './node-rows';

const tableScss = readFileSync('src/components/nodes-table/nodes-table.component.scss', 'utf8');

function node(id: string, name: string, overrides: Partial<MwsNode> = {}): MwsNode {
  return {
    id,
    cid: null,
    name,
    model: null,
    ip: null,
    mac: id,
    isController: false,
    isOnline: true,
    fw: '5.2',
    fwAvailable: null,
    system: {cpuload: null, memoryUsed: null, memoryTotal: null, uptime: 120},
    backhaul: null,
    parent: null,
    children: [],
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
    ...overrides,
  };
}

const alert = (kind: NodeAlert['kind'], message: string | null = null): NodeAlert => ({kind, message});

interface TableElement extends HTMLElement {
  shadowRoot: ShadowRoot;
  updateComplete: Promise<unknown>;
  columns: {id: string}[];
  hiddenColumns: string[];
}

type Fixture = ReturnType<typeof TestBed.createComponent<MwsNodesTableComponent>>;

function render(
  roots: MwsNode[],
  alerts: NodeAlertsById,
  options: {storage?: FakePluginStorage; compact?: boolean; hints?: NodeHintsByMac} = {},
): Fixture {
  if (options.storage !== undefined) {
    TestBed.overrideProvider(SHARED_PLUGIN_STORAGE, {useValue: options.storage});
  }

  const fixture = TestBed.createComponent(MwsNodesTableComponent);

  fixture.componentRef.setInput('roots', roots);
  fixture.componentRef.setInput('alerts', alerts);
  fixture.componentRef.setInput('hints', options.hints ?? new Map());
  fixture.componentInstance.compact.set(options.compact === true);
  fixture.detectChanges();

  return fixture;
}

const tableOf = (fixture: Fixture): TableElement => fixture.nativeElement.querySelector('mndw-table') as TableElement;

async function settle(fixture: Fixture): Promise<TableElement> {
  const table = tableOf(fixture);

  await Promise.resolve();
  await table.updateComplete;
  fixture.detectChanges();
  await table.updateComplete;

  return table;
}

const rowKeys = (table: TableElement): (string | null)[] =>
  [...table.shadowRoot.querySelectorAll('tbody tr')].map((row) => row.getAttribute('data-row-key'));

/** The text of the alert cell of one row: the cell's slotted content lives in the light DOM of the table. */
function alertCellText(table: TableElement, id: string): string | null {
  const row = table.shadowRoot.querySelector(`tr[data-row-key="${id}"]`);
  const columnIndex = table.columns.findIndex((column) => column.id === 'alert');
  const slot = row?.querySelectorAll('td')[columnIndex]?.querySelector('slot');
  const name = slot?.getAttribute('name');

  if (name === undefined || name === null) {
    return null;
  }

  return table.querySelector(`[slot="${name}"]`)?.textContent?.replace(/\s+/gu, ' ').trim() ?? null;
}

describe('MwsNodesTableComponent alerts', () => {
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
        {provide: SHARED_PLUGIN_STORAGE, useValue: new FakePluginStorage()},
        {provide: TRANSLATOR, useValue: testI18n},
      ],
    }).compileComponents();
  });

  const forest = (): MwsNode[] => [
    node(
      'ctl',
      'Controller',
      {
        isController: true,
        children: [
          {type: 'wireless', node: node('ext-a', 'Extender A')},
          {type: 'wireless', node: node('ext-b', 'Extender B')},
          {type: 'wireless', node: node('ext-c', 'Extender C')},
        ],
      },
    ),
  ];

  const alerts = (): NodeAlertsById =>
    new Map<string, readonly NodeAlert[]>([
      ['ext-a', [alert('no-wpa3')]],
      ['ext-b', [alert('device-error', 'raw'), alert('no-gcmp256'), alert('deleting')]],
    ]);

  it('shows the Alert column by default, right after Node name', async () => {
    const table = await settle(render(forest(), alerts()));

    expect(table.columns.map(({id}) => id).slice(0, 3)).toEqual(['name', 'alert', 'clients']);
    expect(table.hiddenColumns).not.toContain('alert');
    expect(table.shadowRoot.querySelector('button[data-sort-column="alert"]')?.textContent).toContain('Alert');
  });

  it('shows the first alert as a short text of our own and +N for the others', async () => {
    const table = await settle(render(forest(), alerts()));

    expect(alertCellText(table, 'ext-a')).toBe('No WPA3 support');
    expect(alertCellText(table, 'ext-b')).toBe('Device error +2');
  });

  it('never shows the device message in the cell, only in the drawer', async () => {
    const table = await settle(render(forest(), alerts()));

    expect(table.textContent).not.toContain('raw');
  });

  it('leaves the cell empty for a node without alerts and for the controller', async () => {
    const table = await settle(render(forest(), alerts()));

    expect(alertCellText(table, 'ext-c')).toBe('');
    expect(alertCellText(table, 'ctl')).toBe('');
    expect(table.querySelectorAll('[data-testid="alert-cell"]')).toHaveLength(2);
  });

  it('sorts by the number of alerts', async () => {
    const fixture = render(forest(), alerts());
    const table = await settle(fixture);

    table.shadowRoot.querySelector<HTMLButtonElement>('button[data-sort-column="alert"]')?.click();
    fixture.detectChanges();
    await settle(fixture);

    expect(rowKeys(table).slice(-2)).toEqual(['ext-a', 'ext-b']);
    expect(rowKeys(table)[0]).toBe('ctl');

    table.shadowRoot.querySelector<HTMLButtonElement>('button[data-sort-column="alert"]')?.click();
    fixture.detectChanges();
    await settle(fixture);

    expect(rowKeys(table).slice(0, 2)).toEqual(['ext-b', 'ext-a']);
  });

  it('updates a cell when the alerts change and the nodes do not', async () => {
    const roots = forest();
    const fixture = render(roots, new Map());
    const table = await settle(fixture);

    expect(alertCellText(table, 'ext-a')).toBe('');

    fixture.componentRef.setInput('alerts', alerts());
    fixture.detectChanges();
    await settle(fixture);

    expect(alertCellText(table, 'ext-a')).toBe('No WPA3 support');
  });

  it('keeps the column visible for a column set saved before it existed, and hides it when asked', async () => {
    const storage = new FakePluginStorage({
      values: {[NODE_TABLE_COLUMNS_KEY]: JSON.stringify({version: 1, columns: ['clients']})},
    });
    const fixture = render(forest(), alerts(), {storage});
    const table = await settle(fixture);

    await Promise.resolve();
    fixture.detectChanges();
    await settle(fixture);

    expect(table.hiddenColumns).not.toContain('alert');
    expect(table.hiddenColumns).toContain('uptime');

    table.shadowRoot.querySelector<HTMLButtonElement>('[part="column-menu-trigger"]')?.click();
    await settle(fixture);

    const menu = document.querySelector('mndw-column-menu') as unknown as TableElement;

    await menu.updateComplete;
    menu.shadowRoot.querySelector<HTMLButtonElement>('button[data-column-id="alert"]')?.click();
    fixture.detectChanges();
    await settle(fixture);

    expect(table.hiddenColumns).toContain('alert');
  });

  describe('Internet badge', () => {
    const withModem = (): MwsNode[] => [
      node(
        'ctl',
        'Controller',
        {
          isController: true,
          children: [
            {type: 'wireless', node: node('ext-a', 'Extender A', {hasModem: true})},
            {type: 'wireless', node: node('ext-b', 'Extender B')},
          ],
        },
      ),
    ];

    it('appears next to the name of a node with a modem only', async () => {
      const table = await settle(render(withModem(), new Map()));
      const badgeOf = (name: string): HTMLElement | null =>
        [...table.querySelectorAll<HTMLElement>('.node-name')]
          .find((button) => button.querySelector('.name-text')?.textContent === name)
          ?.querySelector<HTMLElement>('.internet-badge') ?? null;

      expect(badgeOf('Extender A')?.textContent).toBe('Internet');
      expect(badgeOf('Extender B')).toBeNull();
      expect(badgeOf('Controller')).toBeNull();
      expect(table.querySelectorAll('.internet-badge')).toHaveLength(1);
      expect(table.querySelector('.internet-badge')?.getAttribute('title')).toBe(
        'This node provides a mobile broadband Internet connection for the Wi-Fi System',
      );
    });

    it('is shown in compact mode too, beside the second line', async () => {
      const table = await settle(render(withModem(), new Map(), {compact: true}));

      expect(table.querySelectorAll('.internet-badge')).toHaveLength(1);
      expect(table.querySelector('.node-meta .internet-badge')).not.toBeNull();
    });
  });

  describe('compact layout', () => {
    it('puts a warning mark next to a node that has alerts', async () => {
      const table = await settle(render(forest(), alerts(), {compact: true}));

      expect(table.columns.map(({id}) => id)).toEqual(['name', 'clients']);

      const marks = [...table.querySelectorAll<HTMLElement>('.alert-mark')];

      expect(marks).toHaveLength(2);
      expect(marks[0]?.textContent).toBe('⚠');
      expect(marks[0]?.getAttribute('role')).toBe('img');
      expect(marks[0]?.getAttribute('aria-label')).toBe('Has alerts');
      expect(marks[0]?.closest('.node-meta')).not.toBeNull();
    });

    it('has no mark without alerts', async () => {
      const table = await settle(render(forest(), new Map(), {compact: true}));

      expect(table.querySelector('.alert-mark')).toBeNull();
    });
  });

  it('draws the mark and the cell icon in the warning colour', () => {
    expect(tableScss).toMatch(/\.alert-mark\s*\{[^}]*color: var\(--mndw-warning\);/s);
    expect(tableScss).toMatch(/\.alert-icon\s*\{[^}]*color: var\(--mndw-warning\);/s);
  });

  describe('connection hints', () => {
    const flapping: ParentHint = {kind: 'flapping', count: 4};
    const weaker: ParentHint = {
      kind: 'weaker-than-before',
      basis: 'rssi',
      before: {mac: 'ext-b', rssi: -55, txrate: null},
      now: {mac: 'ctl', rssi: -78, txrate: null},
    };
    const hints = (): NodeHintsByMac =>
      new Map<string, readonly ParentHint[]>([
        ['ext-a', [weaker]],
        ['ext-b', [flapping, weaker]],
        ['ext-c', [flapping]],
      ]);

    it('shows a short hint in the Alert column with the info icon, not the warning one', async () => {
      const table = await settle(render(forest(), new Map(), {hints: hints()}));
      const cell = table.querySelector('[data-testid="hint-cell"]');

      expect(alertCellText(table, 'ext-c')).toBe('Changes its connection often');
      expect(cell?.querySelector('mndw-icon')?.getAttribute('name')).toBe('info');
      expect(cell?.querySelector('mndw-icon')?.classList.contains('hint-icon')).toBe(true);
      expect(cell?.querySelector('.alert-icon')).toBeNull();
      expect(table.querySelector('[data-testid="alert-cell"]')).toBeNull();
    });

    it('says "weaker link" for a weaker-connection hint, adds +N for more hints, and keeps names out of the cell', async () => {
      const table = await settle(render(forest(), new Map(), {hints: hints()}));

      expect(alertCellText(table, 'ext-a')).toBe('Weaker link than before');
      expect(alertCellText(table, 'ext-b')).toBe('Changes its connection often +1');
      expect(table.textContent).not.toContain('Extender B it had');
    });

    it('keeps the full hints in the cell title, one per line', async () => {
      const table = await settle(render(forest(), new Map(), {hints: hints()}));
      const titleOf = (name: string): string | null | undefined => {
        return [...table.querySelectorAll('[data-testid="hint-cell"]')]
          .find((cell) => cell.textContent?.includes(name))
          ?.getAttribute('title');
      };

      expect(titleOf('Weaker link than before')).toBe(
        'May have picked a weaker connection: via Extender B it had −55 dBm, now −78 dBm via Controller.',
      );
      expect(titleOf('Changes its connection often +1')).toBe(
        'Changed its connection 4 times in the last hour.\n'
          + 'May have picked a weaker connection: via Extender B it had −55 dBm, now −78 dBm via Controller.',
      );
    });

    it('lets an alert keep the cell and counts the hint in the +N', async () => {
      const table = await settle(render(forest(), alerts(), {hints: hints()}));

      expect(alertCellText(table, 'ext-a')).toBe('No WPA3 support +1');
      expect(alertCellText(table, 'ext-b')).toBe('Device error +4');
      expect(table.querySelector('[data-testid="alert-cell"] .alert-icon')).not.toBeNull();
    });

    it('leaves a node without a hint empty, and sorts hints in with the alerts', async () => {
      const fixture = render(forest(), new Map(), {hints: hints()});
      const table = await settle(fixture);

      expect(alertCellText(table, 'ctl')).toBe('');

      table.shadowRoot.querySelector<HTMLButtonElement>('button[data-sort-column="alert"]')?.click();
      fixture.detectChanges();
      await settle(fixture);

      expect(rowKeys(table)).toEqual(['ctl', 'ext-a', 'ext-c', 'ext-b']);
    });

    it('adds nothing to the compact layout, which has no Alert column', async () => {
      const table = await settle(render(forest(), new Map(), {compact: true, hints: hints()}));

      expect(table.querySelector('.alert-mark')).toBeNull();
      expect(table.querySelector('[data-testid="hint-cell"]')).toBeNull();
    });

    it('draws the hint icon in the info color', () => {
      expect(tableScss).toMatch(/\.hint-icon\s*\{[^}]*color: var\(--mndw-info\);/s);
    });
  });
});
