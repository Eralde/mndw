import {signal, ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {
  type ClientApplyResult,
  type ClientChange,
  type ClientIssue,
  type ClientSettings,
  ClientWriteError,
  type ClientWriteErrorCode,
} from '@mndw/sdk';
import {type TestI18n, type TestPluginContext, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MNDW_FIELD_TAG, MNDW_SELECT_TAG, MndwField, MndwSelect} from '@mndw/ui';
import type {ClientDetails} from '../../client-details-source';
import type {MwsClient, MwsNode} from '../../domain/mws/mws.types';
import {of} from 'rxjs';
import {MwsApiService, type SystemSettings} from '../../api/mws-api.service';
import {accessOptionsFor, accessSettingsOf} from '../../test-support/client-access-test-support';
import {ClientZonesStore} from '../../services/client-zones.store';
import {MwsDataService} from '../../services/mws-data.service';
import {DEVICE_CLIENTS, DEVICE_INTERFACES, OVERLAY, PLUGIN_TOASTS, TRANSLATOR} from '../../tokens';
import template from './client-drawer.component.html?raw';
import styles from './client-drawer.component.scss?raw';
import accessTemplate from './client-access.component.html?raw';
import accessStyles from './client-access.component.scss?raw';
import limitsTemplate from './client-limits.component.html?raw';
import limitsStyles from './client-limits.component.scss?raw';
import {ClientDrawerComponent} from './client-drawer.component';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';

if (!customElements.get(MNDW_FIELD_TAG)) {
  customElements.define(MNDW_FIELD_TAG, MndwField);
}

if (!customElements.get(MNDW_SELECT_TAG)) {
  customElements.define(MNDW_SELECT_TAG, MndwSelect);
}

const CONTROLLER_CID = '11111111-aaaa-4bbb-8ccc-0000000000c0';
const EXTENDER_CID = '11111111-aaaa-4bbb-8ccc-000000000001';
const STALE_CID = '11111111-aaaa-4bbb-8ccc-000000000099';
const MAC = '02:7d:4a:91:c3:43';
const OTHER_MAC = '02:7d:4a:91:c3:50';
const NEW_CID = '11111111-aaaa-4bbb-8ccc-000000000002';
const EXTENDER_MAC = '02:7d:4a:91:c3:10';

type Fixture = Awaited<ReturnType<typeof render>>;

let testI18n: TestI18n;
let context: TestPluginContext;
let controllerCid: string | null = null;
let settingsAnswer: () => ClientSettings | Promise<ClientSettings>;
let applyAnswer: (changes: readonly ClientChange[]) => ClientApplyResult | Promise<ClientApplyResult>;
let validateAnswer: (changes: readonly ClientChange[]) => readonly ClientIssue[];
let applyCalls: (readonly ClientChange[])[];
let save: ReturnType<typeof vi.fn>;
let refreshNow: ReturnType<typeof vi.fn>;
let remember: ReturnType<typeof vi.fn>;
let refreshZones: ReturnType<typeof vi.fn>;
let confirm: ReturnType<typeof vi.fn>;
let roots: ReturnType<typeof signal<MwsNode[]>>;
let systemSettings: SystemSettings;

function deferred<T>(): {promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void} {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });

  return {promise, resolve, reject};
}

function settingsOf(overrides: Partial<ClientSettings> = {}): ClientSettings {
  return {
    mac: MAC,
    name: 'Phone Anna',
    fixedIp: '192.168.1.100',
    lanNetworks: [
      {segment: 'Bridge0', description: 'Home', network: '192.168.1.0/24', address: '192.168.1.1'},
    ],
    wifi: {
      nodes: [],
      availableNodes: [{cid: CONTROLLER_CID, mac: '02:7d:4a:91:c3:01'}, {cid: EXTENDER_CID, mac: EXTENDER_MAC}],
      bands: [],
    },
    access: null,
    storedSchedule: null,
    schedules: [],
    policyIds: [],
    readAt: 0,
    ...overrides,
  } as ClientSettings;
}

function wifiOf(wifi: Partial<NonNullable<ClientSettings['wifi']>>): ClientSettings['wifi'] {
  return {...settingsOf().wifi, ...wifi} as ClientSettings['wifi'];
}

const written = (
  settings = settingsOf(),
  unconfirmed: ClientApplyResult extends infer R ? R extends {unconfirmed: infer U} ? U : never : never = [],
): ClientApplyResult => ({
  kind: 'written',
  settings,
  unconfirmed,
});

function failure(
  code: ClientWriteErrorCode,
  details: ConstructorParameters<typeof ClientWriteError>[2] = {},
): ClientWriteError {
  return new ClientWriteError(code, `${code} from the host`, details);
}

function makeDetails(
  connected = true,
  clientOverrides: Partial<MwsClient> = {},
  nodeOverrides: Partial<MwsNode> = {},
): ClientDetails {
  const client: MwsClient = {
    mac: MAC,
    name: 'Phone Anna',
    registered: true,
    ip: '192.168.1.23',
    uptime: 1483,
    lastSeen: 12,
    connection: 'wifi',
    port: null,
    speed: null,
    active: true,
    ...clientOverrides,
  };
  const node: MwsNode = {
    id: 'node-1',
    cid: EXTENDER_CID,
    name: 'Buddy 6 kitchen',
    model: null,
    ip: null,
    mac: EXTENDER_MAC,
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients: [client],
    dualBand: false,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
    ...nodeOverrides,
  };

  return {client, node, connected, remembered: null};
}

function makeController(): MwsNode {
  return {...makeDetails().node, id: 'controller', cid: null, name: 'Controller', mac: '02:7d:4a:91:c3:01',
    isController: true, clients: []};
}

async function settle(fixture?: Fixture): Promise<void> {
  for (let turn = 0; turn < 8; turn += 1) {
    await Promise.resolve();
  }

  fixture?.detectChanges();
}

async function render(
  connected = true,
  clientOverrides: Partial<MwsClient> = {},
  nodeOverrides: Partial<MwsNode> = {},
) {
  const fixture = TestBed.createComponent(ClientDrawerComponent);
  const details = makeDetails(connected, clientOverrides, nodeOverrides);

  roots.set([makeController(), details.node]);
  fixture.componentRef.setInput('details', details);
  fixture.detectChanges();

  await settle(fixture);

  return fixture;
}

const element = (fixture: Fixture, selector: string): HTMLElement & {value: string; readonly: boolean} | null =>
  fixture.nativeElement.querySelector(selector);

const text = (fixture: Fixture): string => fixture.nativeElement.textContent as string;

function setInput(fixture: Fixture, field: string, value: string): void {
  const input = element(fixture, `mndw-input[data-field="${field}"]`);

  if (input === null) {
    throw new Error(`no ${field} input`);
  }

  input.value = value;

  input.dispatchEvent(new Event('input', {bubbles: true}));
  fixture.detectChanges();
}

function setNode(fixture: Fixture, cid: string, checked: boolean): void {
  const checkbox = element(fixture, `[data-node-cid="${cid}"]`) as HTMLElement & {checked: boolean};

  checkbox.checked = checked;

  checkbox.dispatchEvent(new Event('change', {bubbles: true}));
  fixture.detectChanges();
}

function setBand(fixture: Fixture, segment: string, value: string): void {
  const select = element(fixture, `[data-band-segment="${segment}"]`) as HTMLElement & {value: string};

  select.value = value;

  select.dispatchEvent(new Event('change', {bubbles: true}));
  fixture.detectChanges();
}

async function clickSave(fixture: Fixture): Promise<void> {
  await fixture.componentInstance.saveSettings();

  fixture.detectChanges();
}

async function clickSaveAgain(fixture: Fixture): Promise<void> {
  (element(fixture, '[data-action="save-again"]') as HTMLElement).click();

  await settle(fixture);
}

describe('ClientDrawerComponent', () => {
  beforeEach(async () => {
    TestBed.resetTestingModule();

    settingsAnswer = () => settingsOf();
    controllerCid = null;
    applyAnswer = () => written();
    validateAnswer = () => [];
    applyCalls = [];
    save = vi.fn(() => Promise.resolve());
    refreshNow = vi.fn();
    remember = vi.fn();
    refreshZones = vi.fn();
    confirm = vi.fn(() => Promise.resolve(true));
    roots = signal<MwsNode[]>([]);
    systemSettings = {
      backhaulEnabled: false,
      autoApShutdownEnabled: false,
      autoUpdateEnabled: false,
      autoUpdateSchedule: null,
      schedules: {},
    };
    testI18n = createTestI18n(enCatalog);
    context = createTestPluginContext({
      device: {
        domain: {
          clients: {
            settings: () => settingsAnswer(),
            apply: (_mac, changes) => {
              applyCalls.push(changes);

              return applyAnswer(changes);
            },
            validate: (_mac, changes) => validateAnswer(changes),
            accessOptions: accessOptionsFor,
          },
        },
      },
    });

    await resolveComponentResources((url: string) => {
      const sources: Record<string, string> = {
        'client-drawer.component.html': template,
        'client-drawer.component.scss': styles,
        'client-access.component.html': accessTemplate,
        'client-access.component.scss': accessStyles,
        'client-limits.component.html': limitsTemplate,
        'client-limits.component.scss': limitsStyles,
      };
      const source = sources[url.split('/').at(-1) ?? ''];

      if (source === undefined) {
        throw new Error(`resource URL: ${url}`);
      }

      return Promise.resolve(source);
    });
    await TestBed.configureTestingModule({
      imports: [ClientDrawerComponent],
      providers: [
        {
          provide: TRANSLATOR,
          useValue: testI18n,
        },
        {
          provide: OVERLAY,
          useValue: {confirm},
        },
        {
          provide: DEVICE_CLIENTS,
          useValue: {...context.clients?.source, save},
        },
        {
          provide: DEVICE_INTERFACES,
          useValue: context.context.device.interfaces,
        },
        {
          provide: MwsApiService,
          useValue: {showSystemSettings: () => of(systemSettings)},
        },
        {
          provide: PLUGIN_TOASTS,
          useValue: context.context.toast,
        },
        {
          provide: ClientZonesStore,
          useValue: {remember, refresh: refreshZones, zones: () => ({entries: new Map(), controllerCid})},
        },
        {
          provide: MwsDataService,
          useValue: {refreshNow, roots},
        },
      ],
    }).compileComponents();
  });

  afterEach(() => {
    context.unmount();
  });

  describe('reading', () => {
    it('shows the client and loads the name and fixed IP from clients.settings() for its MAC', async () => {
      const fixture = await render();
      const lastSeen = testI18n.formatDuration(12, {style: 'short', maxUnits: 2});

      expect(context.clients?.settingsCalls).toEqual([MAC]);
      expect(element(fixture, '[data-field="name"]')?.value).toBe('Phone Anna');
      expect(element(fixture, '[data-field="static-ip"]')?.value).toBe('192.168.1.100');
      expect(text(fixture)).toContain('Connected');
      expect(text(fixture)).toContain('192.168.1.23');
      expect(text(fixture)).toContain('Buddy 6 kitchen');
      expect(text(fixture)).toContain('Wireless');
      expect(text(fixture)).toContain(`${lastSeen} ago`);
    });

    it('shows the loading text, then a failure with Retry that loads again', async () => {
      const first = deferred<ClientSettings>();

      settingsAnswer = () => first.promise;

      const fixture = await render();

      expect(text(fixture)).toContain('Loading current settings…');

      first.reject(new Error('offline'));
      await settle(fixture);

      expect(text(fixture)).toContain('Could not load client settings.');
      expect(element(fixture, '[data-field="name"]')).toBeNull();

      settingsAnswer = () => settingsOf();

      element(fixture, '[data-action="retry-settings"]')?.click();
      await settle(fixture);

      expect(element(fixture, '[data-field="name"]')?.value).toBe('Phone Anna');
    });

    it('ignores an answer that arrives for another client or after the drawer is gone', async () => {
      const slow = deferred<ClientSettings>();
      const other = '02:7d:4a:91:c3:99';

      settingsAnswer = () => slow.promise;

      const fixture = await render();

      settingsAnswer = () => settingsOf({mac: other, name: 'Other', fixedIp: null});

      fixture.componentRef.setInput('details', makeDetails(true, {mac: other, name: 'Other'}));
      fixture.detectChanges();
      await settle(fixture);
      slow.resolve(settingsOf());
      await settle(fixture);

      expect(element(fixture, '[data-field="name"]')?.value).toBe('Other');

      const gone = deferred<ClientSettings>();

      settingsAnswer = () => gone.promise;

      const closing = await render();

      closing.destroy();
      gone.resolve(settingsOf());
      await settle();

      expect(context.clients?.settingsCalls).toHaveLength(3);
    });

    it('keeps what is typed while the table behind the drawer refreshes the client', async () => {
      const fixture = await render();

      setInput(fixture, 'name', 'Typed name');
      fixture.componentRef.setInput('details', makeDetails(true, {name: 'Renamed elsewhere', ip: '192.168.1.77'}));
      fixture.detectChanges();
      await settle(fixture);

      expect(element(fixture, '[data-field="name"]')?.value).toBe('Typed name');
      expect(text(fixture)).toContain('192.168.1.77');
      expect(context.clients?.settingsCalls).toHaveLength(1);
    });

    it('starts the name of a client without one empty, hides Wi-Fi limits and says why', async () => {
      settingsAnswer = () => settingsOf({name: null, wifi: null});

      const fixture = await render(true, {registered: false, name: '192.168.1.23'});

      expect(element(fixture, '[data-field="name"]')?.value).toBe('');
      expect(element(fixture, '[data-client-limits="unregistered"]')?.textContent).toContain('Give the client a name');
      expect(element(fixture, '[data-node-cid]')).toBeNull();
    });

    it('shows the Wi-Fi limits after the name was saved', async () => {
      settingsAnswer = () => settingsOf({name: null, wifi: null});
      applyAnswer = () => written(settingsOf({name: 'New name'}));

      const fixture = await render(true, {registered: false});

      setInput(fixture, 'name', 'New name');
      await clickSave(fixture);

      expect(element(fixture, `[data-node-cid="${EXTENDER_CID}"]`)).not.toBeNull();
      expect(element(fixture, '[data-client-limits="unregistered"]')).toBeNull();
    });

    it('hides the Wi-Fi limits when the controller is the only node', async () => {
      settingsAnswer = () =>
        settingsOf({wifi: wifiOf({availableNodes: [{cid: CONTROLLER_CID, mac: '02:7d:4a:91:c3:01'}]})});

      const fixture = await render(true, {}, {deleted: true});

      expect(element(fixture, '[data-client-limits]')).toBeNull();
      expect(element(fixture, '[data-field="name"]')).not.toBeNull();
    });

    it('says the Wi-Fi limits could not be read, and Retry reloads without touching what is typed', async () => {
      settingsAnswer = () => settingsOf({wifi: null});

      const fixture = await render();

      expect(element(fixture, '[data-client-limits="error"]')?.textContent).toContain(
        'Could not load the Wi-Fi limits.',
      );

      setInput(fixture, 'static-ip', '192.168.1.40');

      settingsAnswer = () => settingsOf({fixedIp: '192.168.1.60'});

      element(fixture, '[data-action="retry-client-limits"]')?.click();
      await settle(fixture);

      expect(element(fixture, `[data-node-cid="${EXTENDER_CID}"]`)).not.toBeNull();
      expect(element(fixture, '[data-field="static-ip"]')?.value).toBe('192.168.1.40');
    });

    it('keeps the limits section and the focus while Retry reads', async () => {
      settingsAnswer = () => settingsOf({wifi: null});

      const fixture = await render();
      const reading = deferred<ClientSettings>();

      settingsAnswer = () => reading.promise;

      element(fixture, '[data-action="retry-client-limits"]')?.click();
      await settle(fixture);

      const loading = element(fixture, '[data-client-limits="loading"]');

      expect(element(fixture, '.client-limits')).not.toBeNull();
      expect(element(fixture, '[data-action="retry-client-limits"]')).toHaveProperty('disabled', true);
      expect(document.activeElement).toBe(loading);

      reading.resolve(settingsOf());
      await settle(fixture);

      expect(element(fixture, '[data-client-limits="loading"]')).toBeNull();
      expect(element(fixture, '[data-node-cid]')).not.toBeNull();
    });

    it('says nothing about Wi-Fi limits for a client without a name when only the controller is left', async () => {
      settingsAnswer = () => settingsOf({name: null, wifi: null});

      const fixture = await render(true, {registered: false}, {deleted: true});

      expect(element(fixture, '[data-client-limits]')).toBeNull();
    });
  });

  describe('saving', () => {
    it('sends only the fields that changed, in one apply, and then shows Saved', async () => {
      const fixture = await render();

      setInput(fixture, 'name', ' Phone Home ');
      await clickSave(fixture);

      expect(applyCalls).toEqual([[{kind: 'name', name: 'Phone Home'}]]);
      expect(refreshNow).toHaveBeenCalledOnce();
      expect(element(fixture, '[data-save-success]')?.textContent).toContain('Settings saved.');

      setInput(fixture, 'name', 'Phone Home 2');
      setInput(fixture, 'static-ip', '');
      await clickSave(fixture);

      expect(applyCalls[1]).toEqual([{kind: 'name', name: 'Phone Home 2'}, {kind: 'fixed-ip', ip: null}]);
    });

    it('sends nothing when nothing changed, and Cancel puts every field back', async () => {
      const fixture = await render();

      await clickSave(fixture);

      expect(applyCalls).toEqual([]);
      expect(element(fixture, '[data-action="save-settings"]')).toBeNull();

      setInput(fixture, 'name', 'Typed');
      setInput(fixture, 'static-ip', '192.168.1.5');
      element(fixture, '[data-action="cancel-settings"]')?.click();
      fixture.detectChanges();

      expect(element(fixture, '[data-field="name"]')?.value).toBe('Phone Anna');
      expect(element(fixture, '[data-field="static-ip"]')?.value).toBe('192.168.1.100');
      expect(element(fixture, '[data-action="cancel-settings"]')).toBeNull();
    });

    it('takes the rules from validate() and ties each issue to its field', async () => {
      validateAnswer = (changes) =>
        changes.flatMap((change, index): ClientIssue[] =>
          change.kind === 'name'
            ? [{change: index, code: 'NAME_INVALID'}]
            : change.kind === 'fixed-ip'
            ? [{change: index, code: 'IP_OUTSIDE_SEGMENTS', networks: ['192.168.1.0/24', '192.168.20.0/24']}]
            : []
        );

      const fixture = await render();

      setInput(fixture, 'name', 'x'.repeat(65));
      setInput(fixture, 'static-ip', '10.0.0.5');
      await settle(fixture);

      const [nameField, ipField] = [...fixture.nativeElement.querySelectorAll('mndw-field')] as MndwField[];

      await Promise.all([nameField?.updateComplete, ipField?.updateComplete]);

      expect(nameField?.error).toBe('Name must be 64 characters or fewer.');
      expect(ipField?.error).toBe('Enter an IPv4 address in one of these networks: 192.168.1.0/24, 192.168.20.0/24.');
      expect(element(fixture, '[data-field="name"]')?.getAttribute('aria-invalid')).toBe('true');
      expect(element(fixture, '[data-field="static-ip"]')?.getAttribute('aria-invalid')).toBe('true');

      await clickSave(fixture);

      expect(applyCalls).toEqual([]);
    });

    it('puts an issue of the second field under that field only', async () => {
      validateAnswer = (changes) =>
        changes.flatMap((change, index): ClientIssue[] =>
          change.kind === 'fixed-ip' ? [{change: index, code: 'IP_INVALID'}] : []
        );

      const fixture = await render();

      setInput(fixture, 'name', 'Renamed');
      setInput(fixture, 'static-ip', 'abc');
      await settle(fixture);

      const [nameField, ipField] = [...fixture.nativeElement.querySelectorAll('mndw-field')] as MndwField[];

      expect(nameField?.error).toBe('');
      expect(ipField?.error).toBe('Enter an IPv4 address in one of these networks: 192.168.1.0/24.');
    });

    it('gives the "network unavailable" text when the device named no network', async () => {
      settingsAnswer = () => settingsOf({lanNetworks: []});
      validateAnswer = (changes) =>
        changes.map((_change, index): ClientIssue => ({change: index, code: 'IP_OUTSIDE_SEGMENTS', networks: []}));

      const fixture = await render();

      setInput(fixture, 'static-ip', '192.168.1.40');
      await settle(fixture);

      expect(fixture.nativeElement.querySelectorAll('mndw-field')[1]?.error)
        .toBe('Could not identify a bridge network for this client.');
    });

    it('sends nothing twice while a save is running, and keeps the fields and the button focusable', async () => {
      const pending = deferred<ClientApplyResult>();

      applyAnswer = () => pending.promise;

      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');

      const first = fixture.componentInstance.saveSettings();

      fixture.detectChanges();
      await fixture.componentInstance.saveSettings();
      await settle(fixture);

      expect(applyCalls).toHaveLength(1);
      expect(element(fixture, '[data-field="name"]')?.hasAttribute('readonly')).toBe(true);
      expect(element(fixture, '[data-field="name"]')?.hasAttribute('disabled')).toBe(false);
      expect(element(fixture, '[data-action="save-settings"]')?.getAttribute('aria-disabled')).toBe('true');
      expect(element(fixture, '[data-action="save-settings"]')?.hasAttribute('disabled')).toBe(false);
      expect(element(fixture, '[data-action="save-settings"]')?.textContent).toContain('Saving…');
      expect(element(fixture, '[data-action="cancel-settings"]')?.hasAttribute('disabled')).toBe(true);

      pending.resolve(written(settingsOf({name: 'Phone Home'})));
      await first;
    });

    it('saves a client that is not connected now, and one with no current address, into any network', async () => {
      const fixture = await render(false);

      expect(element(fixture, '.client-state')?.classList.contains('disconnected')).toBe(true);

      setInput(fixture, 'static-ip', '192.168.1.40');
      await clickSave(fixture);

      expect(applyCalls).toEqual([[{kind: 'fixed-ip', ip: '192.168.1.40'}]]);
    });

    it('asks before removing the name, sends only that change when no field else changed, and drops the Wi-Fi limits', async () => {
      const fixture = await render();

      setNode(fixture, EXTENDER_CID, false);
      setInput(fixture, 'name', '');
      confirm.mockResolvedValueOnce(false);
      await clickSave(fixture);

      expect(confirm).toHaveBeenCalledOnce();
      expect(confirm.mock.calls[0]?.[0]).toMatchObject({title: 'Remove name?', danger: true});
      expect(confirm.mock.calls[0]?.[0].message).toContain(
        'Client settings (internet access policy, speed limit and others) will also be removed.',
      );
      expect(applyCalls).toEqual([]);

      await clickSave(fixture);

      expect(applyCalls).toEqual([[{kind: 'name', name: null}]]);
    });

    it('shows what the device holds after a write, not the spaces that were typed', async () => {
      applyAnswer = () => written(settingsOf({name: 'New'}));

      const fixture = await render();

      setInput(fixture, 'name', ' New ');
      await clickSave(fixture);

      expect(element(fixture, '[data-field="name"]')?.value).toBe('New');
      expect(element(fixture, '[data-action="save-settings"]')).toBeNull();
    });

    it('lets the map and the table behind read again after a refused save', async () => {
      applyAnswer = () => {
        throw failure('REFUSED', {settings: settingsOf(), failures: [{change: 0, message: 'no'}]});
      };

      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');
      await clickSave(fixture);

      expect(refreshNow).toHaveBeenCalledOnce();
    });
  });

  describe('Wi-Fi limits', () => {
    it('lists the nodes controller first, in the order of the topology, with offline and connected-now chips', async () => {
      settingsAnswer = () =>
        settingsOf({
          wifi: wifiOf({
            availableNodes: [{cid: EXTENDER_CID, mac: EXTENDER_MAC}, {cid: CONTROLLER_CID, mac: '02:7d:4a:91:c3:01'}],
          }),
        });

      const fixture = await render(true, {}, {isOnline: false});
      const rows = [...fixture.nativeElement.querySelectorAll('[data-node-cid]')] as HTMLElement[];

      expect(rows.map((row) => row.dataset.nodeCid)).toEqual([CONTROLLER_CID, EXTENDER_CID]);
      expect(rows.every((row) => (row as HTMLElement & {checked: boolean}).checked)).toBe(true);
      expect(rows[0]?.textContent).toContain('Controller');
      expect(rows[1]?.textContent).toContain('offline');
      expect(rows[1]?.textContent).toContain('connected now');
    });

    it('updates the offline chip when the topology changes while the drawer is open', async () => {
      const fixture = await render();
      const online = makeDetails().node;

      roots.set([makeController(), {...online, isOnline: false}]);
      fixture.detectChanges();

      expect(element(fixture, `[data-node-cid="${EXTENDER_CID}"]`)?.textContent).toContain('offline');
    });

    it('sends a node choice as the nodes, and every node as "all"', async () => {
      applyAnswer = () => written(settingsOf({wifi: wifiOf({nodes: [EXTENDER_CID]})}));

      const fixture = await render();

      setNode(fixture, CONTROLLER_CID, false);
      await clickSave(fixture);

      expect(applyCalls[0]).toEqual([{kind: 'wifi-nodes', nodes: [EXTENDER_CID]}]);

      setNode(fixture, CONTROLLER_CID, true);
      await clickSave(fixture);

      expect(applyCalls[1]).toEqual([{kind: 'wifi-nodes', nodes: 'all'}]);
    });

    it('asks before the client loses its current node, and sends nothing when that is refused', async () => {
      const fixture = await render();

      setNode(fixture, EXTENDER_CID, false);
      confirm.mockResolvedValueOnce(false);
      await clickSave(fixture);

      expect(confirm.mock.calls[0]?.[0]).toMatchObject({title: 'Save the Wi-Fi limits?'});
      expect(applyCalls).toEqual([]);
    });

    it('names the controller, marks it as the current node and asks before leaving it, under any address the host lists it', async () => {
      settingsAnswer = () =>
        settingsOf({
          wifi: wifiOf({
            availableNodes: [{cid: CONTROLLER_CID, mac: '02:7d:4a:91:c3:00'}, {cid: EXTENDER_CID, mac: EXTENDER_MAC}],
          }),
        });

      controllerCid = CONTROLLER_CID;

      const fixture = await render(
        true,
        {},
        {
          id: 'controller',
          cid: null,
          isController: true,
          mac: '02:7d:4a:91:c3:01',
          name: 'Controller',
        },
      );
      const row = element(fixture, `[data-node-cid="${CONTROLLER_CID}"]`);

      expect(row?.textContent).toContain('Controller');
      expect(row?.textContent).not.toContain('02:7d:4a:91:c3:00');
      expect(row?.textContent).not.toContain('offline');
      expect(row?.querySelector('[data-chip="current"]')).not.toBeNull();

      setNode(fixture, CONTROLLER_CID, false);
      confirm.mockResolvedValueOnce(false);
      await clickSave(fixture);

      expect(confirm.mock.calls[0]?.[0]).toMatchObject({title: 'Save the Wi-Fi limits?'});
    });

    it('puts the explanation of the nodes in a (?) beside the heading, with its own words', async () => {
      const fixture = await render();
      const heading = element(fixture, '.client-limit-heading');
      const help = heading?.querySelector('mndw-help') as (HTMLElement & {text: string; label: string}) | null;

      expect(heading?.querySelector('h5')?.textContent).toBe('Wi-Fi System nodes open for connection');
      expect(help?.text).toContain('By default, clients are able to roam between all the Wi-Fi System');
      expect(help?.label).toBe('Wi-Fi System nodes open for connection');
      expect(text(fixture)).not.toContain('By default, clients are able to roam');
    });

    it('offers "Allow all nodes" only while a node is not ticked, and gives the focus to the first node', async () => {
      const fixture = await render();
      const link = (): HTMLElement | null => element(fixture, '[data-action="allow-all-nodes"]');

      expect(link()).toBeNull();

      setNode(fixture, EXTENDER_CID, false);

      expect(link()).not.toBeNull();

      link()?.focus();
      link()?.click();
      await settle(fixture);

      expect(link()).toBeNull();
      expect(element(fixture, `[data-node-cid="${CONTROLLER_CID}"]`)).toHaveProperty('checked', true);
      expect(element(fixture, `[data-node-cid="${EXTENDER_CID}"]`)).toHaveProperty('checked', true);
      expect(document.activeElement).toBe(element(fixture, `[data-node-cid="${CONTROLLER_CID}"]`));
    });

    it('does not ask for a wired client or for a node that is not the current one', async () => {
      const wired = await render(true, {connection: 'wired'});

      setNode(wired, EXTENDER_CID, false);
      await clickSave(wired);

      expect(confirm).not.toHaveBeenCalled();
      expect(applyCalls).toHaveLength(1);
      expect(text(wired)).toContain('Applies when the client connects over Wi-Fi.');
    });

    it('needs one node: the rule is the NO_NODES issue of validate()', async () => {
      validateAnswer = (changes) =>
        changes.flatMap((change, index): ClientIssue[] =>
          change.kind === 'wifi-nodes' && change.nodes !== 'all' && change.nodes.length === 0
            ? [{change: index, code: 'NO_NODES'}]
            : []
        );

      const fixture = await render();

      setNode(fixture, CONTROLLER_CID, false);
      setNode(fixture, EXTENDER_CID, false);

      expect(element(fixture, '[data-client-limits="none-selected"]')?.textContent).toContain(
        'Choose at least one node.',
      );
      expect(element(fixture, '.client-limit-group')?.getAttribute('aria-describedby')).toContain(
        element(fixture, '[data-client-limits="none-selected"]')?.id,
      );

      await clickSave(fixture);

      expect(applyCalls).toEqual([]);

      element(fixture, '[data-action="allow-all-nodes"]')?.click();
      fixture.detectChanges();

      expect(element(fixture, '[data-client-limits="none-selected"]')).toBeNull();
    });

    it('keeps a node limit for a node the list no longer has, says so, and clears it with the next save', async () => {
      settingsAnswer = () => settingsOf({wifi: wifiOf({nodes: [STALE_CID, CONTROLLER_CID]})});

      const fixture = await render();

      expect(element(fixture, '[data-client-limits="stale"]')).not.toBeNull();
      expect(element(fixture, `[data-node-cid="${CONTROLLER_CID}"]`)).toHaveProperty('checked', true);
      expect(element(fixture, `[data-node-cid="${EXTENDER_CID}"]`)).toHaveProperty('checked', false);

      await clickSave(fixture);

      expect(applyCalls).toEqual([[{kind: 'wifi-nodes', nodes: [CONTROLLER_CID]}]]);
    });

    it('keeps every node allowed when one joined since the person allowed them all', async () => {
      settingsAnswer = () => settingsOf({wifi: wifiOf({nodes: [EXTENDER_CID]})});
      applyAnswer = () =>
        written(settingsOf({
          wifi: wifiOf({
            nodes: [],
            availableNodes: [
              {cid: CONTROLLER_CID, mac: '02:7d:4a:91:c3:01'},
              {cid: EXTENDER_CID, mac: EXTENDER_MAC},
              {cid: NEW_CID, mac: null},
            ],
          }),
        }));

      const fixture = await render();

      element(fixture, '[data-action="allow-all-nodes"]')?.click();
      await clickSave(fixture);

      expect(applyCalls[0]).toEqual([{kind: 'wifi-nodes', nodes: 'all'}]);
      expect(element(fixture, `[data-node-cid="${NEW_CID}"]`)).toHaveProperty('checked', true);

      setInput(fixture, 'name', 'Phone Home');
      await clickSave(fixture);

      expect(applyCalls[1]).toEqual([{kind: 'name', name: 'Phone Home'}]);
    });

    it('sends nothing when the client changed while the question was open', async () => {
      const answer = deferred<boolean>();

      confirm.mockReturnValueOnce(answer.promise);

      const fixture = await render();

      setNode(fixture, EXTENDER_CID, false);

      const saving = fixture.componentInstance.saveSettings();

      await settle();

      settingsAnswer = () => settingsOf({mac: OTHER_MAC, name: 'Tablet'});

      fixture.componentRef.setInput('details', makeDetails(true, {mac: OTHER_MAC, name: 'Tablet'}));
      await settle(fixture);
      answer.resolve(true);
      await saving;

      expect(applyCalls).toEqual([]);
    });

    it('does not ask for a client that is offline, whatever node it was on', async () => {
      const fixture = await render(false);

      setNode(fixture, EXTENDER_CID, false);
      await clickSave(fixture);

      expect(confirm).not.toHaveBeenCalled();
      expect(applyCalls).toHaveLength(1);
    });

    it('sends a band choice, labels two segments by name, and keeps a 6 GHz pin read-only', async () => {
      settingsAnswer = () =>
        settingsOf({
          wifi: wifiOf({
            bands: [
              {segment: 'Bridge0', choice: 'both'},
              {segment: 'Bridge1', choice: 'other'},
            ],
          }),
        });

      context.interfaces.setReplies({
        ...context.interfaces.replies,
        show: {
          interface: [
            {id: 'Bridge0', type: 'Bridge', description: 'Home'},
            {id: 'Bridge1', type: 'Bridge', description: 'Guest'},
          ],
        },
      } as never);

      const fixture = await render();
      const fields = [...fixture.nativeElement.querySelectorAll('.client-limit-bands mndw-field')] as MndwField[];

      await Promise.all(fields.map((field) => field.updateComplete));

      expect(
        [...fixture.nativeElement.querySelectorAll('.client-limit-bands .mndw-field__label')].map((label) =>
          label.firstChild?.textContent?.trim()
        ),
      ).toEqual(['Segment Home', 'Segment Guest']);
      expect(element(fixture, '[data-band-segment="Bridge1"]')).toHaveProperty('disabled', true);

      setBand(fixture, 'Bridge0', '5');
      await clickSave(fixture);

      expect(applyCalls).toEqual([[{kind: 'wifi-band', segment: 'Bridge0', band: '5'}]]);
    });

    it('names a single segment by the section instead of a label', async () => {
      settingsAnswer = () => settingsOf({wifi: wifiOf({bands: [{segment: 'Bridge0', choice: '2.4'}]})});

      const fixture = await render();

      expect(element(fixture, '[data-band-segment="Bridge0"]')?.getAttribute('aria-label')).toBe(
        'Wi-Fi bands open for connection',
      );
      expect(element(fixture, '[data-band-segment="Bridge0"]')).toHaveProperty('value', '2.4');
    });

    it('labels the section and its groups for a screen reader', async () => {
      settingsAnswer = () => settingsOf({wifi: wifiOf({bands: [{segment: 'Bridge0', choice: 'both'}]})});

      const fixture = await render();
      const groups = [...fixture.nativeElement.querySelectorAll('.client-limit-group[role="group"]')] as HTMLElement[];

      expect(element(fixture, '.client-limits')?.getAttribute('aria-label')).toContain(
        'Wi-Fi bands open for connection',
      );
      expect(groups).toHaveLength(2);
      expect(groups.every((group) => group.getAttribute('aria-labelledby') === group.querySelector('h5')?.id)).toBe(
        true,
      );
      // The nodes' explanation is in the (?) beside the heading; the bands keep theirs under them.
      expect(groups[0]?.getAttribute('aria-describedby')).toBeNull();
      expect(groups[1]?.getAttribute('aria-describedby')).toBe(groups[1]?.querySelector('.client-limits-hint')?.id);
    });

    it('shows a saved limit in the table at once', async () => {
      applyAnswer = () => written(settingsOf({wifi: wifiOf({nodes: [EXTENDER_CID]})}));

      const fixture = await render();

      setNode(fixture, CONTROLLER_CID, false);
      await clickSave(fixture);

      expect(remember).toHaveBeenCalledWith(MAC, [EXTENDER_CID]);
    });
  });

  describe('what became of a save', () => {
    async function editName(fixture: Fixture, name = 'Phone Home'): Promise<void> {
      setInput(fixture, 'name', name);
      await clickSave(fixture);
    }

    it('says which change the device does not show yet, and stays on the written values', async () => {
      applyAnswer = () => written(settingsOf({name: 'Phone Home'}), [{change: 0, fields: ['name']}]);

      const fixture = await render();

      await editName(fixture);

      expect(element(fixture, '[data-save-warning]')?.textContent)
        .toBe('The device accepted the changes but does not show them yet: Name.');
      expect(element(fixture, '[data-field="name"]')?.value).toBe('Phone Home');
      expect(element(fixture, '[data-save-success]')).toBeNull();
    });

    it('counts a write whose list read failed as saved', async () => {
      applyAnswer = () => ({kind: 'written-not-reread', settings: settingsOf({name: 'Phone Home'}),
        error: new Error('x')});

      const fixture = await render();

      await editName(fixture);

      expect(element(fixture, '[data-save-success]')).not.toBeNull();
    });

    it('offers Save again after NOT_SAVED, keeps the warning while editing, and saves once per press', async () => {
      applyAnswer = () => {
        throw failure(
          'NOT_SAVED',
          {settings: settingsOf({name: 'Phone Home'}), failures: [{change: 'save', message: 'no'}]},
        );
      };

      const fixture = await render();

      await editName(fixture);

      expect(element(fixture, '[data-save-not-saved]')?.textContent).toContain('are not saved and will be lost');

      setInput(fixture, 'static-ip', '192.168.1.5');
      setInput(fixture, 'static-ip', '192.168.1.100');

      expect(element(fixture, '[data-action="save-again"]')).not.toBeNull();

      const pending = deferred<void>();

      save.mockReturnValueOnce(pending.promise);
      (element(fixture, '[data-action="save-again"]') as HTMLElement).click();
      (element(fixture, '[data-action="save-again"]') as HTMLElement).click();
      pending.resolve();
      await settle(fixture);

      expect(save).toHaveBeenCalledOnce();
      expect(element(fixture, '[data-save-not-saved]')).toBeNull();
      expect(element(fixture, '[data-save-success]')).not.toBeNull();
    });

    it('keeps the warning and Save again when Save again gets no answer or is refused', async () => {
      applyAnswer = () => {
        throw failure(
          'NOT_SAVED',
          {settings: settingsOf({name: 'Phone Home'}), failures: [{change: 'save', message: 'no'}]},
        );
      };

      const fixture = await render();

      await editName(fixture);
      save.mockRejectedValueOnce(failure('NO_ANSWER'));
      await clickSaveAgain(fixture);

      expect(element(fixture, '[data-save-not-saved]')).not.toBeNull();
      expect(element(fixture, '[data-save-error]')?.textContent).toContain('The device did not answer.');

      save.mockRejectedValueOnce(failure('NOT_SAVED'));
      await clickSaveAgain(fixture);

      expect(element(fixture, '[data-save-not-saved]')).not.toBeNull();
    });

    it('says a refused change in full with the device text, and keeps what was typed', async () => {
      applyAnswer = () => {
        throw failure('REFUSED', {settings: settingsOf(), failures: [{change: 0, message: 'name is taken'}]});
      };

      const fixture = await render();

      await editName(fixture);

      expect(element(fixture, '[data-save-error]')?.textContent).toBe('Could not save client settings. name is taken');
      expect(element(fixture, '[data-field="name"]')?.value).toBe('Phone Home');
    });

    it('says a part refused, saves the rest, and never shows the host sentences', async () => {
      applyAnswer = () => {
        throw failure(
          'REFUSED',
          {
            settings: settingsOf({name: 'Phone Home'}),
            failures: [
              {change: 1, message: 'The device refused this change.'},
              {change: 'save', message: 'The device refused the configuration save.'},
            ],
          },
        );
      };

      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');
      setInput(fixture, 'static-ip', '192.168.1.40');
      await clickSave(fixture);

      expect(element(fixture, '[data-save-error]')?.textContent).toBe('Some settings could not be saved.');
      expect(element(fixture, '[data-save-not-saved]')).not.toBeNull();
      expect(element(fixture, '[data-field="static-ip"]')?.value).toBe('192.168.1.40');
      expect(text(fixture)).not.toContain('refused the configuration save');
    });

    it('says the device did not answer, keeps what was typed, and saves the configuration when the retry finds nothing to write', async () => {
      applyAnswer = () => {
        throw failure('NO_ANSWER', {settings: settingsOf()});
      };

      const fixture = await render();

      await editName(fixture);

      expect(element(fixture, '[data-save-error]')?.textContent).toContain('The device did not answer.');
      expect(element(fixture, '[data-field="name"]')?.value).toBe('Phone Home');

      applyAnswer = () => ({kind: 'unchanged'});

      await clickSave(fixture);

      expect(save).toHaveBeenCalledOnce();
      expect(element(fixture, '[data-save-success]')).not.toBeNull();
    });

    it('does not call an unchanged answer saved, while earlier changes are still not saved', async () => {
      applyAnswer = () => {
        throw failure(
          'NOT_SAVED',
          {settings: settingsOf({name: 'Phone Home'}), failures: [{change: 'save', message: 'no'}]},
        );
      };

      const fixture = await render();

      await editName(fixture);

      applyAnswer = () => ({kind: 'unchanged'});

      setInput(fixture, 'static-ip', '192.168.1.5');
      save.mockRejectedValueOnce(failure('NOT_SAVED'));
      await clickSave(fixture);

      expect(save).toHaveBeenCalledOnce();
      expect(element(fixture, '[data-save-success]')).toBeNull();
    });

    it.each(['INVALID', 'UNSUPPORTED'] as const)(
      'shows the generic failure for %s and takes the fresh settings',
      async (code) => {
        applyAnswer = () => {
          throw failure(code, {settings: settingsOf({fixedIp: '192.168.1.60'})});
        };

        const fixture = await render();

        await editName(fixture);

        expect(element(fixture, '[data-save-error]')?.textContent).toBe('Could not save client settings.');
        expect(element(fixture, '[data-field="static-ip"]')?.value).toBe('192.168.1.60');
        expect(element(fixture, '[data-field="name"]')?.value).toBe('Phone Home');
      },
    );

    it('says the device may hold the change when the session ended before it answered', async () => {
      applyAnswer = () => {
        throw new DOMException('The operation was aborted.', 'AbortError');
      };

      const fixture = await render();

      await editName(fixture);

      expect(element(fixture, '[data-save-error]')?.textContent).toContain('The device did not answer.');
    });

    it('takes the stored value for a field the person did not touch, from a failed write', async () => {
      applyAnswer = () => {
        throw failure(
          'REFUSED',
          {settings: settingsOf({fixedIp: '192.168.1.50'}), failures: [{change: 0, message: 'no'}]},
        );
      };

      const fixture = await render();

      await editName(fixture);

      expect(element(fixture, '[data-field="static-ip"]')?.value).toBe('192.168.1.50');
    });

    it('sends the write the person confirmed even when the drawer was closed while the question was open', async () => {
      const answer = deferred<boolean>();

      confirm.mockReturnValueOnce(answer.promise);

      const fixture = await render();

      setInput(fixture, 'name', '');

      const saving = fixture.componentInstance.saveSettings();

      await settle();
      fixture.destroy();
      answer.resolve(true);
      await saving;

      expect(applyCalls).toEqual([[{kind: 'name', name: null}]]);
    });

    describe('the device already holds the values', () => {
      it('shows what the device holds, with Save off, and tells the table the nodes', async () => {
        applyAnswer = () => ({kind: 'unchanged'});

        const fixture = await render();

        settingsAnswer = () => settingsOf({name: 'TV', wifi: wifiOf({nodes: [EXTENDER_CID]})});

        await editName(fixture, 'TV');

        expect(element(fixture, '[data-save-success]')).not.toBeNull();
        expect(element(fixture, '[data-save-error]')).toBeNull();
        expect(element(fixture, '[data-action="save-settings"]')).toBeNull();
        expect(element(fixture, `[data-node-cid="${CONTROLLER_CID}"]`)).toHaveProperty('checked', false);
        expect(remember).toHaveBeenCalledWith(MAC, [EXTENDER_CID]);
        expect(element(fixture, '[data-field="name"]')?.value).toBe('TV');
      });

      it('keeps what is shown when the device cannot be read again', async () => {
        applyAnswer = () => ({kind: 'unchanged'});

        const fixture = await render();

        settingsAnswer = () => Promise.reject(new Error('offline'));

        await editName(fixture, 'TV');

        expect(element(fixture, '[data-save-success]')).not.toBeNull();
        expect(element(fixture, '[data-field="name"]')?.value).toBe('TV');
      });
    });

    describe('what an earlier answer left behind', () => {
      const notSaved = (): never => {
        throw failure(
          'NOT_SAVED',
          {settings: settingsOf({name: 'Phone Home'}), failures: [{change: 'save', message: 'no'}]},
        );
      };

      it('keeps the warning and Save again when the next save is refused, save included', async () => {
        applyAnswer = notSaved;

        const fixture = await render();

        await editName(fixture);

        applyAnswer = () => {
          throw failure(
            'REFUSED',
            {
              settings: settingsOf({name: 'Phone Home'}),
              failures: [{change: 0, message: 'no'}, {change: 'save', message: 'no'}],
            },
          );
        };

        setInput(fixture, 'static-ip', '192.168.1.40');
        await clickSave(fixture);

        expect(element(fixture, '[data-save-error]')?.textContent).toBe('Could not save client settings. no');
        expect(element(fixture, '[data-save-not-saved]')).not.toBeNull();
        expect(element(fixture, '[data-action="save-again"]')).not.toBeNull();
      });

      it('keeps the warning and Save again when the next save is not even sent', async () => {
        applyAnswer = notSaved;

        const fixture = await render();

        await editName(fixture);

        applyAnswer = () => {
          throw failure('INVALID', {settings: settingsOf({name: 'Phone Home'})});
        };

        setInput(fixture, 'static-ip', '192.168.1.40');
        await clickSave(fixture);

        expect(element(fixture, '[data-save-not-saved]')).not.toBeNull();
        expect(element(fixture, '[data-action="save-again"]')).not.toBeNull();
      });

      it('still saves the configuration after a missing answer and a refused save', async () => {
        applyAnswer = () => {
          throw failure('NO_ANSWER', {settings: settingsOf()});
        };

        const fixture = await render();

        await editName(fixture);

        applyAnswer = () => {
          throw failure('INVALID', {settings: settingsOf()});
        };

        await clickSave(fixture);

        applyAnswer = () => ({kind: 'unchanged'});

        await clickSave(fixture);

        expect(save).toHaveBeenCalledOnce();
      });

      it('drops the warning when the next save works, even with a part refused', async () => {
        applyAnswer = notSaved;

        const fixture = await render();

        await editName(fixture);

        applyAnswer = () => {
          throw failure(
            'REFUSED',
            {settings: settingsOf({name: 'Phone Home'}), failures: [{change: 1, message: 'no'}]},
          );
        };

        setInput(fixture, 'name', 'Phone Again');
        setInput(fixture, 'static-ip', '192.168.1.40');
        await clickSave(fixture);

        expect(element(fixture, '[data-save-not-saved]')).toBeNull();
        expect(element(fixture, '[data-save-error]')?.textContent).toContain('Some settings could not be saved.');
      });
    });

    describe('a node change the device did not take', () => {
      const refusedNodes = (nodes: string[]) => (): never => {
        throw failure(
          'REFUSED',
          {settings: settingsOf({wifi: wifiOf({nodes})}), failures: [{change: 0, message: 'rejected'}]},
        );
      };

      it('says the client may be allowed nowhere only when entries are left and none is a node that exists', async () => {
        settingsAnswer = () => settingsOf({wifi: wifiOf({nodes: [EXTENDER_CID, STALE_CID]})});
        applyAnswer = refusedNodes([STALE_CID]);

        const fixture = await render();

        element(fixture, '[data-action="allow-all-nodes"]')?.click();
        await clickSave(fixture);

        expect(element(fixture, '[data-save-error]')?.textContent).toBe(
          'Could not clear a stale node limit. The client may end up allowed nowhere. rejected',
        );
      });

      it('says a part may have been saved when the client is still allowed on a node that exists', async () => {
        settingsAnswer = () => settingsOf({wifi: wifiOf({nodes: [EXTENDER_CID, STALE_CID]})});
        applyAnswer = refusedNodes([EXTENDER_CID]);

        const fixture = await render();

        element(fixture, '[data-action="allow-all-nodes"]')?.click();
        await clickSave(fixture);

        expect(element(fixture, '[data-save-error]')?.textContent).toBe('Some settings could not be saved. rejected');
      });

      it('decides it from the client that was saved, not from the one that is open now', async () => {
        const slow = deferred<ClientApplyResult>();

        settingsAnswer = () => settingsOf({wifi: wifiOf({nodes: [EXTENDER_CID]})});
        applyAnswer = () => slow.promise;

        const fixture = await render();

        setNode(fixture, CONTROLLER_CID, true);

        const saving = fixture.componentInstance.saveSettings();

        await settle();

        settingsAnswer = () => settingsOf({mac: OTHER_MAC, name: 'Tablet', wifi: wifiOf({nodes: [STALE_CID]})});

        fixture.componentRef.setInput('details', makeDetails(true, {mac: OTHER_MAC, name: 'Tablet'}));
        await settle(fixture);
        await settle(fixture);
        slow.reject(
          failure(
            'REFUSED',
            {
              settings: settingsOf({wifi: wifiOf({nodes: [EXTENDER_CID]})}),
              failures: [{change: 0, message: 'rejected'}],
            },
          ),
        );
        await saving;

        expect(context.toastCalls.at(-1)).toMatchObject({message: 'Some settings could not be saved. rejected'});
      });

      it('gives the table the nodes the device has after a part was refused, and reads again when there was no answer', async () => {
        settingsAnswer = () => settingsOf({wifi: wifiOf({nodes: [EXTENDER_CID]})});
        applyAnswer = refusedNodes([EXTENDER_CID, CONTROLLER_CID]);

        const fixture = await render();

        setNode(fixture, CONTROLLER_CID, true);
        await clickSave(fixture);

        expect(remember).toHaveBeenCalledWith(MAC, [EXTENDER_CID, CONTROLLER_CID]);
        expect(refreshZones).not.toHaveBeenCalled();

        applyAnswer = () => {
          throw failure('NO_ANSWER', {settings: settingsOf()});
        };

        setInput(fixture, 'name', 'Phone Home');
        await clickSave(fixture);

        expect(refreshZones).toHaveBeenCalledOnce();
      });
    });

    it('names the segments after a client got its first name', async () => {
      settingsAnswer = () => settingsOf({name: null, wifi: null});
      applyAnswer = () =>
        written(settingsOf({
          name: 'New',
          wifi: wifiOf({bands: [{segment: 'Bridge0', choice: 'both'}, {segment: 'Bridge1', choice: 'both'}]}),
        }));

      context.interfaces.setReplies({
        ...context.interfaces.replies,
        show: {
          interface: [
            {id: 'Bridge0', type: 'Bridge', description: 'Home'},
            {id: 'Bridge1', type: 'Bridge', description: 'Guest'},
          ],
        },
      } as never);

      const fixture = await render(true, {registered: false});

      setInput(fixture, 'name', 'New');
      await clickSave(fixture);
      await settle(fixture);

      const fields = [...fixture.nativeElement.querySelectorAll('.client-limit-bands mndw-field')] as MndwField[];

      await Promise.all(fields.map((field) => field.updateComplete));

      expect(
        [...fixture.nativeElement.querySelectorAll('.client-limit-bands .mndw-field__label')].map((label) =>
          label.firstChild?.textContent?.trim()
        ),
      ).toEqual(['Segment Home', 'Segment Guest']);
    });

    it('takes the client out of the table without a read when the name was removed and no limits are left', async () => {
      applyAnswer = () => written(settingsOf({name: null, wifi: null}));

      const fixture = await render();

      setInput(fixture, 'name', '');
      await clickSave(fixture);

      expect(remember).toHaveBeenCalledWith(MAC, []);
      expect(refreshZones).not.toHaveBeenCalled();
    });

    it('gives the focus to the note "Settings saved." when Save again worked and its button is gone', async () => {
      applyAnswer = () => {
        throw failure(
          'NOT_SAVED',
          {settings: settingsOf({name: 'Phone Home'}), failures: [{change: 'save', message: 'no'}]},
        );
      };

      const fixture = await render();

      await editName(fixture);
      (element(fixture, '[data-action="save-again"]') as HTMLElement).focus();
      await clickSaveAgain(fixture);
      await settle(fixture);

      expect(element(fixture, '[data-action="save-again"]')).toBeNull();
      expect(element(fixture, '[data-action="save-settings"]')).toBeNull();
      expect(document.activeElement).toBe(element(fixture, '[data-save-success]'));
    });

    it('gives the focus to the note "Settings saved." when Save was pressed and the buttons are gone', async () => {
      applyAnswer = () => written(settingsOf({name: 'Phone Home'}));

      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');
      (element(fixture, '[data-action="save-settings"]') as HTMLElement).focus();
      await clickSave(fixture);
      await settle(fixture);

      expect(element(fixture, '[data-action="save-settings"]')).toBeNull();
      expect(element(fixture, '[data-save-success]')?.textContent).toContain('Settings saved.');
      expect(element(fixture, '[data-save-success]')?.getAttribute('tabindex')).toBe('-1');
      expect(document.activeElement).toBe(element(fixture, '[data-save-success]'));
    });

    it('leaves the focus in a field when a save from the keyboard worked', async () => {
      applyAnswer = () => written(settingsOf({name: 'Phone Home'}));

      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');
      (element(fixture, '[data-field="name"]') as HTMLElement).focus();
      await clickSave(fixture);
      await settle(fixture);

      expect(element(fixture, '[data-save-success]')).not.toBeNull();
      expect(document.activeElement).not.toBe(element(fixture, '[data-save-success]'));
    });

    it('leaves the focus of another field alone when Save again worked', async () => {
      applyAnswer = () => {
        throw failure(
          'NOT_SAVED',
          {settings: settingsOf({name: 'Phone Home'}), failures: [{change: 'save', message: 'no'}]},
        );
      };

      const fixture = await render();

      await editName(fixture);

      const field = element(fixture, '[data-field="static-ip"]') as HTMLElement;

      field.focus();
      await clickSaveAgain(fixture);
      await settle(fixture);

      expect(document.activeElement).toBe(field);
    });

    it('does not move the focus when it was nowhere while Save again worked', async () => {
      applyAnswer = () => {
        throw failure(
          'NOT_SAVED',
          {settings: settingsOf({name: 'Phone Home'}), failures: [{change: 'save', message: 'no'}]},
        );
      };

      const fixture = await render();

      await editName(fixture);
      (document.activeElement as HTMLElement | null)?.blur();
      await clickSaveAgain(fixture);
      await settle(fixture);

      expect(document.activeElement).not.toBe(element(fixture, '[data-save-success]'));
    });

    it('offers Save again after a missing answer when nothing is left to change', async () => {
      applyAnswer = () => {
        throw failure('NO_ANSWER', {settings: settingsOf()});
      };

      const fixture = await render();

      await editName(fixture);

      applyAnswer = () => {
        throw failure('INVALID', {settings: settingsOf()});
      };

      setInput(fixture, 'name', 'Phone Again');
      await clickSave(fixture);
      setInput(fixture, 'name', 'Phone Anna');

      expect(element(fixture, '[data-action="save-settings"]')?.getAttribute('aria-disabled')).toBe('true');

      await clickSaveAgain(fixture);

      expect(save).toHaveBeenCalledOnce();
      expect(element(fixture, '[data-action="save-again"]')).toBeNull();
    });

    it('asks for the segment names again at the next settings when reading them failed', async () => {
      settingsAnswer = () =>
        settingsOf({
          wifi: wifiOf({bands: [{segment: 'Bridge0', choice: 'both'}, {segment: 'Bridge1', choice: 'both'}]}),
        });
      applyAnswer = () => written(settingsAnswer() as ClientSettings);

      const fixture = await render();

      context.interfaces.setReplies({
        ...context.interfaces.replies,
        show: {
          interface: [{id: 'Bridge0', type: 'Bridge', description: 'Home'}, {id: 'Bridge1', type: 'Bridge',
            description: 'Guest'}],
        },
      } as never);
      setInput(fixture, 'name', 'Phone Home');
      await clickSave(fixture);
      await settle(fixture);

      const fields = [...fixture.nativeElement.querySelectorAll('.client-limit-bands mndw-field')] as MndwField[];

      await Promise.all(fields.map((field) => field.updateComplete));

      expect(
        [...fixture.nativeElement.querySelectorAll('.client-limit-bands .mndw-field__label')].map((label) =>
          label.firstChild?.textContent?.trim()
        ),
      ).toEqual(['Segment Home', 'Segment Guest']);
    });

    it('leaves another client opened during a save untouched, and tells the late result in a toast', async () => {
      const slow = deferred<ClientApplyResult>();

      applyAnswer = () => slow.promise;

      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');

      const priority = element(fixture, '[data-field="priority"]') as HTMLElement & {value: string};

      priority.value = '2';

      priority.dispatchEvent(new Event('change', {bubbles: true}));

      const saving = fixture.componentInstance.saveSettings();

      await settle();

      settingsAnswer = () => settingsOf({mac: OTHER_MAC, name: 'Tablet', fixedIp: '192.168.1.77'});

      fixture.componentRef.setInput('details', makeDetails(true, {mac: OTHER_MAC, name: 'Tablet'}));
      await settle(fixture);
      await settle(fixture);
      setInput(fixture, 'name', 'Tablet 2');

      expect(element(fixture, '[data-action="save-settings"]')?.getAttribute('aria-disabled')).toBeNull();

      slow.reject(failure('NOT_SAVED', {settings: settingsOf({name: 'Phone Home'})}));
      await saving;
      fixture.detectChanges();

      expect(element(fixture, '[data-save-not-saved]')).toBeNull();
      expect(element(fixture, '[data-field="name"]')?.value).toBe('Tablet 2');
      expect(element(fixture, '[data-field="static-ip"]')?.value).toBe('192.168.1.77');
      expect(element(fixture, '[data-field="priority"]')?.value).toBe('');
      expect(context.toastCalls.at(-1)).toMatchObject({type: 'warning'});

      applyAnswer = () => written(settingsOf({mac: OTHER_MAC, name: 'Tablet 2'}));

      await clickSave(fixture);

      expect(applyCalls).toEqual([
        [{kind: 'name', name: 'Phone Home'}, {kind: 'priority', priority: 2}],
        [{kind: 'name', name: 'Tablet 2'}],
      ]);
    });

    it('also says in the toast that a part refused is not saved', async () => {
      const slow = deferred<ClientApplyResult>();

      applyAnswer = () => slow.promise;

      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');
      setInput(fixture, 'static-ip', '192.168.1.40');

      const saving = fixture.componentInstance.saveSettings();

      await settle();
      fixture.destroy();
      slow.reject(
        failure(
          'REFUSED',
          {
            settings: settingsOf(),
            failures: [{change: 1, message: 'no'}, {change: 'save', message: 'no'}],
          },
        ),
      );
      await saving;

      expect(context.toastCalls.at(-1)).toMatchObject({
        type: 'error',
        message: expect.stringContaining('are not saved and will be lost'),
      });
    });

    it('tells a result that comes after the drawer closed in a toast, with the accepted text', async () => {
      const pending = deferred<ClientApplyResult>();

      applyAnswer = () => pending.promise;

      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');

      const saving = fixture.componentInstance.saveSettings();

      await settle();
      fixture.destroy();
      pending.resolve(written(settingsOf({name: 'Phone Home'})));
      await saving;

      expect(context.toastCalls).toEqual([
        expect.objectContaining({type: 'success', message: 'Settings saved.',
          options: {key: `client-settings-${MAC}`}}),
      ]);

      const other = await render();

      setInput(other, 'name', 'Again');

      const failing = deferred<ClientApplyResult>();

      applyAnswer = () => failing.promise;

      const second = other.componentInstance.saveSettings();

      await settle();
      other.destroy();
      failing.reject(failure('NOT_SAVED', {settings: settingsOf()}));
      await second;

      expect(context.toastCalls.at(-1)).toMatchObject({type: 'warning'});
    });
  });

  describe('access and speed', () => {
    const withAccess = (overrides: Partial<ClientSettings> = {}): ClientSettings =>
      settingsOf({...accessSettingsOf(), mac: MAC, name: 'Phone Anna', fixedIp: '192.168.1.100',
        wifi: settingsOf().wifi, lanNetworks: settingsOf().lanNetworks, ...overrides});

    async function pick(fixture: Fixture, field: string, value: string): Promise<void> {
      const select = element(fixture, `[data-field="${field}"]`) as HTMLElement & {value: string};

      select.value = value;

      select.dispatchEvent(new Event('change', {bubbles: true}));
      await settle(fixture);
    }

    async function tickBox(fixture: Fixture, field: string, checked: boolean): Promise<void> {
      const box = element(fixture, `[data-field="${field}"]`) as unknown as HTMLElement & {checked: boolean};

      box.checked = checked;

      box.dispatchEvent(new Event('change', {bubbles: true}));
      await settle(fixture);
    }

    beforeEach(() => {
      settingsAnswer = () => withAccess();
    });

    afterEach(() => {
      Reflect.deleteProperty(document, 'activeElement');
      vi.restoreAllMocks();
    });

    it('stands between the fixed address and the Wi-Fi limits', async () => {
      const fixture = await render();
      const order = [
        ...fixture.nativeElement.querySelectorAll('[data-field="static-ip"], mws-client-access, mws-client-limits'),
      ]
        .map((node: HTMLElement) => node.tagName.toLowerCase());

      expect(order).toEqual(['mndw-input', 'mws-client-access', 'mws-client-limits']);
    });

    it('shows no section on a host that has no client priorities', async () => {
      TestBed.overrideProvider(DEVICE_CLIENTS, {useValue: {...context.clients?.source, save, priorities: undefined}});

      const fixture = await render();

      expect(fixture.nativeElement.querySelector('mws-client-access')).toBeNull();
      expect(fixture.nativeElement.querySelector('mws-client-limits')).not.toBeNull();
    });

    it('saves every part in one apply, in the order of the fields', async () => {
      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');
      setInput(fixture, 'static-ip', '192.168.1.5');
      await pick(fixture, 'access', 'deny');
      await pick(fixture, 'priority', '2');
      await tickBox(fixture, 'speed-limit', true);
      setInput(fixture, 'speed-download', '8');
      setNode(fixture, EXTENDER_CID, false);
      await clickSave(fixture);

      expect(applyCalls).toHaveLength(1);
      expect(applyCalls[0]?.map(({kind}) => kind)).toEqual([
        'name',
        'fixed-ip',
        'access',
        'priority',
        'speed-limit',
        'wifi-nodes',
      ]);
    });

    it('keeps Save off, and says why under the field, while a rate cannot be written', async () => {
      const fixture = await render();

      await tickBox(fixture, 'speed-limit', true);
      setInput(fixture, 'speed-download', 'abc');
      await clickSave(fixture);

      expect(applyCalls).toEqual([]);
      expect(element(fixture, '[data-action="save-settings"]')?.getAttribute('aria-disabled')).toBe('true');
      expect((element(fixture, '[data-field="speed-download"]')?.closest('mndw-field') as MndwField | null)?.error)
        .toBe('Enter a speed from 0.064 to 2500 Mbit/s.');
    });

    it('opens the section when a name is typed for a client without one, and writes the name first', async () => {
      settingsAnswer = () => withAccess({name: null, access: null, priority: null, speedLimit: null, fixedIp: null});

      const fixture = await render();

      expect(element(fixture, '[data-client-access="unregistered"]')).not.toBeNull();

      setInput(fixture, 'name', 'Phone Home');
      await pick(fixture, 'priority', '2');
      await clickSave(fixture);

      expect(element(fixture, '[data-client-access="unregistered"]')).toBeNull();
      expect(applyCalls[0]).toEqual([{kind: 'name', name: 'Phone Home'}, {kind: 'priority', priority: 2}]);
    });

    it.each([
      {
        name: 'the name is gone and the release of its address is refused',
        settings: () => withAccess({name: null, access: null}),
        edit: (fixture: Fixture) => setInput(fixture, 'name', ''),
      },
      {
        name: 'the address is gone although its release is the one change refused',
        settings: () => withAccess({fixedIp: null}),
        edit: (fixture: Fixture) => setInput(fixture, 'static-ip', ''),
      },
    ])('says that a part was saved when $name', async ({settings, edit}) => {
      applyAnswer = () => {
        throw failure('REFUSED', {settings: settings(), failures: [{change: 0, message: 'refused'}]});
      };

      const fixture = await render();

      edit(fixture);
      await clickSave(fixture);

      expect(element(fixture, '[data-save-error]')?.textContent).toBe('Some settings could not be saved. refused');
    });

    it.each([
      {
        name: 'a priority is picked',
        edit: (fixture: Fixture) => pick(fixture, 'priority', '3'),
      },
      {
        name: 'an access is picked',
        edit: (fixture: Fixture) => pick(fixture, 'access', 'deny'),
      },
      {
        name: 'the speed box is ticked',
        edit: (fixture: Fixture) => tickBox(fixture, 'speed-limit', true),
      },
      {
        name: 'a rate is typed',
        stored: {speedLimit: {kind: 'limited', downloadKbps: 10000, uploadKbps: 10000, schedule: null}},
        edit: (fixture: Fixture) => setInput(fixture, 'speed-download', '8'),
      },
      {
        name: 'a node is ticked off',
        edit: (fixture: Fixture) => setNode(fixture, CONTROLLER_CID, false),
      },
      {
        name: 'a band is picked',
        edit: (fixture: Fixture) => setBand(fixture, 'Bridge0', '5'),
      },
      {
        name: 'all nodes are allowed',
        edit: (fixture: Fixture) => {
          (element(fixture, '[data-action="allow-all-nodes"]') as HTMLElement).click();
        },
      },
    ] as {name: string; stored?: Partial<ClientSettings>; edit: (fixture: Fixture) => unknown}[])(
      'drops the message of the last save when $name',
      async ({edit, stored}) => {
        settingsAnswer = () => withAccess({wifi: wifiOf({bands: [{segment: 'Bridge0', choice: 'both'}]}), ...stored});
        applyAnswer = () => {
          throw failure(
            'REFUSED',
            {settings: settingsAnswer() as ClientSettings, failures: [{change: 0, message: 'no'}]},
          );
        };

        const fixture = await render();

        setNode(fixture, EXTENDER_CID, false);
        await clickSave(fixture);

        expect(element(fixture, '[data-save-error]')).not.toBeNull();

        await edit(fixture);
        await settle(fixture);

        expect(element(fixture, '[data-save-error]')).toBeNull();
      },
    );

    it.each([
      {
        name: 'a name typed for a client without one is refused while a client with a name is open',
        first: () => withAccess({name: null, fixedIp: null}),
        refusedWith: () => withAccess({name: null, fixedIp: null}),
        edit: (fixture: Fixture) => setInput(fixture, 'name', 'Phone Home'),
        second: () => settingsOf({mac: OTHER_MAC, name: 'Tablet', fixedIp: '192.168.1.77'}),
        toast: 'Could not save client settings.',
      },
      {
        name: 'a name removed is refused in its address while a client without a name is open',
        first: () => withAccess(),
        refusedWith: () => withAccess({name: null}),
        edit: (fixture: Fixture) => setInput(fixture, 'name', ''),
        second: () => settingsOf({mac: OTHER_MAC, name: null, fixedIp: null}),
        toast: 'Some settings could not be saved.',
      },
    ])(
      'judges "a part was saved" by the client that was saved: $name',
      async ({first, refusedWith, edit, second, toast}) => {
        const slow = deferred<ClientApplyResult>();

        settingsAnswer = first;
        applyAnswer = () => slow.promise;

        const fixture = await render();

        edit(fixture);

        const saving = fixture.componentInstance.saveSettings();

        await settle();

        settingsAnswer = second;

        fixture.componentRef.setInput('details', makeDetails(true, {mac: OTHER_MAC, name: 'Tablet'}));
        await settle(fixture);
        await settle(fixture);
        slow.reject(failure('REFUSED', {settings: refusedWith(), failures: [{change: 0, message: ''}]}));
        await saving;
        await settle(fixture);

        expect(context.toastCalls.at(-1)).toMatchObject({type: 'error', message: expect.stringContaining(toast)});
      },
    );

    it('takes the values of the device after a full save', async () => {
      applyAnswer = () => written(withAccess({priority: 3}));

      const fixture = await render();

      await pick(fixture, 'priority', '2');
      await clickSave(fixture);

      expect(element(fixture, '[data-field="priority"]')?.value).toBe('3');
    });

    it.each([['name'], ['static-ip']])(
      'saves on Enter in the %s field while Save is on, and not before',
      async (field) => {
        const fixture = await render();
        const press = async (): Promise<void> => {
          const key = new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, cancelable: true});

          element(fixture, `[data-field="${field}"]`)?.dispatchEvent(key);
          await settle(fixture);
        };

        await press();

        expect(applyCalls).toEqual([]);

        setInput(fixture, field, field === 'name' ? 'Phone Home' : '192.168.1.5');
        await press();

        expect(applyCalls).toHaveLength(1);
      },
    );

    it('keeps what was typed after a refusal in part and lets the rest follow the device', async () => {
      applyAnswer = () => {
        throw failure(
          'REFUSED',
          {settings: withAccess({priority: 4, access: {kind: 'deny'}}), failures: [{change: 0, message: 'no'}]},
        );
      };

      const fixture = await render();

      await tickBox(fixture, 'speed-limit', true);
      setInput(fixture, 'speed-download', '8');
      await clickSave(fixture);

      expect(element(fixture, '[data-field="speed-download"]')?.value).toBe('8');
      expect(element(fixture, '[data-field="priority"]')?.value).toBe('4');
      expect(element(fixture, '[data-field="access"]')?.value).toBe('deny');
    });

    it('does not touch what is typed when the map behind the drawer refreshes', async () => {
      const fixture = await render();

      await pick(fixture, 'priority', '2');
      await tickBox(fixture, 'speed-limit', true);
      setInput(fixture, 'speed-download', '8');

      const refreshed = makeDetails(true, {uptime: 1500});

      fixture.componentRef.setInput('details', refreshed);
      await settle(fixture);

      expect(element(fixture, '[data-field="priority"]')?.value).toBe('2');
      expect(element(fixture, '[data-field="speed-download"]')?.value).toBe('8');
      expect(context.clients?.settingsCalls).toEqual([MAC]);
    });

    it('names each part once, and leaves out a field it has no name for, in that message', async () => {
      applyAnswer = () =>
        written(
          withAccess({priority: 2}),
          [
            {change: 0, fields: ['access', 'access', 'download-rate' as never]},
            {change: 1, fields: ['priority', 'access']},
          ],
        );

      const fixture = await render();

      await pick(fixture, 'priority', '2');
      await clickSave(fixture);

      expect(element(fixture, '[data-save-warning]')?.textContent).toBe(
        'The device accepted the changes but does not show them yet: Internet access, Traffic priority.',
      );
    });

    it('puts every part back on Cancel', async () => {
      const fixture = await render();

      await pick(fixture, 'priority', '2');
      await tickBox(fixture, 'speed-limit', true);
      element(fixture, '[data-action="cancel-settings"]')?.click();
      await settle(fixture);

      expect(element(fixture, '[data-field="priority"]')?.value).toBe('6');
      expect(element(fixture, '[data-field="speed-download"]')).toBeNull();
    });

    it('keeps the messages and the buttons together in one footer, the messages above the buttons', async () => {
      applyAnswer = () => {
        throw failure('REFUSED', {settings: withAccess(), failures: [{change: 0, message: 'no'}]});
      };

      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');
      await clickSave(fixture);

      const footer = element(fixture, '.settings-footer');
      const kinds = [...(footer?.children ?? [])].map((child) => child.getAttribute('role') ?? child.className);

      expect(kinds).toEqual(['alert', 'settings-actions']);
      expect(footer?.querySelector('[data-action="save-settings"]')).not.toBeNull();
      // Outside the settings section, so that it can stay at the lower edge while the identity part scrolls.
      expect(footer?.parentElement?.classList.contains('drawer')).toBe(true);
    });

    it('shows Cancel and Save only while there is a change, also a change made and taken back', async () => {
      const fixture = await render();
      const buttons = (): number => fixture.nativeElement.querySelectorAll('.settings-actions mndw-button').length;

      expect(buttons()).toBe(0);

      setInput(fixture, 'name', 'Phone Home');

      expect(buttons()).toBe(2);

      setInput(fixture, 'name', 'Phone Anna');

      expect(buttons()).toBe(0);

      await pick(fixture, 'priority', '2');

      expect(buttons()).toBe(2);

      await pick(fixture, 'priority', '6');

      expect(buttons()).toBe(0);

      setNode(fixture, EXTENDER_CID, false);

      expect(buttons()).toBe(2);

      setNode(fixture, EXTENDER_CID, true);

      expect(buttons()).toBe(0);
    });

    it.each([
      {
        name: 'a part was refused',
        fail: () => failure('REFUSED', {settings: withAccess(), failures: [{change: 0, message: 'no'}]}),
      },
      {
        name: 'the device did not save',
        fail: () =>
          failure(
            'NOT_SAVED',
            {settings: withAccess({name: 'Phone Home'}), failures: [{change: 'save', message: 'no'}]},
          ),
      },
      {name: 'there was no answer', fail: () => failure('NO_ANSWER', {settings: withAccess({name: 'Phone Home'})})},
    ])('keeps Cancel and Save while a message needs them: $name', async ({fail}) => {
      applyAnswer = () => {
        throw fail();
      };

      const fixture = await render();

      setInput(fixture, 'name', 'Phone Home');
      await clickSave(fixture);

      expect(element(fixture, '[data-save-error], [data-save-not-saved]')).not.toBeNull();
      expect(element(fixture, '[data-action="save-settings"]')).not.toBeNull();
      expect(element(fixture, '[data-action="cancel-settings"]')).not.toBeNull();
    });

    it('keeps Cancel and Save while the device does not show the values yet', async () => {
      applyAnswer = () => written(withAccess({priority: 2}), [{change: 0, fields: ['priority']}]);

      const fixture = await render();

      await pick(fixture, 'priority', '2');
      await clickSave(fixture);

      expect(element(fixture, '[data-save-warning]')).not.toBeNull();
      expect(element(fixture, '[data-action="save-settings"]')).not.toBeNull();
    });

    it('moves the control in use clear of the footer that appears under it, and nothing else', async () => {
      const rects = new Map<Element, DOMRect>();
      const rect = (top: number, bottom: number): DOMRect => ({top, bottom, left: 0, right: 100} as DOMRect);

      vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
        return rects.get(this) ?? (this.classList.contains('settings-footer') ? rect(700, 780) : rect(0, 0));
      });

      const fixture = await render();
      const scrollBy = vi.fn();

      fixture.nativeElement.style.overflowY = 'auto';
      fixture.nativeElement.scrollBy = scrollBy;

      const name = element(fixture, '[data-field="name"]') as HTMLElement;

      rects.set(name, rect(660, 740));
      Object.defineProperty(document, 'activeElement', {get: () => name, configurable: true});
      setInput(fixture, 'name', 'Phone Home');
      await settle(fixture);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(scrollBy).toHaveBeenCalledWith({top: 48});

      scrollBy.mockClear();
      rects.set(name, rect(300, 340));
      setInput(fixture, 'name', 'Phone Anna');
      setInput(fixture, 'name', 'Phone Home');
      await settle(fixture);
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(scrollBy).not.toHaveBeenCalled();
    });

    describe('a footer that grows with a message', () => {
      let rects: Map<Element, DOMRect>;
      let grown: (() => void)[];
      let scrollBy: ReturnType<typeof vi.fn>;

      const rect = (top: number, bottom: number): DOMRect => ({top, bottom, left: 0, right: 100} as DOMRect);
      const focusOn = (target: Element): void => {
        Object.defineProperty(document, 'activeElement', {get: () => target, configurable: true});
      };
      const refuseAfterEdit = async (): Promise<Fixture> => {
        applyAnswer = () => {
          throw failure('REFUSED', {settings: withAccess(), failures: [{change: 0, message: 'no'}]});
        };

        const fixture = await render();

        fixture.nativeElement.style.overflowY = 'auto';
        fixture.nativeElement.scrollBy = scrollBy;

        setInput(fixture, 'name', 'Phone Home');
        await clickSave(fixture);

        expect(element(fixture, '[data-save-error]')).not.toBeNull();

        return fixture;
      };

      beforeEach(() => {
        rects = new Map();
        grown = [];
        scrollBy = vi.fn();

        vi.stubGlobal(
          'ResizeObserver',
          class {
            private readonly callback: () => void;

            public constructor(callback: () => void) {
              this.callback = callback;
            }

            public observe(target: Element): void {
              if (target.classList.contains('settings-footer')) {
                grown.push(this.callback);
              }
            }

            public disconnect(): void {}
          },
        );
        vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function(this: HTMLElement) {
          return rects.get(this) ?? (this.classList.contains('settings-footer') ? rect(700, 780) : rect(0, 0));
        });
      });

      afterEach(() => {
        vi.unstubAllGlobals();
      });

      it('moves the control in use clear of it', async () => {
        const fixture = await refuseAfterEdit();
        const field = element(fixture, '[data-field="static-ip"]') as HTMLElement;

        scrollBy.mockClear();
        rects.set(field, rect(660, 740));
        focusOn(field);
        grown.forEach((listener) => listener());
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(scrollBy).toHaveBeenCalledExactlyOnceWith({top: 48});
      });

      it('moves nothing while a button of the footer has the focus', async () => {
        const fixture = await refuseAfterEdit();
        const saveButton = element(fixture, '[data-action="save-settings"]') as HTMLElement;

        scrollBy.mockClear();
        rects.set(saveButton, rect(730, 770));
        focusOn(saveButton);
        grown.forEach((listener) => listener());
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(scrollBy).not.toHaveBeenCalled();
      });
    });

    it('has no footer while the settings are read or could not be read', async () => {
      settingsAnswer = () => Promise.reject(new Error('offline'));

      const fixture = await render();

      expect(element(fixture, '[data-action="retry-settings"]')).not.toBeNull();
      expect(element(fixture, '.settings-footer')).toBeNull();
    });
  });

  describe('identity', () => {
    it('shows an unreported connection as a dash, without the wired note', async () => {
      const fixture = await render(true, {connection: 'unknown'});
      const link = ([...fixture.nativeElement.querySelectorAll('.detail-pair')] as HTMLElement[])
        .find((pair) => pair.querySelector('dt')?.textContent?.trim() === 'Link')
        ?.querySelector('dd')?.textContent?.trim();

      expect(link).toBe('—');
      expect(text(fixture)).not.toContain('Applies when the client connects over Wi-Fi.');
    });

    it('says "Online" and "Offline" as the cards do, and tells the last connection of a client that is not online', () => {
      const fixture = TestBed.createComponent(ClientDrawerComponent);

      roots.set([makeController()]);
      fixture.componentRef.setInput('details', makeDetails());
      testI18n.setLocale('ru', ruCatalog);
      fixture.detectChanges();

      expect(element(fixture, '.client-state')?.textContent?.trim()).toBe('В сети');
      expect(element(fixture, '.last-link')).toBeNull();

      const offline = {
        ...makeDetails(false, {ip: null, connection: 'unknown', uptime: null, lastSeen: null}),
        node: null,
        remembered: {kind: 'wifi', node: {kind: 'controller'}, ageSeconds: 7300},
      } as const;

      fixture.componentRef.setInput('details', offline);
      fixture.detectChanges();

      expect(element(fixture, '.client-state')?.textContent?.trim()).toBe('Не в сети');
      expect(element(fixture, '.last-link')?.textContent?.trim()).toBe(
        'Последний раз: по Wi-Fi, узел «Controller», 2 часа назад',
      );
      expect(text(fixture)).toContain('—');
    });
  });
});
