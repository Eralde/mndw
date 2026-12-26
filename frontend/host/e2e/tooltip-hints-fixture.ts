import '@mndw/sdk/tokens.css';
import '@mndw/ui/styles.css';
import {type MndwTable, column, defineMndwUi} from '@mndw/ui';
import {svelteCell} from '@mndw/ui-svelte';
import {mount as mountSvelte} from 'svelte';
import Header from '../src/layout/Header.svelte';
import type {HostServices} from '../src/host-services.js';
import {createHostServicesContext} from '../src/host-services-context.js';
import {createThemeService} from '../src/services/theme.service.js';
import PackageNameCell from '../src/pages/opkg/PackageNameCell.svelte';
import {serviceAutostartRenderer} from '../src/pages/opkg/service-autostart-renderer.svelte.js';
import type {PackageCellRow} from '../src/pages/opkg/package-actions-renderer.svelte.js';
import type {ServiceRow} from '../src/pages/opkg/service-row.js';
import type {ServiceEntry} from '../src/services/service-client.js';
import '../src/styles/global.css';

declare global {
  interface Window {
    tooltipHintsFixture: {toggleCalls: () => number};
  }
}

const LONG_NAME = 'a-package-with-a-very-long-name-that-the-column-cuts-off';

function service(overrides: Partial<ServiceEntry>): ServiceRow {
  return {
    service: {
      name: 'S99demo',
      label: 'demo',
      state: 'running',
      enabledAtBoot: true,
      autostartPinned: false,
      protected: false,
      ...overrides,
    },
    busy: false,
    rowError: false,
    compact: false,
  };
}

function element(id: string): HTMLElement {
  const found = document.getElementById(id);

  if (found === null) {
    throw new Error(`Tooltip hints fixture element #${id} is missing`);
  }

  return found;
}

defineMndwUi();

// The header needs the real theme service only; the rest of the host services are never reached by what this page does.
const services = {theme: createThemeService({})} as HostServices;

mountSvelte(Header, {target: element('header'), context: createHostServicesContext(services)});

const lockedRenderer = serviceAutostartRenderer(() => {})();

lockedRenderer.mount({
  node: element('locked'),
  row: service({protected: true}),
  value: undefined,
  colId: 'autostart',
});

// The pinnable switch answers every toggle with a conflict, as the daemon does for a stale row: the row is replaced by
// a pinned one on the same cell, like the services panel does.
let toggleCalls = 0;

const pinnableRenderer = serviceAutostartRenderer(() => {
  toggleCalls += 1;

  setTimeout(
    () => {
      pinnableRenderer.update({
        node: element('pinnable'),
        row: service({autostartPinned: true}),
        value: undefined,
        colId: 'autostart',
      });
    },
    0,
  );
})();

pinnableRenderer.mount({
  node: element('pinnable'),
  row: service({}),
  value: undefined,
  colId: 'autostart',
});

window.tooltipHintsFixture = {toggleCalls: () => toggleCalls};

// The same cell outside the table: the table's own viewport (tabindex="-1") keeps Tab from reaching slotted cell
// content in Chromium, so the keyboard path of the cell is tested here and its clipping in the table below.
const packageRenderer = svelteCell<PackageCellRow, string>()(PackageNameCell);

for (const [id, name] of [['plain-long', LONG_NAME], ['plain-short', 'short']] as const) {
  packageRenderer().mount({
    node: element(id),
    row: {name, version: '1.0', description: '', status: 'installed'},
    value: name,
    colId: 'name',
  });
}

const table = document.createElement('mndw-table') as MndwTable<PackageCellRow>;

table.rowKey = 'name';
table.label = 'Packages';
table.columnMenu = false;
table.columns = [
  column<PackageCellRow>()({
    id: 'name',
    label: 'Package',
    accessor: (row) => row.name,
    width: '9rem',
    renderer: packageRenderer,
  }),
];
table.rows = [
  {name: LONG_NAME, version: '1.0', description: '', status: 'installed'},
  {name: 'short', version: '1.0', description: '', status: 'installed'},
];

element('packages').append(table);
