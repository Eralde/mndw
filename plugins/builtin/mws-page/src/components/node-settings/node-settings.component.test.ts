import '@angular/compiler';
import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {createTestI18n} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import {type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {normalizeMembers} from '../../api/normalize';
import {loadFixture} from '../../fixtures/load';
import {type NodeEditState, NodeSettingsStore} from '../../services/node-settings.store';
import {TRANSLATOR} from '../../tokens';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';
import settingsTemplate from './node-settings.component.html?raw';
import settingsStyles from './node-settings.component.scss?raw';
import {NodeSettingsComponent} from './node-settings.component';

const okResult = (): MwsWriteResult => ({ok: true, steps: []});

const node = (): MwsNode => ({
  id: 'node-1',
  cid: 'cid-1',
  name: 'My Extender',
  model: 'Buddy 6',
  ip: '192.168.1.20',
  mac: '02:7d:4a:91:c3:21',
  isController: false,
  isOnline: true,
  fw: '5.2',
  fwAvailable: null,
  system: null,
  backhaul: null,
  parent: null,
  children: [],
  clients: [],
  dualBand: false,
  persistentSession: false,
  hwId: 'KN-3411',
  ports: [
    {index: 0, label: 'Port 0', appearance: null, link: 'up', speed: '1000', duplex: 'full'},
    {index: 1, label: 'Port 1', appearance: null, link: null, speed: null, duplex: null},
  ],
  fwUpdateAvailable: false,
  fwUpdateSandboxes: [{version: '5.3', name: 'stable'}],
  wirelessBands: ['2.4'],
  deviceErrors: [],
  deleted: false,
  capabilities: {},
  hasModem: false,
});

const initialState: NodeEditState = {
  staticIpEnabled: false,
  staticIp: null,
  updateChannel: null,
  portRoles: [
    {port: 0, role: 'primary'},
    {port: 1, role: 'primary'},
  ],
};

describe('NodeSettingsComponent', () => {
  let setName: ReturnType<typeof vi.fn>;
  let setStaticIP: ReturnType<typeof vi.fn>;
  let setUpdateChannel: ReturnType<typeof vi.fn>;
  let setPortRole: ReturnType<typeof vi.fn>;
  let testI18n: ReturnType<typeof createTestI18n>;

  beforeEach(async () => {
    TestBed.resetTestingModule();
    setName = vi.fn(() => Promise.resolve(okResult()));
    setStaticIP = vi.fn(() => Promise.resolve(okResult()));
    setUpdateChannel = vi.fn(() => Promise.resolve(okResult()));
    setPortRole = vi.fn(() => Promise.resolve(okResult()));
    testI18n = createTestI18n(enCatalog);
    await resolveComponentResources((url: string) => {
      if (url.endsWith('node-settings.component.html')) {
        return Promise.resolve(settingsTemplate);
      }

      if (url.endsWith('node-settings.component.scss')) {
        return Promise.resolve(settingsStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [NodeSettingsComponent],
      providers: [
        NodeSettingsStore,
        {provide: MwsWriteService, useValue: {setName, setStaticIP, setUpdateChannel, setPortRole}},
        {provide: TRANSLATOR, useValue: testI18n},
      ],
    }).compileComponents();
  });

  afterEach(() => TestBed.resetTestingModule());

  function render(
    state: NodeEditState = initialState,
    segments: readonly {id: string; label: string}[] = [{id: 'Bridge0', label: 'LAN'}],
    target: MwsNode = node(),
  ): ReturnType<typeof TestBed.createComponent<NodeSettingsComponent>> {
    const store = TestBed.inject(NodeSettingsStore);

    store.initialize(node().name, state, segments);

    const fixture = TestBed.createComponent(NodeSettingsComponent);

    fixture.componentRef.setInput('node', target);
    fixture.detectChanges();

    return fixture;
  }

  it('pre-fills name, channel, static IP, port roles, and returned segment IDs', () => {
    const fixture = render({
      staticIpEnabled: true,
      staticIp: '192.168.1.50',
      updateChannel: 'stable',
      portRoles: [
        {port: 0, role: 'disabled'},
        {port: 1, role: {segment: 'Guest42'}},
      ],
    }, [{id: 'Guest42', label: 'Guest network'}]);

    expect((fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string}).value)
      .toBe('My Extender');
    expect((fixture.nativeElement.querySelector('[data-field="static-ip"]') as HTMLElement & {value: string}).value)
      .toBe('192.168.1.50');
    expect((fixture.nativeElement.querySelector('[data-port="0"]') as HTMLElement & {value: string}).value)
      .toBe('disabled');
    expect((fixture.nativeElement.querySelector('[data-port="1"]') as HTMLElement & {value: string}).value)
      .toBe('segment:Guest42');
    expect(fixture.nativeElement.querySelector('[data-port="1"]')?.textContent).toContain('Guest network');
    expect(fixture.nativeElement.querySelector('[data-port="1"]')?.textContent).not.toContain('Bridge0');
  });

  it('uses shared UI controls for settings fields', () => {
    const fixture = render({
      staticIpEnabled: true,
      staticIp: '192.168.1.50',
      updateChannel: null,
      portRoles: initialState.portRoles,
    });

    expect(fixture.nativeElement.querySelector('mndw-input[data-field="name"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('mndw-input[data-field="static-ip"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('mndw-checkbox[data-field="static-ip-toggle"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelectorAll('mndw-select')).toHaveLength(3);
    expect(fixture.nativeElement.querySelectorAll('input, select')).toHaveLength(0);
  });

  it('uses Russian retransmitter terminology in settings labels', () => {
    testI18n.setLocale('ru', ruCatalog);

    const fixture = render();

    expect(fixture.nativeElement.querySelector('.node-settings')?.getAttribute('aria-label'))
      .toBe('Настройки ретранслятора');
    expect(
      (fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {placeholder: string}).placeholder,
    )
      .toBe('Имя ретранслятора');
  });

  it('maps Bridge0 to Primary and renders only Disabled plus loaded segments', () => {
    const fixture = render(initialState, [
      {id: 'Bridge0', label: 'Home network'},
      {id: 'Guest', label: 'Guest network'},
    ]);
    const port = fixture.nativeElement.querySelector('[data-port="0"]')?.parentElement;
    const options = [...(port?.querySelectorAll('mndw-option') ?? [])];

    expect(options.map((option) => option.getAttribute('value'))).toEqual(['disabled', 'primary', 'segment:Guest']);
    expect(options[1]?.textContent).toContain('Home network');
  });

  it('validates IPv4 and saves changed fields in parallel', async () => {
    const fixture = render();
    const name = fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string};
    const channel = fixture.nativeElement.querySelector('[data-field="update-channel"]') as HTMLElement & {
      value: string;
    };

    name.value = 'Renamed';
    name.dispatchEvent(new Event('input', {bubbles: true}));
    channel.value = 'stable';
    channel.dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();
    fixture.componentInstance.saveChanges();
    await Promise.resolve();
    await Promise.resolve();

    expect(setName).toHaveBeenCalledWith('02:7d:4a:91:c3:21', 'Renamed');
    expect(setUpdateChannel).toHaveBeenCalledWith('02:7d:4a:91:c3:21', 'stable');

    const invalidFixture = render();
    const toggle = invalidFixture.nativeElement.querySelector('[data-field="static-ip-toggle"]') as HTMLElement & {
      checked: boolean;
    };

    toggle.checked = true;
    toggle.dispatchEvent(new Event('change', {bubbles: true}));
    invalidFixture.detectChanges();

    const staticIp = invalidFixture.nativeElement.querySelector('[data-field="static-ip"]') as HTMLElement & {
      value: string;
    };

    staticIp.value = '999.999.999.999';
    staticIp.dispatchEvent(new Event('input', {bubbles: true}));
    invalidFixture.detectChanges();
    invalidFixture.componentInstance.saveChanges();
    invalidFixture.detectChanges();

    expect(invalidFixture.nativeElement.querySelector('[data-field-error="static-ip"]')?.textContent)
      .toContain('valid IPv4');
  });

  it('keeps a failed field retryable and shows the device error', async () => {
    setName.mockResolvedValueOnce({
      ok: false,
      steps: [{step: 'set-name', ok: false,
        status: [{status: 'error', code: '1', ident: 'Known', message: 'Name rejected'}]}],
    });
    setName.mockResolvedValue(okResult());

    const fixture = render();
    const name = fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string};

    name.value = 'Rejected';
    name.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
    fixture.componentInstance.saveChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-field-error="name"]')?.textContent).toContain('Name rejected');

    const retry = fixture.nativeElement.querySelector<HTMLButtonElement>(
      '[data-action="retry-field"][data-field="name"]',
    );

    expect(retry).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-save-success]')).toBeNull();
    retry?.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(setName).toHaveBeenCalledTimes(2);
    expect(setUpdateChannel).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('[data-save-success]')).not.toBeNull();
  });

  it('starts reconciliation after a save response that fails at device commit', async () => {
    const reconcileRequested = vi.fn();

    setName.mockResolvedValue({
      ok: false,
      steps: [
        {step: 'set-name', ok: true, status: []},
        {step: 'save', ok: false, status: [{status: 'error', code: '1', ident: 'Save', message: 'Commit rejected'}]},
      ],
    });

    const fixture = render();

    fixture.componentInstance.reconcileRequested.subscribe(reconcileRequested);

    const name = fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string};

    name.value = 'Needs reread';
    name.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.detectChanges();
    fixture.componentInstance.saveChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(reconcileRequested).toHaveBeenCalledOnce();
    expect(TestBed.inject(NodeSettingsStore).reconciliation()).toBe('loading');
    expect(fixture.componentInstance.saveDisabled()).toBe(true);
  });

  describe('port pictures', () => {
    const sampleNode = (memberIndex: number): MwsNode => {
      const sample = normalizeMembers(loadFixture<{member: unknown[]}>('show-mws-member-port-appearances.json').member);

      return {...node(), ports: sample[memberIndex].ports};
    };
    const pictures = (fixture: ReturnType<typeof render>): HTMLElement[] => [
      ...fixture.nativeElement.querySelectorAll('mndw-switchport[data-port-picture]'),
    ];

    it('draws one picture per port with its label, link state, and no active half', () => {
      const fixture = render(initialState, undefined, sampleNode(0));
      const drawn = pictures(fixture);

      expect(drawn).toHaveLength(9);
      expect(fixture.nativeElement.querySelectorAll('[data-port-row]')).toHaveLength(9);
      expect(drawn.map((picture) => picture.getAttribute('label'))).toEqual(
        ['0', '1', '2', '4', '5', '6', '7', 'SFP', '8'],
      );
      expect(drawn.map((picture) => picture.hasAttribute('link'))).toEqual(
        [true, true, false, true, true, true, false, true, true],
      );
      expect(drawn.some((picture) => picture.hasAttribute('active'))).toBe(false);
    });

    const selectLabels = (fixture: ReturnType<typeof render>): string[] =>
      [...fixture.nativeElement.querySelectorAll('[data-port-row] mndw-select')].map(
        (select: HTMLElement & {label: string}) => select.label,
      );

    it('names each role select after its port and shows no separate port name', () => {
      const fixture = render(initialState, undefined, sampleNode(0));

      expect(selectLabels(fixture).slice(5, 8)).toEqual(['Port 6', 'Port 7', 'Port SFP']);
      expect([...fixture.nativeElement.querySelectorAll('[data-port-row]')].map((row) => row.getAttribute('label')))
        .toEqual(Array(9).fill(null));
    });

    it('names the role select in Russian', () => {
      testI18n.setLocale('ru', ruCatalog);

      expect(selectLabels(render(initialState, undefined, sampleNode(0)))[5]).toBe('Порт 6');
    });

    it('draws combo, SFP, and unknown appearances as the parser says', () => {
      const drawn = pictures(render(initialState, undefined, sampleNode(0)));
      const attributes = (picture: HTMLElement): string[] =>
        ['type', 'color', 'combo'].map((name) => picture.getAttribute(name) ?? '');

      expect(attributes(drawn[3])).toEqual(['ethernet', 'gray', 'none']);
      expect(attributes(drawn[5])).toEqual(['ethernet', 'blue', 'ethernet-sfp']);
      expect(attributes(drawn[6])).toEqual(['ethernet', 'orange', 'ethernet-sfp']);
      expect(attributes(drawn[7])).toEqual(['sfp', 'gray', 'none']);
      expect(attributes(drawn[8])).toEqual(['ethernet', 'gray', 'none']);
    });

    it('sizes the picture column for a combo only when the extender has one', () => {
      const column = (fixture: ReturnType<typeof render>): string | null =>
        fixture.nativeElement.querySelector('fieldset')?.getAttribute('data-picture-column') ?? null;

      expect(column(render(initialState, undefined, sampleNode(0)))).toBe('combo');
      expect(column(render(initialState, undefined, sampleNode(1)))).toBe('single');
    });
  });
});
