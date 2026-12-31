import {ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {createTestI18n} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import {type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {fixtureMwsNodes} from '../../test-support/mws-data-test-support';
import {type NodeEditState, type NodeSettingsNetworks, NodeSettingsStore} from '../../services/node-settings.store';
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
  let setNetworkBands: ReturnType<typeof vi.fn>;
  let testI18n: ReturnType<typeof createTestI18n>;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    setName = vi.fn(() => Promise.resolve(okResult()));
    setStaticIP = vi.fn(() => Promise.resolve(okResult()));
    setUpdateChannel = vi.fn(() => Promise.resolve(okResult()));
    setPortRole = vi.fn(() => Promise.resolve(okResult()));
    setNetworkBands = vi.fn(() => Promise.resolve(okResult()));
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
        {provide: MwsWriteService, useValue: {setName, setStaticIP, setUpdateChannel, setPortRole, setNetworkBands}},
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
    const fixture = render(
      {
        staticIpEnabled: true,
        staticIp: '192.168.1.50',
        updateChannel: 'stable',
        portRoles: [
          {port: 0, role: 'disabled'},
          {port: 1, role: {segment: 'Guest42'}},
        ],
      },
      [{id: 'Guest42', label: 'Guest network'}],
    );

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

  it('keeps the IP field under the static IP checkbox, disabled and without an error while it is off', async () => {
    setStaticIP.mockResolvedValue({
      ok: false,
      steps: [{
        step: 'set-static-ip',
        ok: false,
        status: [{status: 'error', code: '1', ident: 'Known', message: 'Address rejected'}],
      }],
    });

    const fixture = render({...initialState, staticIpEnabled: true, staticIp: '192.168.1.50'});
    const element: HTMLElement = fixture.nativeElement;
    const toggle = element.querySelector('[data-field="static-ip-toggle"]') as HTMLElement & {checked: boolean};
    const ip = (): HTMLElement & {value: string; disabled: boolean} =>
      element.querySelector('[data-field="static-ip"]') as HTMLElement & {value: string; disabled: boolean};
    const flip = (checked: boolean): void => {
      toggle.checked = checked;

      toggle.dispatchEvent(new Event('change', {bubbles: true}));
      fixture.detectChanges();
    };

    expect(element.querySelector('.mndw-subfields[role="group"]')?.getAttribute('aria-label')).toBe('Static IP');
    expect(ip().disabled).toBe(false);

    ip().value = '10.0.0.5';

    ip().dispatchEvent(new Event('input', {bubbles: true}));
    flip(false);

    expect(ip().disabled).toBe(true);
    expect(ip().value).toBe('10.0.0.5');
    expect(element.textContent).toContain('02:7d:4a:91:c3:21');

    fixture.componentInstance.saveChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(setStaticIP).toHaveBeenCalledWith('02:7d:4a:91:c3:21', undefined);
    expect(element.querySelector('[data-field-error="static-ip"]')).toBeNull();
    expect(element.querySelector('[data-action="retry-field"][data-field="static-ip"]')).toBeNull();

    flip(true);

    expect(ip().disabled).toBe(false);
    expect(ip().value).toBe('10.0.0.5');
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
    const fixture = render(
      initialState,
      [
        {id: 'Bridge0', label: 'Home network'},
        {id: 'Guest', label: 'Guest network'},
      ],
    );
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

  describe('Wi-Fi networks', () => {
    const MAC = '02:7d:4a:91:c3:21';
    const networks: NodeSettingsNetworks = {
      state: 'ready',
      networks: [
        {id: 'DEFAULT__', name: 'Home', status: 'active'},
        {id: 'Guest__', name: 'Guest', status: 'off'},
        {id: 'Office__', name: 'Office', status: 'schedule'},
      ],
    };
    const extender = (overrides: Partial<MwsNode> = {}): MwsNode => ({
      ...node(),
      wirelessBands: ['0', '1'],
      ...overrides,
    });

    function renderNetworks(
      options: {
        networks?: NodeSettingsNetworks;
        networkBands?: {wlan: string; disabledBands: string[]}[];
        target?: MwsNode;
      } = {},
    ): ReturnType<typeof TestBed.createComponent<NodeSettingsComponent>> {
      TestBed.inject(NodeSettingsStore).initialize(
        node().name,
        {...initialState, networkBands: options.networkBands ?? []},
        [{id: 'Bridge0', label: 'LAN'}],
        options.networks ?? networks,
      );

      const fixture = TestBed.createComponent(NodeSettingsComponent);

      fixture.componentRef.setInput('node', options.target ?? extender());
      fixture.detectChanges();

      return fixture;
    }

    const rows = (fixture: ReturnType<typeof renderNetworks>): HTMLElement[] => [
      ...fixture.nativeElement.querySelectorAll('[data-network]'),
    ];
    const band = (
      fixture: ReturnType<typeof renderNetworks>,
      wlan: string,
      index: string,
    ): HTMLElement & {checked: boolean; disabled: boolean} =>
      fixture.nativeElement.querySelector(`[data-network-band="${wlan}:${index}"]`);

    function toggle(fixture: ReturnType<typeof renderNetworks>, wlan: string, index: string): void {
      const checkbox = band(fixture, wlan, index);

      checkbox.checked = !checkbox.checked;

      checkbox.dispatchEvent(new Event('change', {bubbles: true}));
      fixture.detectChanges();
    }

    async function save(fixture: ReturnType<typeof renderNetworks>): Promise<void> {
      fixture.componentInstance.saveChanges();
      await Promise.resolve();
      await Promise.resolve();
      fixture.detectChanges();
    }

    it('puts the networks between the channel and the ports, with a chip and one box per band', () => {
      const fixture = renderNetworks({
        networkBands: [{wlan: 'DEFAULT__', disabledBands: ['0']}],
        target: extender({ports: node().ports}),
      });
      const legends = [...fixture.nativeElement.querySelectorAll('fieldset legend')].map((legend) =>
        (legend as HTMLElement).textContent?.trim()
      );

      expect(legends).toEqual(['Wi-Fi networks', 'Port assignments']);
      expect(rows(fixture).map((row) => row.querySelector('.network-name')?.textContent?.trim()))
        .toEqual(['Home', 'Guest', 'Office']);
      expect(rows(fixture).map((row) => row.querySelector('.network-chip')?.textContent?.trim()))
        .toEqual(['Active', 'Off', 'Off by schedule']);
      expect(rows(fixture).map((row) => row.querySelectorAll('mndw-checkbox').length)).toEqual([2, 2, 2]);
      expect(band(fixture, 'DEFAULT__', '0').checked).toBe(false);
      expect(band(fixture, 'DEFAULT__', '1').checked).toBe(true);
      expect(band(fixture, 'DEFAULT__', '0').textContent).toContain('2.4 GHz');
      expect(band(fixture, 'DEFAULT__', '1').textContent).toContain('5 GHz');
      expect(fixture.nativeElement.querySelector('[data-network-note]')).toBeNull();
    });

    it('shows one box per network for a single-band extender', () => {
      const fixture = renderNetworks({target: extender({wirelessBands: ['0']})});

      expect(rows(fixture).map((row) => row.querySelectorAll('mndw-checkbox').length)).toEqual([1, 1, 1]);
      expect(band(fixture, 'DEFAULT__', '1')).toBeNull();
    });

    it('names the empty state and the missing band list, and leaves the networks read only without bands', () => {
      expect(
        renderNetworks({networks: {state: 'ready', networks: []}}).nativeElement
          .querySelector('[data-networks-empty]')?.textContent,
      ).toContain('No Wi-Fi networks configured');

      const noBands = renderNetworks({target: extender({wirelessBands: []})});

      expect(noBands.nativeElement.querySelector('[data-networks-no-bands]')?.textContent)
        .toContain('Could not get the list of supported bands');
      expect(rows(noBands)).toHaveLength(3);
      expect(noBands.nativeElement.querySelectorAll('[data-network-band]')).toHaveLength(0);
    });

    it('shows the load error with Retry and keeps the other fields editable', () => {
      const fixture = renderNetworks({networks: {state: 'error', networks: []}});
      const retryRequested = vi.fn();

      fixture.componentInstance.retryNetworksRequested.subscribe(retryRequested);
      fixture.nativeElement.querySelector<HTMLButtonElement>('[data-action="retry-networks"]')?.click();

      expect(fixture.nativeElement.querySelector('[data-networks-error]')?.textContent)
        .toContain('Could not load Wi-Fi networks.');
      expect(retryRequested).toHaveBeenCalledOnce();
      expect(
        (fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {disabled: boolean})
          .disabled,
      ).toBe(false);
    });

    it('says the extender will not broadcast a network whose boxes are all off, and drops the note on a switch back', () => {
      const fixture = renderNetworks({networkBands: [{wlan: 'Guest__', disabledBands: ['0', '1']}]});
      const note = (): Element | null => rows(fixture)[1]?.querySelector('[data-network-note]') ?? null;

      expect(note()?.textContent).toContain('This extender will not broadcast this network.');
      expect(rows(fixture)[0]?.querySelector('[data-network-note]')).toBeNull();

      toggle(fixture, 'Guest__', '1');

      expect(note()).toBeNull();

      toggle(fixture, 'DEFAULT__', '0');
      toggle(fixture, 'DEFAULT__', '1');

      expect(rows(fixture)[0]?.querySelector('[data-network-note]')).not.toBeNull();
    });

    it('sends only the networks whose bands changed', async () => {
      const fixture = renderNetworks({networkBands: [{wlan: 'Guest__', disabledBands: ['1']}]});

      toggle(fixture, 'DEFAULT__', '0');
      toggle(fixture, 'Office__', '1');
      toggle(fixture, 'Office__', '1');
      await save(fixture);

      expect(setNetworkBands).toHaveBeenCalledOnce();
      expect(setNetworkBands).toHaveBeenCalledWith(MAC, 'DEFAULT__', [], ['0'], ['0', '1']);
      expect(setName).not.toHaveBeenCalled();
    });

    it('lets an offline extender be edited', async () => {
      const fixture = renderNetworks({target: extender({isOnline: false})});

      expect(band(fixture, 'DEFAULT__', '0').disabled).toBe(false);

      toggle(fixture, 'DEFAULT__', '0');
      await save(fixture);

      expect(setNetworkBands).toHaveBeenCalledOnce();
    });

    it('shows a network whose id the write refuses read only, and never sends it', async () => {
      const fixture = renderNetworks({
        networks: {state: 'ready', networks: [{id: 'Guest net', name: 'Guest net', status: 'active'}]},
      });
      const store = TestBed.inject(NodeSettingsStore);

      expect(band(fixture, 'Guest net', '0').disabled).toBe(true);

      store.setNetworkBand('Guest net', '0', false);
      store.setName('Renamed');
      fixture.detectChanges();
      await save(fixture);

      expect(setNetworkBands).not.toHaveBeenCalled();
      expect(setName).toHaveBeenCalledOnce();
      expect(fixture.nativeElement.querySelector('[data-field-error]')).toBeNull();
    });

    it('does not send a band the extender does not report', async () => {
      const fixture = renderNetworks({
        target: extender({wirelessBands: ['0']}),
        networkBands: [{wlan: 'DEFAULT__', disabledBands: ['1']}],
      });

      toggle(fixture, 'DEFAULT__', '0');
      await save(fixture);

      expect(setNetworkBands).toHaveBeenCalledWith(MAC, 'DEFAULT__', ['1'], ['0'], ['0']);
      expect(TestBed.inject(NodeSettingsStore).networkDisabledBands('DEFAULT__')).toEqual(['0']);
    });

    it('reports a partly applied network, asks for the re-read and tells the page the config changed', async () => {
      const saved = vi.fn();
      const reconcileRequested = vi.fn();

      setNetworkBands.mockResolvedValue({
        ok: false,
        steps: [
          {
            step: 'clear-network-bands',
            ok: true,
            status: [],
          },
          {
            step: 'disable-band-0',
            ok: false,
            status: [{status: 'error', code: '1', ident: 'Known', message: 'Band rejected'}],
          },
          {
            step: 'save',
            ok: true,
            status: [],
          },
        ],
      });

      const fixture = renderNetworks();

      fixture.componentInstance.saved.subscribe(saved);
      fixture.componentInstance.reconcileRequested.subscribe(reconcileRequested);
      toggle(fixture, 'DEFAULT__', '0');
      await save(fixture);

      expect(fixture.nativeElement.querySelector('[data-field-error="network-DEFAULT__"]')?.textContent)
        .toContain('Band rejected');
      expect(fixture.nativeElement.textContent).toContain('Some settings could not be saved.');
      expect(saved).toHaveBeenCalledOnce();
      expect(reconcileRequested).toHaveBeenCalledOnce();
      expect(TestBed.inject(NodeSettingsStore).reconciliation()).toBe('loading');
    });

    it('asks for the re-read after a clean save too, and only then shows "Settings saved."', async () => {
      const reconcileRequested = vi.fn();
      const fixture = renderNetworks();

      fixture.componentInstance.reconcileRequested.subscribe(reconcileRequested);
      toggle(fixture, 'DEFAULT__', '0');
      await save(fixture);

      expect(reconcileRequested).toHaveBeenCalledOnce();
      expect(fixture.nativeElement.querySelector('[data-save-success]')).toBeNull();

      TestBed.inject(NodeSettingsStore).endReconciliation();
      fixture.detectChanges();

      expect(fixture.nativeElement.querySelector('[data-save-success]')).not.toBeNull();
    });

    it('offers no Retry once the re-read has won, and sends the request again when a box is switched', async () => {
      setNetworkBands.mockResolvedValueOnce({
        ok: false,
        steps: [
          {
            step: 'clear-network-bands',
            ok: true,
            status: [],
          },
          {
            step: 'disable-band-0',
            ok: false,
            status: [{status: 'error', code: '1', ident: 'Known', message: 'Band rejected'}],
          },
          {
            step: 'save',
            ok: true,
            status: [],
          },
        ],
      });

      const fixture = renderNetworks();
      const store = TestBed.inject(NodeSettingsStore);

      toggle(fixture, 'DEFAULT__', '0');
      await save(fixture);

      // Until the re-read comes, the draft still holds the request, so Retry can resend it.
      expect(fixture.nativeElement.querySelector('[data-action="retry-field"]')).not.toBeNull();

      // The drawer's re-read (and its retry) holds every band on: it differs from the request.
      store.reconcile(node().name, {...initialState, networkBands: []}, []);
      store.retryReconciliation();
      store.reconcile(node().name, {...initialState, networkBands: []}, []);
      fixture.detectChanges();

      expect(fixture.nativeElement.querySelector('[data-field-error="network-DEFAULT__"]')?.textContent)
        .toContain('Band rejected');
      expect(fixture.nativeElement.querySelector('[data-action="retry-field"]')).toBeNull();
      expect(band(fixture, 'DEFAULT__', '0').checked).toBe(true);

      setNetworkBands.mockClear();
      toggle(fixture, 'DEFAULT__', '0');
      await save(fixture);

      expect(setNetworkBands).toHaveBeenCalledOnce();
      expect(setNetworkBands).toHaveBeenCalledWith(MAC, 'DEFAULT__', [], ['0'], ['0', '1']);
    });

    it('names the network, not its field key, when the device gives no message', async () => {
      setNetworkBands.mockResolvedValueOnce({
        ok: false,
        steps: [{step: 'clear-network-bands', ok: false, status: []}],
      });

      const fixture = renderNetworks();

      toggle(fixture, 'DEFAULT__', '0');
      await save(fixture);

      const text = fixture.nativeElement.querySelector('[data-field-error="network-DEFAULT__"]')?.textContent;

      expect(text).toContain('Home');
      expect(text).not.toContain('network-DEFAULT__');
    });

    it('labels each group by a name element that exists, whatever the network id looks like', () => {
      const fixture = renderNetworks({
        networks: {
          state: 'ready',
          networks: [
            {id: 'Smart home', name: 'Smart home', status: 'active'},
            {id: 'DEFAULT__', name: 'Home', status: 'active'},
          ],
        },
      });

      const labels = rows(fixture).map((row) => {
        const target = row.getAttribute('aria-labelledby') ?? '';

        return [target.includes(' '), fixture.nativeElement.querySelector(`[id="${target}"]`)?.textContent?.trim()];
      });

      expect(labels).toEqual([[false, 'Smart home'], [false, 'Home']]);
    });

    it('disables the networks Retry while a save runs', async () => {
      let finish: (result: MwsWriteResult) => void = () => undefined;

      setName.mockReturnValueOnce(
        new Promise<MwsWriteResult>((resolve) => {
          finish = resolve;
        }),
      );

      const fixture = renderNetworks({networks: {state: 'error', networks: []}});
      const name = fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string};

      name.value = 'Renamed';

      name.dispatchEvent(new Event('input', {bubbles: true}));
      fixture.detectChanges();
      fixture.componentInstance.saveChanges();
      fixture.detectChanges();

      expect(fixture.nativeElement.querySelector<HTMLButtonElement>('[data-action="retry-networks"]')?.disabled)
        .toBe(true);

      finish(okResult());
      await Promise.resolve();
      await Promise.resolve();
    });

    it('retries one network on its own', async () => {
      setNetworkBands.mockResolvedValueOnce({
        ok: false,
        steps: [{step: 'clear-network-bands', ok: false,
          status: [{status: 'error', code: '1', ident: 'K', message: 'No'}]}],
      });

      const fixture = renderNetworks();

      toggle(fixture, 'DEFAULT__', '0');
      toggle(fixture, 'Guest__', '1');
      await save(fixture);

      expect(setNetworkBands).toHaveBeenCalledTimes(2);

      setNetworkBands.mockClear();
      // The other network was written, so the drawer re-reads; Retry works once that is over.
      TestBed.inject(NodeSettingsStore).endReconciliation();
      fixture.detectChanges();
      fixture.nativeElement.querySelector<HTMLButtonElement>('[data-action="retry-field"]')?.click();
      await Promise.resolve();
      await Promise.resolve();

      expect(setNetworkBands).toHaveBeenCalledOnce();
      expect(setNetworkBands.mock.calls[0]?.[1]).toBe('DEFAULT__');
    });
  });

  describe('port pictures', () => {
    const sampleNode = (memberIndex: number): MwsNode => {
      const sample = fixtureMwsNodes('show-mws-member-port-appearances.json');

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
