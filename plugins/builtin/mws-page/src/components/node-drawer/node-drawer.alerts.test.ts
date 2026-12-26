import '@angular/compiler';
import {readFileSync} from 'node:fs';
import {type WritableSignal, signal, ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {By} from '@angular/platform-browser';
import {type TestI18n, type TestPluginContext, createTestI18n, createTestPluginContext} from '@mndw/sdk/testing';
import {of} from 'rxjs';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {normalizeMembers} from '../../api/normalize';
import type {MwsWlanNetwork} from '../../api/rci.types';
import {buildMap, findNodeById} from '../../domain/mws/map-builder';
import type {ControllerInfo, MwsNode} from '../../domain/mws/mws.types';
import type {WlanSecurity} from '../../domain/mws/node-alerts';
import {loadFixture} from '../../fixtures/load';
import {fixtureHosts} from '../../test-support/mws-data-test-support';
import {idleNodeHistoryProviders} from '../../test-support/node-history-test-support';
import {LoadThresholdsStore} from '../../services/load-thresholds.store';
import {MwsDataService} from '../../services/mws-data.service';
import {MwsWriteService} from '../../services/mws-write.service';
import {NodeLoadService} from '../../services/node-load.service';
import {type WlanConfigState, WlanConfigStore} from '../../services/wlan-config.store';
import {MWS_RENAME_API, OVERLAY, RCI_MANAGER, TRANSLATOR} from '../../tokens';
import {NodeSettingsComponent} from '../node-settings/node-settings.component';
import drawerTemplate from './node-drawer.component.html?raw';
import {NodeDrawerComponent} from './node-drawer.component';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';

const drawerStyles = readFileSync('src/components/node-drawer/node-drawer.component.scss', 'utf8');
const EXTENDER_MAC = '02:7d:4a:91:c3:21';
const CONTROLLER: ControllerInfo = {
  mac: '02:7d:4a:91:c3:10',
  ip: '192.168.1.1',
  name: 'Router',
  model: 'Hopper (KN-3811)',
  firmware: '5.2 Alpha 1',
  interfaceUptime: 3201,
  isOnline: true,
};

const network = (overrides: Partial<MwsWlanNetwork>): MwsWlanNetwork => ({
  id: 'DEFAULT__',
  ssid: 'Home',
  enabled: true,
  bands: ['0', '1'],
  segment: 'Bridge0',
  encryption: 'wpa3',
  hasPsk: true,
  saeExtKey: false,
  gcmp256: false,
  ...overrides,
});

const security = (...networks: MwsWlanNetwork[]): WlanSecurity => ({networks, radiusSegments: new Set()});

function roots(): MwsNode[] {
  return buildMap(
    normalizeMembers(loadFixture('show-mws-member.json')),
    fixtureHosts(),
    CONTROLLER,
  );
}

function extender(overrides: Partial<MwsNode> = {}): MwsNode {
  const found = findNodeById(roots(), EXTENDER_MAC);

  if (found === null) {
    throw new Error('expected the extender fixture node');
  }

  return {...found, ...overrides};
}

describe('NodeDrawerComponent alerts', () => {
  let securitySignal: WritableSignal<WlanSecurity | null>;
  let stateSignal: WritableSignal<WlanConfigState>;
  let refresh: ReturnType<typeof vi.fn>;
  let testI18n: TestI18n;
  let pluginContext: TestPluginContext | undefined;

  beforeEach(async () => {
    TestBed.resetTestingModule();

    securitySignal = signal<WlanSecurity | null>(null);
    stateSignal = signal<WlanConfigState>('ready');
    refresh = vi.fn();
    testI18n = createTestI18n(enCatalog);
    pluginContext = createTestPluginContext({
      device: {
        rci: {
          queue: vi.fn(() =>
            of([{}, {}, {Bridge0: {iseg: {}}}, {Bridge0: {id: 'Bridge0', type: 'Bridge', description: 'Home'}}])
          ) as never,
        },
      },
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
          useValue: {renameNode: vi.fn(), getAuthUrl: vi.fn()},
        },
        {
          provide: MwsDataService,
          useValue: {
            refreshNow: vi.fn(),
            freshnessNow: () => 10_000,
            extraFeaturesAvailability: signal('active'),
            roots: signal([]),
          },
        },
        ...idleNodeHistoryProviders(),
        {
          provide: NodeLoadService,
          useValue: {forNode: vi.fn()},
        },
        {
          provide: LoadThresholdsStore,
          useValue: {settings: signal({threshold: 70, intervalMinutes: 3}).asReadonly()},
        },
        {
          provide: MwsWriteService,
          useValue: {setPower: vi.fn(), setName: vi.fn()},
        },
        {
          provide: WlanConfigStore,
          useValue: {security: securitySignal, state: stateSignal, refresh},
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

  function open(node: MwsNode): ReturnType<typeof TestBed.createComponent<NodeDrawerComponent>> {
    const fixture = TestBed.createComponent(NodeDrawerComponent);

    fixture.componentRef.setInput('node', node);
    fixture.detectChanges();

    return fixture;
  }

  const section = (fixture: {nativeElement: HTMLElement}): HTMLElement | null =>
    fixture.nativeElement.querySelector<HTMLElement>('[data-testid="alerts"]');
  const items = (fixture: {nativeElement: HTMLElement}): string[] =>
    [...fixture.nativeElement.querySelectorAll('[data-testid="alerts"] .alert-item')]
      .map((item) => item.textContent?.trim() ?? '');

  it('has no Alerts section when the node has no alerts', () => {
    securitySignal.set(security(network({})));

    expect(section(open(extender({capabilities: {wpa3: true}})))).toBeNull();
  });

  it('has no Alerts section for the controller, whatever its data says', () => {
    securitySignal.set(security(network({})));

    const controller = findNodeById(roots(), CONTROLLER.mac);

    if (controller === null) {
      throw new Error('expected the controller node');
    }

    expect(section(open({...controller, deviceErrors: ['boom'], capabilities: {wpa3: false}}))).toBeNull();
  });

  it('names the section by its heading, not by a second copy of the text', () => {
    const alerts = section(open(extender({deleted: true})));
    const heading = alerts?.querySelector('h4');

    expect(alerts?.hasAttribute('aria-label')).toBe(false);
    expect(alerts?.getAttribute('aria-labelledby')).toBe(heading?.id);
    expect(heading?.id).not.toBe('');
  });

  it('lists every alert in full, with the native text of each kind', () => {
    securitySignal.set(security(network({encryption: 'wpa3', gcmp256: true})));

    const fixture = open(extender({capabilities: {wpa3: false, gcmp256: false}, deleted: true}));

    expect(section(fixture)?.querySelector('h4')?.textContent).toBe('Alerts');
    expect(items(fixture)).toEqual([
      'Controller uses WPA3 network protection, which this extender does not support.',
      'Controller uses AES-GCM-256 for network protection, which this extender does not support.',
      'Being removed from the Wi-Fi System',
    ]);
  });

  it('shows a device error as the device wrote it', () => {
    const fixture = open(extender({deviceErrors: ['Радио 5 ГГц: ошибка прошивки 0x2f.']}));

    expect(items(fixture)).toEqual(['Радио 5 ГГц: ошибка прошивки 0x2f.']);
  });

  it.each([[''], ['   ']])('shows a generic text for a device error without a message (%j)', (message) => {
    const fixture = open(extender({deviceErrors: [message]}));

    expect(items(fixture)).toEqual(['The device reported an error.']);
  });

  it('says in Russian too that the device reported an error', () => {
    TestBed.overrideProvider(TRANSLATOR, {useValue: createTestI18n(ruCatalog)});

    const fixture = open(extender({deviceErrors: ['']}));

    expect(items(fixture)).toEqual(['Устройство сообщило об ошибке.']);
  });

  it('sits above the tabs, outside the scrolling part, so every tab shows it', () => {
    const fixture = open(extender({deleted: true}));
    const alerts = section(fixture);
    const scroll = fixture.nativeElement.querySelector('.drawer-scroll');

    expect(alerts).not.toBeNull();
    expect(scroll?.contains(alerts)).toBe(false);
    expect(alerts?.compareDocumentPosition(scroll as Node) ?? 0).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(fixture.nativeElement.querySelector('.identity')?.compareDocumentPosition(alerts as Node)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  describe('when the Wi-Fi networks could not be read', () => {
    beforeEach(() => {
      stateSignal.set('unknown');
    });

    it('shows the quiet line under the alerts that are known', () => {
      const fixture = open(extender({deviceErrors: ['boom'], capabilities: {wpa3: false}}));

      expect(items(fixture)).toEqual(['boom']);
      expect(fixture.nativeElement.querySelector('[data-testid="alerts-unknown"]')?.textContent?.trim()).toBe(
        'Could not check Wi-Fi security support.',
      );
    });

    it('shows no section when there is nothing else to say', () => {
      expect(section(open(extender()))).toBeNull();
    });

    it('does not show the line while the networks are still loading', () => {
      stateSignal.set('loading');

      const fixture = open(extender({deviceErrors: ['boom']}));

      expect(fixture.nativeElement.querySelector('[data-testid="alerts-unknown"]')).toBeNull();
    });

    it('does not show the line once the networks are known', () => {
      stateSignal.set('ready');
      securitySignal.set(security(network({})));

      const fixture = open(extender({deviceErrors: ['boom']}));

      expect(fixture.nativeElement.querySelector('[data-testid="alerts-unknown"]')).toBeNull();
    });
  });

  it('adds the Wi-Fi security alerts when the networks arrive', () => {
    const fixture = open(extender({capabilities: {wpa3: false}}));

    expect(section(fixture)).toBeNull();

    securitySignal.set(security(network({encryption: 'wpa3'})));
    fixture.detectChanges();

    expect(items(fixture)).toEqual([
      'Controller uses WPA3 network protection, which this extender does not support.',
    ]);
  });

  describe('Internet badge', () => {
    const badge = (fixture: {nativeElement: HTMLElement}): HTMLElement | null =>
      fixture.nativeElement.querySelector<HTMLElement>('.identity-heading .internet-badge');

    it('is next to the name of a node with a modem, with its explanation as a tooltip', () => {
      const fixture = open(extender({hasModem: true}));

      expect(badge(fixture)?.textContent).toBe('Internet');
      expect(badge(fixture)?.getAttribute('title')).toBe(
        'This node provides a mobile broadband Internet connection for the Wi-Fi System',
      );
    });

    it('is not shown without a modem', () => {
      expect(badge(open(extender({hasModem: false})))).toBeNull();
    });
  });

  it('asks the store to read the networks again after the extender saved settings', () => {
    const fixture = open(extender());
    const settings = fixture.debugElement.query(By.directive(NodeSettingsComponent));

    expect(refresh).not.toHaveBeenCalled();

    (settings.componentInstance as NodeSettingsComponent).saved.emit();

    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
