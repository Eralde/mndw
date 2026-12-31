import {readFileSync} from 'node:fs';
import {type WritableSignal, signal, ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {By} from '@angular/platform-browser';
import {type TestI18n, type TestPluginContext, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {Subject, of, throwError} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {LoadSettings, NodeLoadResult} from '../../domain/mws/airtime-load';
import {DualBandMemory} from '../../domain/mws/dual-band-memory';
import {buildMap, findNodeById} from '../../domain/mws/map-builder';
import type {ControllerInfo, MwsNode} from '../../domain/mws/mws.types';
import {fixtureHosts, fixtureMwsNodes, mwsNodesFromReply} from '../../test-support/mws-data-test-support';
import {idleNodeHistoryProviders} from '../../test-support/node-history-test-support';
import {type ExtraFeaturesAvailability, MwsDataService} from '../../services/mws-data.service';
import {LoadThresholdsStore} from '../../services/load-thresholds.store';
import {NodeLoadService} from '../../services/node-load.service';
import {MwsWriteService} from '../../services/mws-write.service';
import {WlanConfigStore} from '../../services/wlan-config.store';
import {MWS_MOCK_OPTIONS, MWS_RENAME_API, OVERLAY, RCI_MANAGER, TRANSLATOR} from '../../tokens';
import drawerTemplate from './node-drawer.component.html?raw';
import {NodeActionsComponent} from './node-actions.component';
import {NodeDrawerComponent, RECONCILE_RETRY_DELAY_MS} from './node-drawer.component';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';

const drawerStyles = readFileSync('src/components/node-drawer/node-drawer.component.scss', 'utf8');

const CONTROLLER: ControllerInfo = {
  mac: '02:7d:4a:91:c3:10',
  ip: '192.168.1.1',
  name: 'Router',
  model: 'Hopper (KN-3811)',
  firmware: '5.2 Alpha 1',
  interfaceUptime: 3201,
  isOnline: true,
};

function roots(): MwsNode[] {
  return buildMap(
    fixtureMwsNodes(),
    fixtureHosts(),
    CONTROLLER,
  );
}

function withPower(
  node: MwsNode,
  live: boolean,
  power2g: {value: number | null; available: boolean},
  power5g: {value: number | null; available: boolean} = {value: 50, available: true},
): MwsNode {
  return {...node, persistentSession: live, wifiPower: {power2g, power5g}};
}

function withLiveTelemetry(node: MwsNode): MwsNode {
  return {
    ...node,
    persistentSession: true,
    liveTelemetry: {
      sampledAt: 1_000,
      cpu: {times: [1, 2], values: [10, 20]},
      memory: {times: [1, 2], values: [40, 45]},
      wifi24: {times: [1, 2], values: [28, 31]},
      wifi5: {times: [1, 2], values: [12, 15]},
    },
  };
}

function slider(
  fixture: {nativeElement: HTMLElement},
  interfaceName: string,
): HTMLElement & {
  disabled: boolean;
  value: number;
  valueFormatter: (value: number) => string;
  updateComplete: Promise<unknown>;
} {
  const element = fixture.nativeElement.querySelector<
    HTMLElement & {
      disabled: boolean;
      value: number;
      valueFormatter: (value: number) => string;
      updateComplete: Promise<unknown>;
    }
  >(
    `mndw-slider[data-radio="${interfaceName}"]`,
  );

  if (element === null) {
    throw new Error(`slider ${interfaceName} not found`);
  }

  return element;
}

function flushPendingFocus(): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, 0);
  });
}

describe('NodeDrawerComponent', () => {
  let renameNode: ReturnType<typeof vi.fn>;
  let getAuthUrl: ReturnType<typeof vi.fn>;
  let refreshNow: ReturnType<typeof vi.fn>;
  let setPower: ReturnType<typeof vi.fn>;
  let setName: ReturnType<typeof vi.fn>;
  let settingsQueue: ReturnType<typeof vi.fn>;
  let availability: ReturnType<typeof signal<ExtraFeaturesAvailability>>;
  let nodeLoadResult: NodeLoadResult;
  let forNode: (id: string) => NodeLoadResult;
  let loadSettings: WritableSignal<LoadSettings>;
  let testI18n: TestI18n;
  let pluginContext: TestPluginContext | undefined;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    renameNode = vi.fn(() => of(undefined));
    getAuthUrl = vi.fn(() => Promise.resolve('https://example.test/auth'));
    refreshNow = vi.fn();
    setPower = vi.fn(() => Promise.resolve({ok: true, steps: []}));
    setName = vi.fn(() => Promise.resolve({ok: true, steps: []}));
    settingsQueue = vi.fn(() =>
      of([
        {},
        {},
        {Bridge0: {iseg: {}}},
        {Bridge0: {id: 'Bridge0', type: 'Bridge', description: 'Home network'}},
        {},
        {},
      ])
    );
    availability = signal<ExtraFeaturesAvailability>('active');
    nodeLoadResult = {
      wifi24: {kind: 'no-data'},
      wifi5: {kind: 'no-data'},
      worst: {kind: 'no-data'},
      highlighted: false,
    };
    forNode = vi.fn((_id: string) => nodeLoadResult);
    loadSettings = signal({threshold: 70, intervalMinutes: 3});
    testI18n = createTestI18n(enCatalog);
    pluginContext = createTestPluginContext({
      device: {rci: {queue: settingsQueue as never}},
    });

    await resolveComponentResources((url: string) => {
      if (url.endsWith('node-drawer.component.html')) {
        return Promise.resolve(drawerTemplate);
      }

      if (url.endsWith('node-drawer.component.scss')) {
        return Promise.resolve(drawerStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [NodeDrawerComponent],
      providers: [
        {
          provide: MWS_RENAME_API,
          useValue: {renameNode, getAuthUrl},
        },
        {
          provide: MwsDataService,
          useValue: {refreshNow, freshnessNow: () => 10_000, extraFeaturesAvailability: availability,
            roots: signal([])},
        },
        ...idleNodeHistoryProviders(),
        {
          provide: NodeLoadService,
          useValue: {forNode},
        },
        {
          provide: LoadThresholdsStore,
          useValue: {settings: loadSettings.asReadonly()},
        },
        {
          provide: WlanConfigStore,
          useValue: {security: signal(null), state: signal('ready'), refresh: vi.fn()},
        },
        {
          provide: MwsWriteService,
          useValue: {setPower, setName},
        },
        {
          provide: RCI_MANAGER,
          useValue: pluginContext.context.device.rci,
        },
        {
          provide: OVERLAY,
          useValue: {confirm: vi.fn(), open: vi.fn()},
        },
        {
          provide: TRANSLATOR,
          useValue: testI18n,
        },
      ],
    }).compileComponents();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
    pluginContext?.unmount();

    pluginContext = undefined;
  });

  it('renders identity, a compact wireless backhaul row, and clients for an extender', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

    expect(fixture.nativeElement.querySelector('.identity-heading h3')?.textContent).toBe('Mesh Extender A');
    expect(text).toContain('Buddy 6 (KN-3411)');
    expect(text).toContain('Wi-Fi 5 GHz');
    expect(text).toContain('−35 dBm');
    expect(fixture.nativeElement.querySelector('.backhaul')).toBeNull();
  });

  it('wraps identity details in detail-pair elements for 2-column layout', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    if (node === null) {
      throw new Error('expected extender fixture node');
    }

    fixture.componentRef.setInput('node', node);
    fixture.detectChanges();

    const columns = fixture.nativeElement.querySelectorAll('.identity-details > dl.detail-column');
    const names = (column: Element): string[] =>
      [...column.querySelectorAll('.detail-pair dt')].map((dt) => dt.textContent?.trim() ?? '');

    expect(columns).toHaveLength(2);
    expect(names(columns[0])).toEqual(['Model', 'MAC', 'IP', 'Firmware']);
    expect(names(columns[1])).toEqual(['Uptime', 'CPU load', 'Memory', 'Connected via', 'Link']);
  });

  it('keeps the controller details in the same two columns, without Connected via', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), CONTROLLER.mac));
    fixture.detectChanges();

    const columns = fixture.nativeElement.querySelectorAll('.identity-details > dl.detail-column');

    expect(columns[0].querySelectorAll('.detail-pair')).toHaveLength(4);
    expect([...columns[1].querySelectorAll('dt')].map((dt) => dt.textContent?.trim()))
      .toEqual(['Uptime', 'CPU load', 'Memory']);
  });

  it('renders the node name, icon-only Rename action, and controller badge in order', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), CONTROLLER.mac);

    fixture.componentRef.setInput('node', node);
    fixture.detectChanges();

    const heading = fixture.nativeElement.querySelector('.identity-heading') as HTMLElement | null;
    const name = heading?.querySelector('h3');
    const rename = heading?.querySelector('[data-action="edit-name"]');
    const badge = heading?.querySelector('.role-badge');

    expect(name?.textContent).toBe('Router');
    expect(name?.parentElement?.classList.contains('identity-name')).toBe(true);
    expect(name?.parentElement?.children[1]).toBe(rename);
    expect(heading?.children[1]).toBe(badge);
    expect(badge?.parentElement).toBe(heading);
    expect(rename?.getAttribute('aria-label')).toBe('Rename');
    expect(rename?.getAttribute('title')).toBe('Rename');
    expect(rename?.textContent?.trim()).toBe('');
    expect(rename?.querySelector('mndw-icon[name="pencil"]')).not.toBeNull();
  });

  it('keeps a compact name and Rename gap, normal row spacing, and details separation', () => {
    expect(drawerStyles).toMatch(/\.identity-name\s*\{[^}]*gap:\s*0\.25rem;/s);
    expect(drawerStyles).toMatch(/\.identity-heading\s*\{[^}]*gap:\s*0\.5rem;/s);
    expect(drawerStyles).not.toMatch(/margin-inline-start:\s*calc\(0px\s*-\s*var\(--mndw-space-3\)\)/);
    expect(drawerStyles).toMatch(
      /&\s*\+\s*\.identity-details\s*\{[^}]*margin-top:\s*0\.25rem;/s,
    );
  });

  it('shows a device-panel action only for online extenders', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const extender = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput('node', extender);
    fixture.detectChanges();

    const link = fixture.nativeElement.querySelector('[data-action="open-web-panel"]') as HTMLElement | null;

    expect(link?.tagName).toBe('BUTTON');
    expect(link?.classList.contains('mndw-link')).toBe(true);
    expect(link?.textContent?.trim()).toBe('Device web interface');

    const popup = {
      closed: false,
      opener: window,
      location: {href: 'about:blank'},
      close: vi.fn(),
    } as unknown as Window;
    const open = vi.spyOn(window, 'open').mockReturnValue(popup);

    fixture.nativeElement.querySelector<HTMLElement>('[data-action="open-web-panel"]')?.click();
    await Promise.resolve();
    expect(getAuthUrl).toHaveBeenCalledWith('1a2c405a-fabb-11ee-911a-2559b061cca4');
    expect(open).toHaveBeenCalledWith('about:blank', '_blank');
    expect((popup as unknown as {location: {href: string}}).location.href).toBe('https://example.test/auth');
    open.mockRestore();
  });

  it('shows the node actions in the Settings tab of an extender, never of the controller', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    const section = fixture.nativeElement.querySelector('mndw-tab-panel[for="settings"] mws-node-actions');

    expect(section?.querySelector('[data-action="reboot"]')).not.toBeNull();
    expect(section?.querySelector('[data-action="remove"]')).not.toBeNull();

    fixture.componentRef.setInput('node', findNodeById(roots(), CONTROLLER.mac));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('mws-node-actions')).toBeNull();
  });

  it('shows the connection history in the Status tab of an extender, never of the controller', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('mndw-tab-panel[for="status"] mws-node-history h4')?.textContent)
      .toBe('Connection history');

    fixture.componentRef.setInput('node', findNodeById(roots(), CONTROLLER.mac));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('mws-node-history')).toBeNull();
  });

  it('leaves the connection history out in mock mode, where no extender has any', () => {
    TestBed.overrideProvider(MWS_MOCK_OPTIONS, {useValue: {mode: 'large', extenders: 3, clients: 7}});

    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('mws-node-history')).toBeNull();
  });

  it('closes itself when the extender was removed', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const closeRequested = vi.fn();

    fixture.componentInstance.closeRequested.subscribe(closeRequested);
    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();
    fixture.debugElement.query(By.directive(NodeActionsComponent)).componentInstance.removed.emit();

    expect(closeRequested).toHaveBeenCalledOnce();
  });

  it('skips auth-url when the popup is blocked', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    fixture.nativeElement.querySelector<HTMLElement>('[data-action="open-web-panel"]')?.click();
    await Promise.resolve();
    fixture.detectChanges();

    expect(getAuthUrl).not.toHaveBeenCalled();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Allow pop-ups');
    open.mockRestore();
  });

  it('does not reopen a popup closed while auth-url is loading', async () => {
    let resolveUrl: ((url: string) => void) | undefined;

    getAuthUrl.mockReturnValue(
      new Promise((resolve) => {
        resolveUrl = resolve;
      }),
    );

    const popup = {
      closed: false,
      opener: window,
      location: {href: 'about:blank'},
      close: vi.fn(),
    } as unknown as Window;
    const open = vi.spyOn(window, 'open').mockReturnValue(popup);
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    fixture.nativeElement.querySelector<HTMLElement>('[data-action="open-web-panel"]')?.click();

    (popup as unknown as {closed: boolean}).closed = true;

    resolveUrl?.('https://example.test/auth');
    await Promise.resolve();

    expect(open).toHaveBeenCalledOnce();
    open.mockRestore();
  });

  it('renders Telemetry, Settings, and Clients inline while keeping the status tab id', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('mndw-tabs')).not.toBeNull();
    expect(fixture.nativeElement.querySelectorAll('mndw-tab')).toHaveLength(3);
    expect(fixture.nativeElement.querySelector('mndw-tab#status')?.textContent).toContain('Telemetry');
    expect(fixture.nativeElement.querySelector('mndw-tab#settings')?.textContent).toContain('Settings');
    expect(fixture.nativeElement.querySelector('mndw-tab#clients')?.textContent).toContain('Clients');
    expect(fixture.nativeElement.querySelector('mndw-tab-panel[for="settings"] mws-node-settings')).not.toBeNull();
  });

  it('scrolls the tabs in a plain wrapper that draws the shared bar', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    const scroller = fixture.nativeElement.querySelector('.drawer-scroll') as HTMLElement | null;

    expect(scroller?.querySelector(':scope > mndw-tabs')).not.toBeNull();
    expect(scroller?.shadowRoot?.querySelector<HTMLElement>('.layer')?.hidden).toBe(false);
    expect(drawerStyles).toMatch(
      /\.drawer-scroll\s*\{[^}]*overflow: auto;[^}]*padding-inline-end: var\(--mndw-scrollbar-gutter, 0\);/s,
    );
    expect(drawerStyles).not.toMatch(/mndw-tabs\s*\{[^}]*overflow/s);
  });

  it('switches the drawer tab on mndwtabchange', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    const tabs = fixture.nativeElement.querySelector<HTMLElement & {value: string}>('mndw-tabs');

    if (tabs === null) {
      throw new Error('drawer tabs not found');
    }

    tabs.dispatchEvent(new CustomEvent('mndwtabchange', {detail: {value: 'clients'}}));
    fixture.detectChanges();

    expect(tabs.value).toBe('clients');
  });

  it('loads settings with one exact batch before any tab switch', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();

    expect(settingsQueue).toHaveBeenCalledOnce();
    expect(settingsQueue).toHaveBeenCalledWith(
      [
        {path: 'show.sc.ip.dhcp.host'},
        {path: 'show.sc.mws.member'},
        {path: 'show.sc.interface'},
        {path: 'show.interface'},
        {path: 'show.sc.mws.wlan'},
        {path: 'show.mws.wlan'},
      ],
      {},
    );
  });

  describe('Wi-Fi networks', () => {
    const MAC = '02:7d:4a:91:c3:21';
    const networksAnswer = {
      DEFAULT__: {ssid: {name: 'Home'}, enable: true, band: ['0', '1'], wpa: {psk: 'fake-psk-value-0001'}},
      Guest__: {ssid: {name: 'Guest'}, enable: false, band: ['1']},
    };

    function settingsAnswer(options: {member?: unknown; networks?: unknown; schedule?: unknown} = {}): unknown[] {
      return [
        {},
        options.member ?? [{member: MAC}],
        {Bridge0: {iseg: {}}},
        {Bridge0: {id: 'Bridge0', type: 'Bridge', description: 'Home network'}},
        options.networks ?? networksAnswer,
        options.schedule ?? {},
      ];
    }

    function dualBand(): MwsNode | null {
      const node = findNodeById(roots(), MAC);

      return node === null ? null : {...node, wirelessBands: ['0', '1']};
    }

    async function flush(fixture: {detectChanges: () => void}): Promise<void> {
      await Promise.resolve();
      await Promise.resolve();
      fixture.detectChanges();
    }

    afterEach(() => vi.useRealTimers());

    it('lists the networks of the controller in the extender settings', async () => {
      settingsQueue.mockReturnValueOnce(of(settingsAnswer({schedule: {DEFAULT__: {'disabled-by-schedule': true}}})));

      const fixture = TestBed.createComponent(NodeDrawerComponent);

      fixture.componentRef.setInput('node', dualBand());
      fixture.detectChanges();
      await flush(fixture);

      const chips = [...fixture.nativeElement.querySelectorAll('[data-network] .network-chip')]
        .map((chip) => (chip as HTMLElement).textContent?.trim());

      expect(chips).toEqual(['Off by schedule', 'Off']);
      expect(fixture.nativeElement.querySelectorAll('[data-network-band]')).toHaveLength(4);
      expect(fixture.nativeElement.textContent).not.toContain('fake-psk-value-0001');
    });

    it('keeps the other fields editable when only the networks read fails, and rereads just the networks', async () => {
      const refused = {status: [{status: 'error', code: '1', ident: 'Core::Command', message: 'no such command'}]};

      settingsQueue
        .mockReturnValueOnce(of(settingsAnswer({networks: refused})))
        .mockReturnValueOnce(of([networksAnswer, {}]));

      const fixture = TestBed.createComponent(NodeDrawerComponent);

      fixture.componentRef.setInput('node', dualBand());
      fixture.detectChanges();
      await flush(fixture);

      expect(fixture.nativeElement.querySelector('[data-action="retry-settings"]')).toBeNull();
      expect(fixture.nativeElement.querySelector('[data-field="name"]')).not.toBeNull();
      expect(fixture.nativeElement.querySelector('[data-networks-error]')).not.toBeNull();
      expect(fixture.nativeElement.textContent).not.toContain('no such command');

      fixture.componentInstance.settingsStore.setName('Typed name');
      fixture.nativeElement.querySelector<HTMLElement>('[data-action="retry-networks"]')?.click();
      await flush(fixture);

      expect(settingsQueue).toHaveBeenLastCalledWith([{path: 'show.sc.mws.wlan'}, {path: 'show.mws.wlan'}], {});
      expect(fixture.nativeElement.querySelectorAll('[data-network]')).toHaveLength(2);
      expect(fixture.componentInstance.settingsStore.draft()?.name).toBe('Typed name');
    });

    async function saveBandOff(
      fixture: ReturnType<typeof TestBed.createComponent<NodeDrawerComponent>>,
    ): Promise<void> {
      const store = fixture.componentInstance.settingsStore;

      store.setNetworkBand('DEFAULT__', '0', false);
      store.beginReconciliation(['network-DEFAULT__']);
      (fixture.componentInstance as unknown as {reconcileSettings(): void}).reconcileSettings();
      await vi.advanceTimersByTimeAsync(0);
    }

    it('looks once more after 2 s when the re-read does not hold what was sent, then accepts the match', async () => {
      const bandOff = {'wlan': 'DEFAULT__', 'disable-band': [{band: '0'}]};
      const held = [{member: MAC, wlan: [bandOff]}];

      settingsQueue
        .mockReturnValueOnce(of(settingsAnswer()))
        .mockReturnValueOnce(of(settingsAnswer()))
        .mockReturnValueOnce(of(settingsAnswer({member: held})));

      const fixture = TestBed.createComponent(NodeDrawerComponent);

      fixture.componentRef.setInput('node', dualBand());
      fixture.detectChanges();
      await flush(fixture);
      vi.useFakeTimers();
      await saveBandOff(fixture);

      expect(settingsQueue).toHaveBeenCalledTimes(2);
      expect(fixture.componentInstance.settingsStore.reconciliation()).toBe('loading');

      await vi.advanceTimersByTimeAsync(RECONCILE_RETRY_DELAY_MS);

      expect(settingsQueue).toHaveBeenCalledTimes(3);
      expect(fixture.componentInstance.settingsStore.reconciliation()).toBe('idle');
      expect(fixture.componentInstance.settingsStore.networkDisabledBands('DEFAULT__', true)).toEqual(['0']);
    });

    it('does not look again or write to the store when the drawer closes during the 2 s wait', async () => {
      settingsQueue.mockReturnValue(of(settingsAnswer()));

      const fixture = TestBed.createComponent(NodeDrawerComponent);

      fixture.componentRef.setInput('node', dualBand());
      fixture.detectChanges();
      await flush(fixture);
      vi.useFakeTimers();
      await saveBandOff(fixture);

      const store = fixture.componentInstance.settingsStore;

      fixture.destroy();
      await vi.advanceTimersByTimeAsync(RECONCILE_RETRY_DELAY_MS * 3);

      expect(settingsQueue).toHaveBeenCalledTimes(2);
      expect(store.reconciliation()).toBe('loading');
    });

    it('does not look again or write to the store when another node is opened during the 2 s wait', async () => {
      settingsQueue.mockReturnValue(of(settingsAnswer()));

      const fixture = TestBed.createComponent(NodeDrawerComponent);
      const other = findNodeById(roots(), '02:7d:4a:91:c3:32');

      fixture.componentRef.setInput('node', dualBand());
      fixture.detectChanges();
      await flush(fixture);
      vi.useFakeTimers();
      await saveBandOff(fixture);
      fixture.componentRef.setInput('node', other);
      fixture.detectChanges();
      await vi.advanceTimersByTimeAsync(RECONCILE_RETRY_DELAY_MS * 3);

      const store = fixture.componentInstance.settingsStore;

      // Two reads of the first node, one initial read of the second, and no retry of the first node's re-read.
      expect(settingsQueue).toHaveBeenCalledTimes(3);
      expect(store.reconciliation()).toBe('idle');
      expect(store.draft()?.name).toBe(other?.name);
      expect(store.networkDisabledBands('DEFAULT__')).toEqual([]);
    });

    it('reports a mismatch after the single retry and shows the re-read state', async () => {
      settingsQueue.mockReturnValue(of(settingsAnswer()));

      const fixture = TestBed.createComponent(NodeDrawerComponent);

      fixture.componentRef.setInput('node', dualBand());
      fixture.detectChanges();
      await flush(fixture);
      vi.useFakeTimers();
      await saveBandOff(fixture);
      await vi.advanceTimersByTimeAsync(RECONCILE_RETRY_DELAY_MS * 3);

      const store = fixture.componentInstance.settingsStore;

      expect(settingsQueue).toHaveBeenCalledTimes(3);
      expect(store.reconciliation()).toBe('error');
      expect(store.networkDisabledBands('DEFAULT__')).toEqual([]);
    });
  });

  it('shows settings actions in the drawer footer only after a form change', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-action="save"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-action="cancel"]')).toBeNull();

    const name = fixture.nativeElement.querySelector<HTMLElement & {value: string}>(
      'mws-node-settings [data-field="name"]',
    );

    if (name !== null) {
      name.value = 'Changed extender';

      name.dispatchEvent(new Event('input', {bubbles: true}));
    }

    fixture.detectChanges();

    const footer = fixture.nativeElement.querySelector<HTMLElement>('.drawer-footer');

    expect(footer).not.toBeNull();
    expect(footer?.parentElement?.classList.contains('drawer')).toBe(true);
    expect(footer?.querySelectorAll('mndw-button')).toHaveLength(2);
    expect(footer?.querySelector('[data-action="save"]')).not.toBeNull();
    expect(footer?.querySelector('[data-action="cancel"]')).not.toBeNull();
    expect(footer?.querySelector('[data-action="save"]')?.getAttribute('variant')).toBe('primary');
    expect(footer?.querySelector('[data-action="cancel"]')?.getAttribute('variant')).toBe('secondary');
    expect(fixture.nativeElement.querySelector('mws-node-settings [data-action="save"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('mws-node-settings [data-action="cancel"]')).toBeNull();

    footer?.querySelector<HTMLElement>('[data-action="cancel"]')?.click();
    fixture.detectChanges();

    expect(fixture.componentInstance.settingsStore.hasChanges()).toBe(false);
    expect(fixture.nativeElement.querySelector('.drawer-footer')).toBeNull();
  });

  it('saves form changes through the drawer footer', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    const name = fixture.nativeElement.querySelector<HTMLElement & {value: string}>(
      'mws-node-settings [data-field="name"]',
    );

    if (name !== null) {
      name.value = 'Saved extender';

      name.dispatchEvent(new Event('input', {bubbles: true}));
    }

    fixture.detectChanges();
    fixture.nativeElement.querySelector<HTMLElement>('.drawer-footer [data-action="save"]')?.click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(setName).toHaveBeenCalledWith('02:7d:4a:91:c3:21', 'Saved extender');
    expect(fixture.componentInstance.settingsStore.hasChanges()).toBe(false);
    expect(fixture.nativeElement.querySelector('.drawer-footer')).toBeNull();
  });

  it('does not show settings actions for TX-power changes', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput(
      'node',
      node === null ? null : withPower(node, true, {value: 75, available: true}),
    );
    fixture.detectChanges();

    slider(fixture, 'WifiMaster0').value = 65;

    slider(fixture, 'WifiMaster0').dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.drawer-footer')).toBeNull();
  });

  it('keeps controller drawers free of member settings reads', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), CONTROLLER.mac));
    fixture.detectChanges();

    expect(settingsQueue).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelectorAll('mndw-tab')).toHaveLength(2);
    expect(fixture.nativeElement.querySelector('mws-node-settings')).toBeNull();
  });

  it('shows retry state after a malformed or status-error settings batch', async () => {
    settingsQueue.mockReturnValueOnce(of([
      {},
      {error: 'member-read-failed', message: 'Member read failed'},
      {},
      {},
    ]));

    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-action="retry-settings"]')).not.toBeNull();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Member read failed');
  });

  it('ignores a late settings response after switching to another node', async () => {
    const lateResponse = new Subject<unknown>();
    const firstNode = findNodeById(roots(), '02:7d:4a:91:c3:21');
    const secondNode = findNodeById(roots(), '02:7d:4a:91:c3:32');

    settingsQueue
      .mockReturnValueOnce(lateResponse.asObservable())
      .mockReturnValueOnce(of([
        {},
        {},
        {Guest: {iseg: {}}},
        {Guest: {id: 'Guest', type: 'Bridge'}},
      ]));

    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', firstNode);
    fixture.detectChanges();
    fixture.componentRef.setInput('node', secondNode);
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();

    lateResponse.next([{}, {}, {Stale: {iseg: {}}}, {Stale: {id: 'Stale', type: 'Bridge'}}]);
    lateResponse.complete();
    await Promise.resolve();
    fixture.detectChanges();

    expect(fixture.componentInstance.settingsStore.draft()?.name).toBe(secondNode?.name);
    expect(fixture.componentInstance.settingsStore.segments()).toEqual([{id: 'Guest', label: 'Guest'}]);
  });

  it('hides the device-panel action for offline nodes and the controller', () => {
    const offline = buildMap(mwsNodesFromReply([{cid: 'offline', mac: 'aa:00:00:00:00:01'}]), [], CONTROLLER);
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(offline, 'aa:00:00:00:00:01'));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-action="open-web-panel"]')).toBeNull();

    fixture.componentRef.setInput('node', findNodeById(roots(), CONTROLLER.mac));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-action="open-web-panel"]')).toBeNull();
  });

  it('places Wi-Fi TX-power controls in the Settings panel', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('mndw-tab-panel[for="status"] .wifi-power')).toBeNull();
    expect(fixture.nativeElement.querySelector('mndw-tab-panel[for="settings"] .wifi-power')).not.toBeNull();
  });

  it('lists the TX-power bands in one list, each field holding its slider', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    const fields = [...fixture.nativeElement.querySelectorAll('.wifi-power > .power-list > mndw-field')];

    expect(fields.map((field) => field.querySelector('mndw-slider')?.getAttribute('data-radio'))).toEqual([
      'WifiMaster0',
      'WifiMaster1',
    ]);
  });

  describe('connection rows', () => {
    const wired = {
      ap: null,
      rssi: null,
      txrate: null,
      mode: null,
      security: null,
      speed: '100',
      duplex: 'full',
      portLabel: '0',
    };
    const wifi = {...wired, ap: 'WifiMaster1/Backhaul0', txrate: 866, mode: '11ax', rssi: -58, speed: null,
      duplex: null, portLabel: null};

    function connectionRows(node: MwsNode): {via: string | undefined; link: string | undefined} {
      const fixture = TestBed.createComponent(NodeDrawerComponent);

      fixture.componentRef.setInput('node', node);
      fixture.detectChanges();

      const text = (testid: string): string | undefined =>
        fixture.nativeElement.querySelector(`[data-testid="${testid}"]`)?.textContent?.trim();

      return {via: text('parent-name'), link: text('link-summary')};
    }

    function extender(overrides: Partial<MwsNode>): MwsNode {
      const base = findNodeById(roots(), '02:7d:4a:91:c3:32');

      if (base === null) {
        throw new Error('expected wired extender fixture node');
      }

      return {...base, ...overrides};
    }

    it.each([
      ['a cable with speed, duplex and port', wired, 'Cable · 100 Mb/s · full · 0'],
      ['a cable without speed', {...wired, speed: null}, 'Cable · full · 0'],
      ['a cable with speed 0', {...wired, speed: '0'}, 'Cable · full · 0'],
      ['a cable that reports nothing', {...wired, speed: null, duplex: null, portLabel: null}, 'Cable'],
      ['Wi-Fi 5 GHz with rate, standard and signal', wifi, 'Wi-Fi 5 GHz · 866 Mb/s · 11ax · −58 dBm'],
      [
        'Wi-Fi 2.4 GHz without rate and signal',
        {...wifi, ap: 'WifiMaster0/Backhaul0', txrate: null, rssi: null},
        'Wi-Fi 2.4 GHz · 11ax',
      ],
      ['Wi-Fi on an unknown radio', {...wifi, ap: 'Backhaul9'}, 'Wireless · 866 Mb/s · 11ax · −58 dBm'],
    ])('shows %s in the link row', (_name, backhaul, expected) => {
      expect(connectionRows(extender({backhaul})).link).toBe(expected);
    });

    it('names the node an extender hangs on, also in a chain of extenders', () => {
      const parent = findNodeById(roots(), '02:7d:4a:91:c3:21') as MwsNode;
      const chained = extender({parent: {type: 'wired', node: parent}});

      expect(connectionRows(chained).via).toBe('Mesh Extender A');
      expect(
        connectionRows(extender({parent: {type: 'wired', node: findNodeById(roots(), CONTROLLER.mac) as MwsNode}})).via,
      )
        .toBe('Router');
    });

    it('shows a dash when the parent is unknown and the offline text when there is no link data', () => {
      expect(connectionRows(extender({parent: null})).via).toBe('—');
      expect(connectionRows(extender({parent: null, backhaul: null, isOnline: false}))).toEqual({
        via: '—',
        link: 'Offline — no backhaul reported.',
      });
    });

    it('has neither row for the controller', () => {
      expect(connectionRows(findNodeById(roots(), CONTROLLER.mac) as MwsNode)).toEqual({via: undefined,
        link: undefined});
    });
  });

  it('labels the controller and lists its directly-attached clients', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:10'));
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

    expect(text).toContain('Controller');
    expect(text).toContain('Client A');
  });

  it('renders em dashes for missing values and an offline state for null', () => {
    const offlineOnly = buildMap(mwsNodesFromReply([{cid: 'c1', mac: 'aa:00:00:00:00:01'}]), [], CONTROLLER);
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(offlineOnly, 'aa:00:00:00:00:01'));
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('—');

    fixture.componentRef.setInput('node', null);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('no longer reported');
  });

  it('does not render a health block', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.health')).toBeNull();
  });

  it('badges the controller and does not render an extender backhaul row', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), CONTROLLER.mac));
    fixture.detectChanges();

    const badge = fixture.nativeElement.querySelector('.role-badge') as HTMLElement | null;

    expect(badge?.textContent).toContain('Controller');
    expect(fixture.nativeElement.querySelector('.backhaul')).toBeNull();
    expect(
      fixture.nativeElement.querySelector('.identity-details dl:last-child .detail-pair:last-child dt')?.textContent,
    )
      .not.toContain('Connected via');
  });

  it('shows a telemetry empty state for the controller when it has no telemetry', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), CONTROLLER.mac));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.telemetry-empty')?.textContent)
      .toContain('Telemetry is not available for this node.');
    expect(fixture.nativeElement.querySelector('.telemetry-empty')?.textContent)
      .not.toContain('Turn on extra features');
  });

  it('explains that extra features must be enabled when telemetry is unavailable globally', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    availability.set('limited');
    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('.telemetry-empty')?.textContent)
      .toContain('Telemetry is not available for this node.');
    expect(fixture.nativeElement.querySelector('.telemetry-empty')?.textContent)
      .toContain('Turn on extra features to see it.');
  });

  it('renders the offline backhaul text in the identity details row', () => {
    const offlineOnly = buildMap(mwsNodesFromReply([{cid: 'c1', mac: 'aa:00:00:00:00:01'}]), [], CONTROLLER);
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(offlineOnly, 'aa:00:00:00:00:01'));
    fixture.detectChanges();

    expect(
      fixture.nativeElement.querySelector('.identity-details dl:last-child .detail-pair:last-child dd')?.textContent,
    )
      .toContain('Offline — no backhaul reported.');
  });

  it('moves focus into rename input and restores it to Rename after cancel', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), CONTROLLER.mac));
    fixture.detectChanges();
    fixture.nativeElement.querySelector<HTMLElement>('[data-action="edit-name"]')?.click();
    fixture.detectChanges();
    await flushPendingFocus();

    const input = fixture.nativeElement.querySelector<HTMLElement>('mndw-input');

    expect(input.shadowRoot?.activeElement).toBe(input.shadowRoot?.querySelector('input'));

    fixture.nativeElement.querySelector<HTMLElement>('[data-action="cancel-name"]')?.click();
    fixture.detectChanges();
    await flushPendingFocus();

    const rename = fixture.nativeElement.querySelector<HTMLElement>('[data-action="edit-name"]');

    expect(rename?.shadowRoot?.activeElement).toBe(rename?.shadowRoot?.querySelector('button'));
  });

  it('shows a live-utilization panel with per-metric sparklines only for an active session', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    if (node === null) {
      throw new Error('expected dual-band extender fixture node');
    }

    fixture.componentRef.setInput('node', node);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.utilization')).toBeNull();

    fixture.componentRef.setInput(
      'node',
      {
        ...node,
        persistentSession: true,
        liveTelemetry: {
          sampledAt: 1_000,
          cpu: {times: [1, 2], values: [10, 20]},
          memory: {times: [1, 2], values: [40, 45]},
          wifi24: {times: [1, 2], values: [28, 31]},
          wifi5: {times: [1, 2], values: [12, 15]},
        },
      },
    );
    fixture.detectChanges();

    const panel = fixture.nativeElement.querySelector('.utilization') as HTMLElement | null;

    expect(panel).not.toBeNull();
    // CPU and RAM render as bar sparklines; both Wi-Fi bands as heatmap strips.
    expect(panel?.querySelectorAll('mndw-sparkline')).toHaveLength(2);
    expect(panel?.querySelectorAll('mndw-heat-strip')).toHaveLength(2);
    expect(panel?.textContent).toContain('Wi-Fi 5 GHz');
    expect(panel?.textContent).toContain('31%');

    const sparkline = panel?.querySelector<HTMLElement & {points: readonly {time?: number; value: number}[]}>(
      'mndw-sparkline',
    );
    const heatStrip = panel?.querySelector<HTMLElement & {points: readonly {time?: number; value: number}[]}>(
      'mndw-heat-strip',
    );

    expect(sparkline?.points).toEqual([{time: 1, value: 10}, {time: 2, value: 20}]);
    expect(heatStrip?.points).toEqual([{time: 1, value: 28}, {time: 2, value: 31}]);
    expect(sparkline?.getAttribute('value-label')).toBe('CPU');
    expect(sparkline?.getAttribute('aria-label')).toBe('CPU');
    expect(heatStrip?.getAttribute('value-label')).toBe('Wi-Fi 2.4 GHz');
    expect(heatStrip?.getAttribute('aria-label')).toBe('Wi-Fi 2.4 GHz');
  });

  it('shows the utilization panel for the controller from its direct-RCI telemetry', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const controller = findNodeById(roots(), CONTROLLER.mac);

    if (controller === null) {
      throw new Error('expected controller fixture node');
    }

    fixture.componentRef.setInput(
      'node',
      {
        ...controller,
        system: {cpuload: 12, memoryUsed: 500, memoryTotal: 1000, uptime: 3201},
        liveTelemetry: {
          sampledAt: 1_000,
          cpu: {times: [1, 2], values: [10, 14]},
          memory: {times: [1, 2], values: [40, 50]},
          wifi24: {times: [1, 2], values: [28, 31]},
          wifi5: {times: [1, 2], values: [12, 15]},
        },
      },
    );
    fixture.detectChanges();

    const panel = fixture.nativeElement.querySelector('.utilization') as HTMLElement | null;

    expect(panel).not.toBeNull();
    expect(panel?.querySelectorAll('mndw-sparkline')).toHaveLength(2);
    // Controller is dualBand:false but the 5 GHz strip still shows because it has data.
    expect(panel?.querySelectorAll('mndw-heat-strip')).toHaveLength(2);
    expect(panel?.textContent).toContain('12%');
  });

  it('shows rounded load averages and marks only a band above the threshold', () => {
    nodeLoadResult = {
      wifi24: {kind: 'data', average: 76.4, secondsAbove: 75, coverage: 1},
      wifi5: {kind: 'data', average: 61.2, secondsAbove: 0, coverage: 1},
      worst: {kind: 'data', average: 76.4, secondsAbove: 75, coverage: 1},
      highlighted: true,
    };

    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    if (node === null) {
      throw new Error('expected dual-band extender fixture node');
    }

    fixture.componentRef.setInput('node', withLiveTelemetry(node));
    fixture.detectChanges();

    const notes = Array.from(fixture.nativeElement.querySelectorAll<HTMLElement>('.util-note'));

    expect(notes.map((note) => note.textContent?.trim())).toEqual([
      'Average over 3m: 76%, above 70% for 1m 15s',
      'Average over 3m: 61%, never above 70%',
    ]);
    expect(notes[0]?.classList.contains('util-note-above')).toBe(true);
    expect(notes[1]?.classList.contains('util-note-above')).toBe(false);
    expect(drawerStyles).toContain('color: var(--mndw-text-subtle);');
    expect(drawerStyles).toContain('font: var(--mndw-type-caption);');
    expect(drawerStyles).toContain('background: var(--mndw-util-critical);');
    expect(forNode).toHaveBeenCalledWith(node.id);
  });

  it('shows rounded coverage when channel-load history is too short', () => {
    nodeLoadResult = {
      wifi24: {kind: 'too-little', coverage: 0.756},
      wifi5: {kind: 'no-data'},
      worst: {kind: 'too-little', coverage: 0.756},
      highlighted: false,
    };

    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    if (node === null) {
      throw new Error('expected dual-band extender fixture node');
    }

    fixture.componentRef.setInput('node', withLiveTelemetry(node));
    fixture.detectChanges();

    const notes = Array.from(fixture.nativeElement.querySelectorAll<HTMLElement>('.util-note'));

    expect(notes.map((note) => note.textContent?.trim())).toEqual(['Too little data (76% of the interval)']);
  });

  it('omits load notes when neither band has data', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    if (node === null) {
      throw new Error('expected dual-band extender fixture node');
    }

    fixture.componentRef.setInput('node', withLiveTelemetry(node));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelectorAll('.util-note')).toHaveLength(0);
  });

  it.each([
    ['en', '53m 21s', '167 / 256 MiB'],
    ['ru', '53 мин 21 с', '167 / 256 МиБ'],
  ])('writes uptime and memory in the host language (%s)', (locale, uptime, memory) => {
    const controller = findNodeById(roots(), CONTROLLER.mac);

    if (controller === null) {
      throw new Error('expected controller fixture node');
    }

    if (locale === 'ru') {
      testI18n.setLocale('ru', ruCatalog);
    }

    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput(
      'node',
      {
        ...controller,
        system: {cpuload: 12, memoryUsed: 171_412, memoryTotal: 262_144, uptime: 3201},
      },
    );
    fixture.detectChanges();

    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

    expect(text).toContain(uptime);
    expect(text).toContain(memory);
  });

  it.each([
    ['en', '2.4 GHz', '5 GHz', '−35 dBm'],
    ['ru', '2,4 ГГц', '5 ГГц', '−35 дБм'],
  ])('writes band labels and the RSSI unit in the host language (%s)', (locale, band24, band5, rssi) => {
    if (locale === 'ru') {
      testI18n.setLocale('ru', ruCatalog);
    }

    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    if (node === null) {
      throw new Error('expected extender fixture node');
    }

    fixture.componentRef.setInput('node', node);
    fixture.detectChanges();

    const labels = Array.from(
      fixture.nativeElement.querySelectorAll<HTMLElement & {label: string}>('mndw-field'),
    ).map((field) => field.label);
    const text = (fixture.nativeElement as HTMLElement).textContent ?? '';

    expect(labels).toContain(band24);
    expect(labels).toContain(band5);
    expect(text).toContain(rssi);
  });

  it('renders a Backhaul row only for extender nodes', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:21'));
    fixture.detectChanges();

    expect(
      fixture.nativeElement.querySelector('.identity-details dl:last-child .detail-pair:nth-last-child(2) dt')
        ?.textContent,
    )
      .toContain('Connected via');
    expect(fixture.nativeElement.querySelector('.role-badge')).toBeNull();
  });

  it('explains each disabled TX-power reason through the field hint', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    if (node === null) {
      throw new Error('expected extender fixture node');
    }

    fixture.componentRef.setInput('node', withPower(node, false, {value: 75, available: true}));
    fixture.detectChanges();
    expect((slider(fixture, 'WifiMaster0').parentElement as HTMLElement & {hint: string}).hint)
      .toBe('Remote control is disconnected.');

    fixture.componentRef.setInput('node', withPower(node, true, {value: 75, available: false}));
    fixture.detectChanges();
    expect((slider(fixture, 'WifiMaster0').parentElement as HTMLElement & {hint: string}).hint)
      .toBe('TX power is unavailable.');

    setPower.mockReturnValue(new Promise(() => undefined));
    fixture.componentRef.setInput('node', withPower(node, true, {value: 75, available: true}));
    fixture.detectChanges();

    slider(fixture, 'WifiMaster0').value = 65;

    slider(fixture, 'WifiMaster0').dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();

    expect((slider(fixture, 'WifiMaster0').parentElement as HTMLElement & {hint: string}).hint)
      .toBe('TX power update is pending.');
  });

  it('says why TX power waits while the extender reboots or connects, and locks the slider during a reboot', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    if (node === null) {
      throw new Error('expected extender fixture node');
    }

    const hint = (): string => (slider(fixture, 'WifiMaster0').parentElement as HTMLElement & {hint: string}).hint;

    fixture.componentRef.setInput(
      'node',
      {...withPower(node, true, {value: 75, available: true}), connectionState: 'rebooting'},
    );
    fixture.detectChanges();
    expect(hint()).toBe('The extender is rebooting. Controls come back by themselves when it starts.');
    expect(slider(fixture, 'WifiMaster0').disabled).toBe(true);

    fixture.componentRef.setInput(
      'node',
      {...withPower(node, false, {value: 75, available: true}), connectionState: 'reconnecting'},
    );
    fixture.detectChanges();
    expect(hint()).toBe('Connecting to the extender… Controls will be available in a moment.');
  });

  it('uses extra-features hint and disables live controls before node-specific reasons', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput('node', node === null ? null : withPower(node, true, {value: 75, available: true}));
    fixture.detectChanges();
    availability.set('limited');
    fixture.detectChanges();

    expect(slider(fixture, 'WifiMaster0').disabled).toBe(true);
    expect((slider(fixture, 'WifiMaster0').parentElement as HTMLElement & {hint: string}).hint)
      .toBe('Remote controls require extra features.');
  });

  it('does not dispatch a power change after immediate availability changes', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput('node', node === null ? null : withPower(node, true, {value: 75, available: true}));
    fixture.detectChanges();
    availability.set('unavailable');

    slider(fixture, 'WifiMaster0').value = 65;

    slider(fixture, 'WifiMaster0').dispatchEvent(new Event('change', {bubbles: true}));

    expect(setPower).not.toHaveBeenCalled();
  });

  it('submits a trimmed controller name, updates the heading, and restores focus after save', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:10');
    const renamed = vi.fn();

    fixture.componentRef.setInput('node', node);
    fixture.componentInstance.renamed.subscribe(renamed);
    fixture.detectChanges();

    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-action="edit-name"]')?.click();
    fixture.detectChanges();
    await flushPendingFocus();

    const input = fixture.nativeElement.querySelector<HTMLElement & {value: string}>('mndw-input');

    expect(input.shadowRoot?.activeElement).toBe(input.shadowRoot?.querySelector('input'));

    input.value = '  Renamed Router  ';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, composed: true}));
    fixture.detectChanges();
    await fixture.whenStable();
    await flushPendingFocus();

    expect(renameNode).toHaveBeenCalledWith('02:7d:4a:91:c3:10', true, 'Renamed Router');
    expect(refreshNow).toHaveBeenCalledOnce();
    expect(renamed).toHaveBeenCalledWith('Renamed Router');
    expect(node?.name).toBe('Router');
    expect(fixture.nativeElement.querySelector('.identity-heading h3')?.textContent).toBe('Renamed Router');

    const rename = fixture.nativeElement.querySelector<HTMLElement>('[data-action="edit-name"]');

    expect(rename?.shadowRoot?.activeElement).toBe(rename?.shadowRoot?.querySelector('button'));
  });

  it('uses the extender rename path through the injected port', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput('node', node);
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-action="edit-name"]')?.click();
    fixture.detectChanges();

    const input = fixture.nativeElement.querySelector<HTMLElement & {value: string}>('mndw-input');

    input.value = 'Renamed Extender';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.nativeElement.querySelector<HTMLElement>('[data-action="save-name"]')?.click();
    fixture.detectChanges();

    expect(setName).toHaveBeenCalledWith('02:7d:4a:91:c3:21', 'Renamed Extender');
  });

  it('shows local validation errors without calling the API', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:10'));
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-action="edit-name"]')?.click();
    fixture.detectChanges();

    const input = fixture.nativeElement.querySelector<HTMLElement & {value: string}>('mndw-input');

    input.value = '   ';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.nativeElement.querySelector<HTMLElement>('[data-action="save-name"]')?.click();
    fixture.detectChanges();

    expect(renameNode).not.toHaveBeenCalled();
    expect(refreshNow).not.toHaveBeenCalled();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Name cannot be empty.');
    expect(fixture.nativeElement.querySelector('mndw-input')).not.toBeNull();
  });

  it('translates local validation errors after switching locale', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:10'));
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-action="edit-name"]')?.click();
    fixture.detectChanges();

    const input = fixture.nativeElement.querySelector<HTMLElement & {value: string}>('mndw-input');

    input.value = '   ';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.nativeElement.querySelector<HTMLElement>('[data-action="save-name"]')?.click();
    fixture.detectChanges();

    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Name cannot be empty.');

    testI18n.setLocale('ru', ruCatalog);
    fixture.changeDetectorRef.detectChanges();

    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Имя не может быть пустым.');
  });

  it('cancels on Escape and keeps Save disabled while a write is pending', () => {
    const pending = new Subject<void>();

    renameNode.mockReturnValue(pending);

    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:10'));
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-action="edit-name"]')?.click();
    fixture.detectChanges();

    const input = fixture.nativeElement.querySelector<HTMLElement & {value: string}>('mndw-input');

    input.value = 'Pending name';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true, composed: true}));
    fixture.detectChanges();

    expect(
      (fixture.nativeElement.querySelector<HTMLElement & {disabled: boolean}>('[data-action="save-name"]'))?.disabled,
    ).toBe(true);
    expect((fixture.nativeElement.querySelector<HTMLElement & {disabled: boolean}>('mndw-input'))?.disabled).toBe(true);

    input.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, composed: true}));
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('mndw-input')).not.toBeNull();

    pending.next();
    pending.complete();
  });

  it('keeps entered text and renders a device error after a failed write', () => {
    renameNode.mockReturnValue(throwError(() => new Error('Name rejected by device')));

    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), '02:7d:4a:91:c3:10'));
    fixture.detectChanges();
    (fixture.nativeElement as HTMLElement).querySelector<HTMLElement>('[data-action="edit-name"]')?.click();
    fixture.detectChanges();

    const input = fixture.nativeElement.querySelector<HTMLElement & {value: string}>('mndw-input');

    input.value = 'Rejected name';

    input.dispatchEvent(new Event('input', {bubbles: true}));
    fixture.nativeElement.querySelector<HTMLElement>('[data-action="save-name"]')?.click();
    fixture.detectChanges();

    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Name rejected by device');
    expect(fixture.nativeElement.querySelector('mndw-input')).not.toBeNull();
    expect((fixture.nativeElement.querySelector('mndw-input') as HTMLElement & {value: string}).value).toBe(
      'Rejected name',
    );
  });

  it('renders one slider for a single-band extender and two for a dual-band extender', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const singleBand = findNodeById(roots(), '02:7d:4a:91:c3:32');
    const dualBand = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput(
      'node',
      singleBand === null ? null : withPower(singleBand, true, {value: 75, available: true}),
    );
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('mndw-slider')).toHaveLength(1);

    const radio24Slider = slider(fixture, 'WifiMaster0');

    expect(radio24Slider.value).toBe(75);

    radio24Slider.value = 82;
    await radio24Slider.updateComplete;
    expect(radio24Slider.getAttribute('aria-valuetext')).toBe('82');
    expect(radio24Slider.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('82');

    fixture.componentRef.setInput(
      'node',
      dualBand === null ? null : withPower(dualBand, true, {value: 75, available: true}),
    );
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelectorAll('mndw-slider')).toHaveLength(2);

    const radio5Slider = slider(fixture, 'WifiMaster1');

    expect(radio5Slider.value).toBe(50);

    radio5Slider.value = 57;
    await radio5Slider.updateComplete;
    expect(radio5Slider.getAttribute('aria-valuetext')).toBe('57');
    expect(radio5Slider.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('57');
  });

  it('keeps both TX sliders, disabled, while polls of a rebooting extender carry no capabilities', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const memory = new DualBandMemory();
    const members = fixtureMwsNodes();
    const hosts = fixtureHosts();
    const mac = '02:7d:4a:91:c3:21';
    const nodeFromPoll = (withCapabilities: boolean): MwsNode => {
      const polled = members.map((member) =>
        member.mac === mac && !withCapabilities
          ? {...member, dualBand: false, capabilities: {}}
          : member
      );
      const node = findNodeById(buildMap(memory.apply(polled), hosts, CONTROLLER), mac);

      if (node === null) {
        throw new Error('expected extender fixture node');
      }

      return withPower(node, true, {value: 75, available: true});
    };
    const sliderCount = (): number => fixture.nativeElement.querySelectorAll('mndw-slider').length;

    fixture.componentRef.setInput('node', nodeFromPoll(true));
    fixture.detectChanges();
    expect(sliderCount()).toBe(2);

    fixture.componentRef.setInput('node', {...nodeFromPoll(false), connectionState: 'rebooting'});
    fixture.detectChanges();
    expect(sliderCount()).toBe(2);
    expect(slider(fixture, 'WifiMaster1').disabled).toBe(true);
    expect((slider(fixture, 'WifiMaster1').parentElement as HTMLElement & {hint: string}).hint).toBe(
      (slider(fixture, 'WifiMaster0').parentElement as HTMLElement & {hint: string}).hint,
    );

    fixture.componentRef.setInput('node', nodeFromPoll(true));
    fixture.detectChanges();
    expect(sliderCount()).toBe(2);
  });

  it('does not render TX-power sliders for the controller', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', findNodeById(roots(), CONTROLLER.mac));
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelectorAll('mndw-slider')).toHaveLength(0);
  });

  it('renders unknown power as enabled Unknown and failed reads as disabled Unavailable', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput(
      'node',
      node === null ? null : withPower(node, true, {value: null, available: true}),
    );
    fixture.detectChanges();

    const unknownSlider = slider(fixture, 'WifiMaster0');

    expect(unknownSlider.value).toBe(100);
    expect(unknownSlider.disabled).toBe(false);
    await unknownSlider.updateComplete;
    expect(unknownSlider.getAttribute('aria-valuetext')).toBe('Unknown');
    expect(unknownSlider.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('Unknown');

    unknownSlider.value = 65;
    await unknownSlider.updateComplete;
    expect(unknownSlider.getAttribute('aria-valuetext')).toBe('65');
    expect(unknownSlider.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('65');

    unknownSlider.value = 100;
    await unknownSlider.updateComplete;
    expect(unknownSlider.getAttribute('aria-valuetext')).toBe('Unknown');
    expect(unknownSlider.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('Unknown');

    fixture.componentRef.setInput(
      'node',
      node === null ? null : withPower(node, true, {value: 75, available: false}),
    );
    fixture.detectChanges();

    const radioSlider = slider(fixture, 'WifiMaster0');

    expect(radioSlider.value).toBe(75);
    expect(radioSlider.disabled).toBe(true);
    await radioSlider.updateComplete;
    expect(radioSlider.getAttribute('aria-valuetext')).toBe('Unavailable');
    expect(radioSlider.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('Unavailable');

    testI18n.setLocale('ru', ruCatalog);
    expect(testI18n.t('drawer.unknown')).toBe('Неизвестно');
  });

  it('renders a known 100 as 100, not Unknown', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput(
      'node',
      node === null ? null : withPower(node, true, {value: 100, available: true}),
    );
    fixture.detectChanges();

    const radioSlider = slider(fixture, 'WifiMaster0');

    await radioSlider.updateComplete;
    expect(radioSlider.getAttribute('aria-valuetext')).toBe('100');
    expect(radioSlider.shadowRoot?.querySelector('[part="output"]')?.textContent?.trim()).toBe('100');
  });

  it('allows a power write when the current value is unknown', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput(
      'node',
      node === null ? null : withPower(node, true, {value: null, available: true}),
    );
    fixture.detectChanges();

    const radioSlider = slider(fixture, 'WifiMaster0');

    radioSlider.value = 65;

    radioSlider.dispatchEvent(new Event('change', {bubbles: true}));

    expect(setPower).toHaveBeenCalledWith(
      '1a2c405a-fabb-11ee-911a-2559b061cca4',
      'WifiMaster0',
      65,
      true,
    );
  });

  it('shows 100 after the user writes 100 while the read is still unknown', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput(
      'node',
      node === null ? null : withPower(node, true, {value: null, available: true}),
    );
    fixture.detectChanges();

    const radioSlider = slider(fixture, 'WifiMaster0');

    radioSlider.value = 65;

    radioSlider.dispatchEvent(new Event('change', {bubbles: true}));
    await vi.waitFor(() => expect(radioSlider.disabled).toBe(false));
    fixture.detectChanges();

    radioSlider.value = 100;

    radioSlider.dispatchEvent(new Event('change', {bubbles: true}));
    expect(setPower).toHaveBeenLastCalledWith('1a2c405a-fabb-11ee-911a-2559b061cca4', 'WifiMaster0', 100, true);
    radioSlider.requestUpdate();
    await radioSlider.updateComplete;
    expect(radioSlider.getAttribute('aria-valuetext')).toBe('100');
  });

  it('disables live controls when persistent session is not live', () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput(
      'node',
      node === null ? null : withPower(node, false, {value: 75, available: true}),
    );
    fixture.detectChanges();

    expect(slider(fixture, 'WifiMaster0').disabled).toBe(true);
  });

  it('sends a persisted write on native change', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput(
      'node',
      node === null ? null : withPower(node, true, {value: 75, available: true}),
    );
    fixture.detectChanges();

    slider(fixture, 'WifiMaster0').value = 65;

    slider(fixture, 'WifiMaster0').dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();
    await Promise.resolve();

    expect(setPower).toHaveBeenCalledWith('1a2c405a-fabb-11ee-911a-2559b061cca4', 'WifiMaster0', 65, true);
  });

  it('disables only changed slider while its write is pending', () => {
    let resolveWrite: ((result: {ok: boolean; steps: never[]}) => void) | undefined;

    setPower.mockReturnValue(
      new Promise((resolve) => {
        resolveWrite = resolve;
      }),
    );

    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput(
      'node',
      node === null ? null : withPower(node, true, {value: 75, available: true}),
    );
    fixture.detectChanges();

    slider(fixture, 'WifiMaster0').value = 65;

    slider(fixture, 'WifiMaster0').dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();

    expect(slider(fixture, 'WifiMaster0').disabled).toBe(true);
    expect(slider(fixture, 'WifiMaster1').disabled).toBe(false);
    resolveWrite?.({ok: true, steps: []});
  });

  it('keeps optimistic power across stale input and reconciles on a later available poll', async () => {
    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    if (node === null) {
      throw new Error('dual-band fixture node missing');
    }

    const initial = withPower(node, true, {value: 75, available: true});

    fixture.componentRef.setInput('node', initial);
    fixture.detectChanges();

    slider(fixture, 'WifiMaster0').value = 65;

    slider(fixture, 'WifiMaster0').dispatchEvent(new Event('change', {bubbles: true}));
    await Promise.resolve();
    fixture.detectChanges();

    fixture.componentRef.setInput('node', initial);
    fixture.detectChanges();
    expect(slider(fixture, 'WifiMaster0').value).toBe(65);

    fixture.componentRef.setInput('node', withPower(node, true, {value: 65, available: true}));
    fixture.detectChanges();
    expect(slider(fixture, 'WifiMaster0').value).toBe(65);

    fixture.componentRef.setInput('node', withPower(node, true, {value: 70, available: true}));
    fixture.detectChanges();
    expect(slider(fixture, 'WifiMaster0').value).toBe(70);
  });

  it('shows device error and restores raw power after a failed write', async () => {
    setPower.mockResolvedValue({ok: false,
      steps: [{step: 'set-power', ok: false,
        status: [{status: 'error', code: '1', ident: 'wifi', message: 'rejected'}]}]});

    const fixture = TestBed.createComponent(NodeDrawerComponent);
    const node = findNodeById(roots(), '02:7d:4a:91:c3:21');

    fixture.componentRef.setInput(
      'node',
      node === null ? null : withPower(node, true, {value: 75, available: true}),
    );
    fixture.detectChanges();

    slider(fixture, 'WifiMaster0').value = 65;

    slider(fixture, 'WifiMaster0').dispatchEvent(new Event('change', {bubbles: true}));
    await Promise.resolve();
    fixture.detectChanges();

    expect(slider(fixture, 'WifiMaster0').value).toBe(75);
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('rejected');
  });
});
