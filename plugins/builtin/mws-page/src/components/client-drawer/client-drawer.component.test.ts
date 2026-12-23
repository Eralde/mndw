import '@angular/compiler';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import type {PluginRciManager} from '@mndw/sdk';
import type {ClientDetails} from '../../client-details-source';
import type {MwsClient, MwsNode} from '../../domain/mws/mws.types';
import {MwsDataService} from '../../services/mws-data.service';
import {type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {OVERLAY, RCI_MANAGER, TRANSLATOR} from '../../tokens';
import template from './client-drawer.component.html?raw';
import styles from './client-drawer.component.scss?raw';
import {ClientDrawerComponent} from './client-drawer.component';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';

let testI18n: TestI18n;
let query: ReturnType<typeof vi.fn>;
let setClientSettings: ReturnType<typeof vi.fn>;
let refreshNow: ReturnType<typeof vi.fn>;
let confirm: ReturnType<typeof vi.fn>;

const okResult = (): MwsWriteResult => ({ok: true, steps: []});

function makeDetails(connected: boolean, clientOverrides: Partial<MwsClient> = {}): ClientDetails {
  const client: MwsClient = {
    mac: '02:7d:4a:91:c3:43',
    name: 'Phone Anna',
    registered: true,
    ip: '192.168.1.23',
    uptime: 1483,
    lastSeen: 12,
    wired: false,
    active: true,
    ...clientOverrides,
  };
  const node: MwsNode = {
    id: 'node-1',
    cid: null,
    name: 'Buddy 6 kitchen',
    model: null,
    ip: null,
    mac: '02:7d:4a:91:c3:10',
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
  };

  return {client, node, connected};
}

describe('ClientDrawerComponent', () => {
  beforeEach(async () => {
    TestBed.resetTestingModule();
    query = vi.fn(() =>
      Promise.resolve([
        {host: [{mac: '02:7d:4a:91:c3:43', ip: '192.168.1.100'}]},
        {id: 'Bridge0', type: 'Bridge', address: '192.168.1.1', mask: '255.255.255.0'},
      ])
    );
    setClientSettings = vi.fn(() => Promise.resolve(okResult()));
    refreshNow = vi.fn();
    confirm = vi.fn(() => Promise.resolve(true));
    testI18n = createTestI18n(enCatalog);
    await resolveComponentResources((url: string) => {
      if (url.endsWith('client-drawer.component.html')) {
        return Promise.resolve(template);
      }

      if (url.endsWith('client-drawer.component.scss')) {
        return Promise.resolve(styles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [ClientDrawerComponent],
      providers: [
        {provide: TRANSLATOR, useValue: testI18n},
        {provide: OVERLAY, useValue: {confirm}},
        {provide: RCI_MANAGER, useValue: {query} as unknown as PluginRciManager},
        {provide: MwsWriteService, useValue: {setClientSettings}},
        {provide: MwsDataService, useValue: {refreshNow}},
      ],
    }).compileComponents();
  });

  async function render(
    connected = true,
    clientOverrides: Partial<MwsClient> = {},
  ): Promise<ReturnType<typeof TestBed.createComponent<ClientDrawerComponent>>> {
    const fixture = TestBed.createComponent(ClientDrawerComponent);

    fixture.componentRef.setInput('details', makeDetails(connected, clientOverrides));
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    return fixture;
  }

  function setInputValue(
    fixture: Awaited<ReturnType<typeof render>>,
    field: string,
    value: string,
  ): void {
    const input = fixture.nativeElement.querySelector(`mndw-input[data-field="${field}"]`) as HTMLElement & {
      value: string;
    };

    input.value = value;
    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
  }

  it('shows device details and loads the current fixed IP into shared controls', async () => {
    const fixture = await render();

    const element = fixture.nativeElement as HTMLElement;
    const text = element.textContent ?? '';
    const lastSeenDuration = testI18n.formatDuration(12, {style: 'short', maxUnits: 2});

    expect(text).toContain('Phone Anna');
    expect(text).toContain('Connected');
    expect(text).toContain('02:7d:4a:91:c3:43');
    expect(text).toContain('192.168.1.23');
    expect(text).toContain('Buddy 6 kitchen');
    expect(text).toContain('Wireless');
    expect(text).toContain(testI18n.formatDuration(1483, {style: 'short', maxUnits: 2}));
    expect(text).toContain(`${lastSeenDuration} ago`);
    expect((element.querySelector('[data-field="name"]') as HTMLElement & {value: string}).value).toBe('Phone Anna');
    expect((element.querySelector('[data-field="static-ip"]') as HTMLElement & {value: string}).value)
      .toBe('192.168.1.100');
    expect(element.querySelector('mndw-button[data-action="save-settings"]')).not.toBeNull();
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[0]).toEqual([
      {path: 'show.sc.ip.dhcp.host'},
      {path: 'show.interface'},
    ]);
  });

  it('starts an unregistered client name field empty and saves a typed hostname as a registration', async () => {
    const fixture = await render(true, {registered: false, name: 'phone-hostname'});
    const nameInput = fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string};

    expect(nameInput.value).toBe('');

    setInputValue(fixture, 'name', 'phone-hostname');
    await fixture.componentInstance.saveSettings();

    expect(setClientSettings).toHaveBeenCalledWith('02:7d:4a:91:c3:43', {name: 'phone-hostname'});
  });

  it('keeps the fields editable and saves while the client is not connected now', async () => {
    const fixture = await render(false);

    const element = fixture.nativeElement as HTMLElement;

    expect(element.querySelector('.client-state')?.textContent).toContain('not connected now');
    expect(element.querySelector('.client-state')?.classList.contains('disconnected')).toBe(true);
    expect(element.textContent).toContain('Phone Anna');
    expect(element.textContent).toContain('Buddy 6 kitchen');
    expect(element.textContent).toContain('192.168.1.23');
    expect((element.querySelector('[data-field="name"]') as HTMLElement & {disabled: boolean}).disabled).toBe(false);
    expect((element.querySelector('[data-field="static-ip"]') as HTMLElement & {disabled: boolean}).disabled)
      .toBe(false);

    setInputValue(fixture, 'static-ip', '192.168.1.40');
    await fixture.componentInstance.saveSettings();
    fixture.detectChanges();

    expect(setClientSettings).toHaveBeenCalledWith('02:7d:4a:91:c3:43', {staticIp: '192.168.1.40'});
    expect(refreshNow).toHaveBeenCalledOnce();
  });

  it.each([
    {label: 'a disconnected client', connected: false, ip: '192.168.1.23'},
    {label: 'a connected client with no IP', connected: true, ip: '0.0.0.0'},
  ])('accepts a fixed IP in any bridge for $label', async ({connected, ip}) => {
    query.mockResolvedValueOnce([
      {host: [{mac: '02:7d:4a:91:c3:43', ip: '192.168.1.100'}]},
      {interface: [
        {id: 'Bridge0', type: 'Bridge', address: '192.168.1.1', mask: '255.255.255.0'},
        {id: 'Bridge1', type: 'Bridge', address: '192.168.20.1', mask: '255.255.255.0'},
      ]},
    ]);

    const fixture = await render(connected, {ip});

    setInputValue(fixture, 'static-ip', '192.168.20.40');
    await fixture.componentInstance.saveSettings();

    expect(setClientSettings).toHaveBeenCalledWith('02:7d:4a:91:c3:43', {staticIp: '192.168.20.40'});
  });

  it('blocks names over 64 characters without sending a write', async () => {
    const fixture = await render();

    setInputValue(fixture, 'name', 'x'.repeat(65));
    fixture.componentInstance.saveSettings();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-field-error="name"]')?.textContent).toContain('64 characters');
    expect(setClientSettings).not.toHaveBeenCalled();
  });

  it('blocks an IPv4 address outside the client network and names the allowed network', async () => {
    const fixture = await render();

    setInputValue(fixture, 'static-ip', '192.168.2.40');
    fixture.componentInstance.saveSettings();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-field-error="static-ip"]')?.textContent)
      .toContain('192.168.1.0/24');
    expect(setClientSettings).not.toHaveBeenCalled();
  });

  it('validates against the guest bridge segment containing the connected client', async () => {
    query.mockResolvedValueOnce([
      {host: [{mac: '02:7d:4a:91:c3:43', ip: '192.168.20.100'}]},
      {interface: [
        {id: 'Bridge0', type: 'Bridge', address: '192.168.1.1', mask: '255.255.255.0'},
        {id: 'Bridge1', type: 'Bridge', address: '192.168.20.1', mask: '255.255.255.0'},
      ]},
    ]);

    const fixture = await render(true, {ip: '192.168.20.45'});

    setInputValue(fixture, 'static-ip', '192.168.30.40');
    await fixture.componentInstance.saveSettings();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-field-error="static-ip"]')?.textContent)
      .toContain('192.168.20.0/24');
    expect(setClientSettings).not.toHaveBeenCalled();

    setInputValue(fixture, 'static-ip', '192.168.20.40');
    await fixture.componentInstance.saveSettings();

    expect(setClientSettings).toHaveBeenCalledWith('02:7d:4a:91:c3:43', {staticIp: '192.168.20.40'});
  });

  it('refreshes after a partial settings failure and shows the device error', async () => {
    setClientSettings.mockResolvedValueOnce({
      ok: false,
      steps: [
        {step: 'set-name', ok: true, status: []},
        {step: 'set-ip', ok: false, status: [{status: 'error', code: '4', ident: 'DhcpHost', message: 'IP rejected'}]},
      ],
    });

    const fixture = await render();

    setInputValue(fixture, 'name', 'Accepted name');
    setInputValue(fixture, 'static-ip', '192.168.1.40');
    await fixture.componentInstance.saveSettings();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-save-error]')?.textContent).toContain('IP rejected');
    expect(refreshNow).toHaveBeenCalledOnce();
  });

  it.each([
    {
      locale: 'en',
      catalog: enCatalog,
      title: 'Remove name?',
      message:
        'The client will become unregistered. In segments where access is blocked for unregistered devices, it will lose access.',
      confirmLabel: 'Remove name',
      cancelLabel: 'Cancel',
    },
    {
      locale: 'ru',
      catalog: ruCatalog,
      title: 'Удалить имя?',
      message:
        'Клиент перестанет быть зарегистрированным. В сегменте, где незарегистрированным устройствам доступ закрыт, он потеряет доступ.',
      confirmLabel: 'Удалить имя',
      cancelLabel: 'Отмена',
    },
  ])('asks before removing a registered name in $locale and sends nothing when cancelled', async ({
    locale,
    catalog,
    title,
    message,
    confirmLabel,
    cancelLabel,
  }) => {
    confirm.mockResolvedValueOnce(false);
    testI18n.setLocale(locale, catalog);

    const fixture = await render();

    setInputValue(fixture, 'name', '');
    await fixture.componentInstance.saveSettings();

    expect(confirm).toHaveBeenCalledWith({
      title,
      message,
      confirmLabel,
      cancelLabel,
      danger: true,
    });
    expect(setClientSettings).not.toHaveBeenCalled();
    expect(refreshNow).not.toHaveBeenCalled();
  });

  it('does not reload settings after a save completes after destruction', async () => {
    let finishWrite: (result: MwsWriteResult) => void = () => {};
    const pendingWrite = new Promise<MwsWriteResult>((resolve) => {
      finishWrite = resolve;
    });

    setClientSettings.mockReturnValueOnce(pendingWrite);

    const fixture = await render();

    setInputValue(fixture, 'static-ip', '192.168.1.40');

    const save = fixture.componentInstance.saveSettings();

    expect(setClientSettings).toHaveBeenCalledOnce();
    fixture.destroy();
    finishWrite(okResult());
    await save;

    expect(query).toHaveBeenCalledOnce();
    expect(refreshNow).toHaveBeenCalledOnce();
  });

  it('uses the owner wording for both Russian connection states', () => {
    const fixture = TestBed.createComponent(ClientDrawerComponent);

    fixture.componentRef.setInput('details', makeDetails(true));
    testI18n.setLocale('ru', ruCatalog);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.client-state')?.textContent).toContain('подключён');

    fixture.componentRef.setInput('details', makeDetails(false));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.client-state')?.textContent).toContain('сейчас не подключён');
  });
});
