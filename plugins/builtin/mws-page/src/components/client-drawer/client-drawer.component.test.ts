import '@angular/compiler';
import {signal, ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {type TestI18n, createTestI18n} from '@mndw/sdk/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {MNDW_FIELD_TAG, MNDW_SELECT_TAG, MndwField, MndwSelect} from '@mndw/ui';
import type {PluginRciManager} from '@mndw/sdk';
import type {MwsWlanNetwork} from '../../api/rci.types';
import type {ClientDetails} from '../../client-details-source';
import type {MwsClient, MwsNode} from '../../domain/mws/mws.types';
import {MwsDataService} from '../../services/mws-data.service';
import {ClientZonesStore} from '../../services/client-zones.store';
import {type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {WlanConfigStore} from '../../services/wlan-config.store';
import {OVERLAY, RCI_MANAGER, TRANSLATOR} from '../../tokens';
import template from './client-drawer.component.html?raw';
import styles from './client-drawer.component.scss?raw';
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

let testI18n: TestI18n;
let query: ReturnType<typeof vi.fn>;
let setClientSettings: ReturnType<typeof vi.fn>;
let refreshNow: ReturnType<typeof vi.fn>;
let refreshClientZones: ReturnType<typeof vi.fn>;
let confirm: ReturnType<typeof vi.fn>;
let roots: ReturnType<typeof signal<MwsNode[]>>;
let networks: ReturnType<typeof signal<{networks: MwsWlanNetwork[]}>>;

const CONTROLLER_CID = '11111111-aaaa-4bbb-8ccc-0000000000c0';
const EXTENDER_CID = '11111111-aaaa-4bbb-8ccc-000000000001';
const STALE_CID = '11111111-aaaa-4bbb-8ccc-000000000099';
const MAC = '02:7d:4a:91:c3:43';
const OTHER_MAC = '02:7d:4a:91:c3:44';

const okResult = (): MwsWriteResult => ({ok: true, steps: []});

function makeDetails(
  connected: boolean,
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
    ...nodeOverrides,
  };

  return {client, node, connected};
}

function makeController(): MwsNode {
  return {
    id: 'controller',
    cid: null,
    name: 'Controller',
    model: null,
    ip: '192.168.1.1',
    mac: '02:7d:4a:91:c3:01',
    isController: true,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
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
  };
}

function defaultAnswers(): Record<string, unknown> {
  return {
    'show.sc.ip.dhcp.host': {host: [{mac: MAC, ip: '192.168.1.100'}]},
    'show.interface': {
      interface: [
        {id: 'Bridge0', type: 'Bridge', description: 'Home', address: '192.168.1.1', mask: '255.255.255.0'},
        {id: 'Bridge1', type: 'Bridge', description: 'Guest', address: '192.168.20.1', mask: '255.255.255.0'},
      ],
    },
    'show.sc.mws.zone': [],
    'show.sc.interface': {},
    'show.identification': {cid: CONTROLLER_CID},
  };
}

function queryAnswers(paths: readonly {path: string}[], answers = defaultAnswers()): unknown[] {
  return paths.map(({path}) => answers[path]);
}

function setClientNetworks(segments: string[], singleBandSegments: string[] = []): void {
  networks.set({
    networks: segments.map((segment, index) => ({
      id: `wifi-${index}`,
      ssid: `Wi-Fi ${index}`,
      enabled: true,
      bands: singleBandSegments.includes(segment) ? ['1'] : ['0', '1'],
      segment,
      encryption: 'wpa2',
      hasPsk: true,
      saeExtKey: false,
      gcmp256: false,
    })),
  });
}

describe('ClientDrawerComponent', () => {
  beforeEach(async () => {
    TestBed.resetTestingModule();

    query = vi.fn((paths: readonly {path: string}[]) => Promise.resolve(queryAnswers(paths)));
    setClientSettings = vi.fn(() => Promise.resolve(okResult()));
    refreshNow = vi.fn();
    refreshClientZones = vi.fn();
    confirm = vi.fn(() => Promise.resolve(true));
    roots = signal<MwsNode[]>([]);
    networks = signal({networks: []});

    setClientNetworks(['Bridge0']);

    testI18n = createTestI18n(enCatalog);

    await resolveComponentResources((url: string) => {
      if (url.endsWith('client-drawer.component.html')) {
        return Promise.resolve(template);
      }

      if (url.endsWith('client-drawer.component.scss')) {
        return Promise.resolve(styles);
      }

      if (url.endsWith('client-limits.component.html')) {
        return Promise.resolve(limitsTemplate);
      }

      if (url.endsWith('client-limits.component.scss')) {
        return Promise.resolve(limitsStyles);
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
        {provide: ClientZonesStore, useValue: {refresh: refreshClientZones}},
        {provide: MwsDataService, useValue: {refreshNow, roots}},
        {provide: WlanConfigStore, useValue: {security: networks}},
      ],
    }).compileComponents();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function render(
    connected = true,
    clientOverrides: Partial<MwsClient> = {},
    nodeOverrides: Partial<MwsNode> = {},
    extraNodes: MwsNode[] = [],
  ): Promise<ReturnType<typeof TestBed.createComponent<ClientDrawerComponent>>> {
    const fixture = TestBed.createComponent(ClientDrawerComponent);
    const details = makeDetails(connected, clientOverrides, nodeOverrides);

    roots.set([makeController(), details.node, ...extraNodes]);

    fixture.componentRef.setInput('details', details);
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    return fixture;
  }

  function setNodeChecked(
    fixture: Awaited<ReturnType<typeof render>>,
    cid: string,
    checked: boolean,
  ): void {
    const checkbox = fixture.nativeElement.querySelector(`[data-node-cid="${cid}"]`) as HTMLElement & {
      checked: boolean;
    };

    checkbox.checked = checked;

    checkbox.dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();
  }

  function setBandValue(
    fixture: Awaited<ReturnType<typeof render>>,
    segment: string,
    value: string,
  ): void {
    const select = fixture.nativeElement.querySelector(`[data-band-segment="${segment}"]`) as HTMLElement & {
      value: string;
    };

    select.value = value;

    select.dispatchEvent(new Event('change', {bubbles: true}));
    fixture.detectChanges();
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
      {path: 'show.sc.mws.zone'},
      {path: 'show.sc.interface'},
      {path: 'show.identification'},
    ]);
    expect(element.querySelectorAll('[data-node-cid]')).toHaveLength(2);
    expect(
      [...element.querySelectorAll('[data-node-cid]')].filter((node) =>
        (node as HTMLElement & {checked: boolean}).checked
      ),
    )
      .toHaveLength(2);
    expect(element.querySelector('[data-node-cid="11111111-aaaa-4bbb-8ccc-000000000001"]')?.textContent)
      .toContain('connected now');
  });

  it('hides limits when the controller is the only available node', async () => {
    const fixture = await render(true, {}, {deleted: true});

    expect(fixture.nativeElement.querySelector('[data-client-limits]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-band-segment]')).toBeNull();
  });

  it('hides limits without a controller cid and saves name only', async () => {
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(paths, {...defaultAnswers(), 'show.identification': {}}))
    );

    const thirdNode = makeDetails(true, {mac: OTHER_MAC}, {cid: '11111111-aaaa-4bbb-8ccc-000000000002'}).node;
    const fixture = await render(true, {}, {}, [thirdNode]);

    expect(fixture.nativeElement.querySelector('[data-client-limits]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-node-cid]')).toBeNull();

    setInputValue(fixture, 'name', 'Phone Anna 2');
    await fixture.componentInstance.saveSettings();

    expect(setClientSettings).toHaveBeenCalledWith(MAC, {name: 'Phone Anna 2'});
  });

  it('requires one chosen node and keeps all nodes selected when no zone entries exist', async () => {
    const fixture = await render();
    const save = fixture.nativeElement.querySelector('mndw-button[data-action="save-settings"]') as HTMLElement & {
      disabled: boolean;
    };

    expect([...fixture.nativeElement.querySelectorAll('[data-node-cid]')]
      .every((node) => (node as HTMLElement & {checked: boolean}).checked)).toBe(true);

    setNodeChecked(fixture, CONTROLLER_CID, false);
    setNodeChecked(fixture, EXTENDER_CID, false);

    expect(fixture.nativeElement.querySelector('[data-client-limits="none-selected"]')?.textContent)
      .toContain('Choose at least one node.');
    expect(save.disabled).toBe(true);

    (fixture.nativeElement.querySelector('[data-action="allow-all-nodes"]') as HTMLElement).click();
    fixture.detectChanges();

    expect([...fixture.nativeElement.querySelectorAll('[data-node-cid]')]
      .every((node) => (node as HTMLElement & {checked: boolean}).checked)).toBe(true);
  });

  it('shows offline and connected-now node chips and the wired-client note', async () => {
    const fixture = await render(false, {connection: 'wired'}, {isOnline: false});
    const text = fixture.nativeElement.textContent as string;

    expect(text).toContain('offline');
    expect(fixture.nativeElement.querySelector('[data-chip="current"]')).toBeNull();
    expect(text).toContain('Applies when the client connects over Wi-Fi.');
  });

  it('shows an unreported connection as a dash, without the wired-client note', async () => {
    const fixture = await render(true, {connection: 'unknown'});
    const text = fixture.nativeElement.textContent as string;

    const linkValue = ([...fixture.nativeElement.querySelectorAll('.detail-pair')] as HTMLElement[])
      .find((pair) => pair.querySelector('dt')?.textContent?.trim() === 'Link')
      ?.querySelector('dd')?.textContent?.trim();

    expect(linkValue).toBe('—');
    expect(text).not.toContain('Wireless');
    expect(text).not.toContain('Applies when the client connects over Wi-Fi.');
  });

  it('updates the offline chip when live topology changes while the drawer stays open', async () => {
    const fixture = await render();
    const onlineNode = makeDetails(true).node;

    expect(fixture.nativeElement.querySelector(`[data-node-cid="${EXTENDER_CID}"]`)?.textContent)
      .not.toContain('offline');

    roots.set([makeController(), {...onlineNode, isOnline: false}]);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector(`[data-node-cid="${EXTENDER_CID}"]`)?.textContent)
      .toContain('offline');

    roots.set([makeController(), onlineNode]);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector(`[data-node-cid="${EXTENDER_CID}"]`)?.textContent)
      .not.toContain('offline');
  });

  it('shows band choices only for dual-band segments and labels multiple segments', async () => {
    setClientNetworks(['Bridge0', 'Bridge1']);

    const fixture = await render();
    const selects = [...fixture.nativeElement.querySelectorAll('[data-band-segment]')] as Array<HTMLElement & {
      getAttribute(name: string): string | null;
    }>;
    const fields = [...fixture.nativeElement.querySelectorAll('.client-limit-bands mndw-field')] as MndwField[];

    await Promise.all(fields.map((field) => field.updateComplete));

    expect(selects).toHaveLength(2);

    const section = fixture.nativeElement.querySelector('.client-limits') as HTMLElement;
    const groups = [...fixture.nativeElement.querySelectorAll('.client-limit-group[role="group"]')];

    expect(section.getAttribute('aria-label')).toContain('Wi-Fi System nodes open for connection');
    expect(section.getAttribute('aria-label')).toContain('Wi-Fi bands open for connection');
    expect(groups).toHaveLength(2);
    expect(groups.every((group) => {
      const heading = group.querySelector('h5');
      const hint = group.querySelector('.client-limits-hint');

      return group.getAttribute('aria-labelledby') === heading?.id
        && group.getAttribute('aria-describedby') === hint?.id;
    })).toBe(true);
    expect(
      [...fixture.nativeElement.querySelectorAll('.client-limit-bands .mndw-field__label')]
        .filter((label) => !(label as HTMLLabelElement).hidden)
        .map((label) => label.firstChild?.textContent?.trim()),
    ).toEqual(['Segment Home', 'Segment Guest']);
    expect(selects.every((select, index) => {
      const label = fields[index]?.querySelector('.mndw-field__label');

      return select.getAttribute('aria-label') === null && label?.getAttribute('for') === select.id;
    })).toBe(true);

    setClientNetworks(['Bridge0', 'Bridge1'], ['Bridge1']);
    fixture.detectChanges();
    await Promise.all(
      [...fixture.nativeElement.querySelectorAll('.client-limit-bands mndw-field')]
        .map((field) => (field as MndwField).updateComplete),
    );

    expect(fixture.nativeElement.querySelectorAll('[data-band-segment]')).toHaveLength(1);
    expect(
      [...fixture.nativeElement.querySelectorAll('.client-limit-bands .mndw-field__label')]
        .filter((label) => !(label as HTMLLabelElement).hidden),
    ).toHaveLength(0);

    setClientNetworks(['Bridge0']);
    fixture.detectChanges();
    await Promise.all(
      [...fixture.nativeElement.querySelectorAll('.client-limit-bands mndw-field')]
        .map((field) => (field as MndwField).updateComplete),
    );

    expect(fixture.nativeElement.querySelector('[data-band-segment="Bridge0"]')?.getAttribute('aria-label'))
      .toBe('Wi-Fi bands open for connection');
  });

  it('keeps an unsupported band read-only and excludes it from save changes', async () => {
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.interface': {Bridge0: {mac: {band: {mac: MAC, band: '2'}}}},
        },
      ))
    );

    const fixture = await render();
    const select = fixture.nativeElement.querySelector('[data-band-segment="Bridge0"]') as HTMLElement & {
      value: string;
      disabled: boolean;
    };

    expect(select.value).toBe('other');
    expect(select.disabled).toBe(true);
    expect(fixture.nativeElement.textContent).toContain('Other');

    setInputValue(fixture, 'name', 'Phone Anna 2');
    await fixture.componentInstance.saveSettings();

    expect(setClientSettings).toHaveBeenCalledWith(MAC, {name: 'Phone Anna 2'});
  });

  it('keeps stale entries visible, requires a live node choice, and sends the stale delete with the choice', async () => {
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.mws.zone': [{mac: MAC, cid: STALE_CID}],
        },
      ))
    );
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.mws.zone': [{mac: MAC, cid: EXTENDER_CID}],
        },
      ))
    );

    const fixture = await render();

    expect(fixture.nativeElement.querySelector('[data-client-limits="stale"]')?.textContent)
      .toContain('Also allowed on a node that is no longer in the Wi-Fi System');
    expect(fixture.nativeElement.querySelector('[data-client-limits="none-selected"]')).not.toBeNull();

    setNodeChecked(fixture, EXTENDER_CID, true);
    await fixture.componentInstance.saveSettings();

    expect(setClientSettings).toHaveBeenCalledWith(
      MAC,
      {
        registered: true,
        zone: {stored: [STALE_CID], chosen: [EXTENDER_CID], nodes: [CONTROLLER_CID, EXTENDER_CID]},
      },
    );
  });

  it('saves bands and node limits together, and confirms only when the current node is unchecked', async () => {
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.interface': {Bridge0: {mac: {band: {mac: MAC, band: '0'}}}},
        },
      ))
    );
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.mws.zone': [{mac: MAC, cid: CONTROLLER_CID}],
          'show.sc.interface': {Bridge0: {mac: {band: {mac: MAC, band: '1'}}}},
        },
      ))
    );

    const fixture = await render();

    setNodeChecked(fixture, EXTENDER_CID, false);
    setBandValue(fixture, 'Bridge0', '1');
    await fixture.componentInstance.saveSettings();

    expect(confirm).toHaveBeenCalledWith({
      title: 'Save the Wi-Fi limits?',
      message: 'The client will disconnect from Buddy 6 kitchen and reconnect to one of the chosen nodes.',
      confirmLabel: 'Save anyway',
      cancelLabel: 'Cancel',
    });
    expect(setClientSettings).toHaveBeenCalledWith(
      MAC,
      {
        registered: true,
        zone: {stored: [], chosen: [CONTROLLER_CID], nodes: [CONTROLLER_CID, EXTENDER_CID]},
        bands: [{segment: 'Bridge0', previous: '0', next: '1'}],
      },
    );
  });

  it('sends nothing when the current-node confirmation is canceled', async () => {
    confirm.mockResolvedValueOnce(false);

    const fixture = await render();

    setNodeChecked(fixture, EXTENDER_CID, false);
    await fixture.componentInstance.saveSettings();

    expect(confirm).toHaveBeenCalledOnce();
    expect(setClientSettings).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledOnce();
  });

  it('does not confirm when a wired client unchecks its current node', async () => {
    const fixture = await render(true, {connection: 'wired'});

    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.mws.zone': [{mac: MAC, cid: CONTROLLER_CID}],
        },
      ))
    );

    setNodeChecked(fixture, EXTENDER_CID, false);
    await fixture.componentInstance.saveSettings();

    expect(confirm).not.toHaveBeenCalled();
    expect(setClientSettings).toHaveBeenCalledWith(
      MAC,
      {
        registered: true,
        zone: {stored: [], chosen: [CONTROLLER_CID], nodes: [CONTROLLER_CID, EXTENDER_CID]},
      },
    );
  });

  it('keeps name and fixed IP editable when Wi-Fi limits fail to load', async () => {
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.interface': 'not-an-interface-map',
        },
      ))
    );

    const fixture = await render();

    expect(fixture.nativeElement.querySelector('[data-client-limits="error"]')?.textContent)
      .toContain('Could not load the Wi-Fi limits.');
    expect(fixture.nativeElement.querySelector('[data-field="name"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-field="static-ip"]')).not.toBeNull();

    setInputValue(fixture, 'static-ip', '192.168.1.40');
    await fixture.componentInstance.saveSettings();

    expect(setClientSettings).toHaveBeenCalledWith(MAC, {staticIp: '192.168.1.40'});
  });

  it('retries only limits and preserves name and fixed-IP drafts', async () => {
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.interface': 'not-an-interface-map',
        },
      ))
    );

    const fixture = await render();

    setInputValue(fixture, 'name', 'Phone Anna draft');
    setInputValue(fixture, 'static-ip', '192.168.1.40');
    query.mockImplementationOnce((paths: readonly {path: string}[]) => Promise.resolve(queryAnswers(paths)));

    (fixture.nativeElement.querySelector('[data-action="retry-client-limits"]') as HTMLElement).click();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[0]).toEqual([
      {path: 'show.sc.mws.zone'},
      {path: 'show.sc.interface'},
      {path: 'show.identification'},
    ]);
    expect((fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string}).value)
      .toBe('Phone Anna draft');
    expect((fixture.nativeElement.querySelector('[data-field="static-ip"]') as HTMLElement & {value: string}).value)
      .toBe('192.168.1.40');
    expect(fixture.nativeElement.querySelector('[data-client-limits="error"]')).toBeNull();
  });

  it('keeps the failed limits section and focus while Retry reads', async () => {
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.interface': 'not-an-interface-map',
        },
      ))
    );

    const fixture = await render();
    let resolveRetry: (answers: unknown[]) => void = () => undefined;

    query.mockImplementationOnce(() =>
      new Promise((resolve) => {
        resolveRetry = resolve;
      })
    );

    (fixture.nativeElement.querySelector('[data-action="retry-client-limits"]') as HTMLElement).click();
    fixture.detectChanges();
    await Promise.resolve();
    fixture.detectChanges();

    const retry = fixture.nativeElement.querySelector('[data-action="retry-client-limits"]') as HTMLElement & {
      disabled: boolean;
    };
    const loading = fixture.nativeElement.querySelector('[data-client-limits="loading"]') as HTMLElement;

    expect(fixture.nativeElement.querySelector('.client-limits')).not.toBeNull();
    expect(retry.disabled).toBe(true);
    expect(loading.textContent).toContain('Loading current settings');
    expect(document.activeElement).toBe(loading);

    resolveRetry(queryAnswers([
      {path: 'show.sc.mws.zone'},
      {path: 'show.sc.interface'},
      {path: 'show.identification'},
    ]));
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-client-limits="loading"]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-node-cid]')).not.toBeNull();
  });

  it('names the limits section without bands when no band controls show', async () => {
    setClientNetworks([]);

    const fixture = await render();
    const section = fixture.nativeElement.querySelector('.client-limits') as HTMLElement;

    expect(fixture.nativeElement.querySelector('[data-band-segment]')).toBeNull();
    expect(section.getAttribute('aria-label')).toBe('Wi-Fi System nodes open for connection');
    expect(section.getAttribute('aria-label')).not.toContain('bands');
  });

  it('uses the post-save fixed IP reported by the device as the new baseline', async () => {
    const fixture = await render();

    setInputValue(fixture, 'static-ip', '192.168.1.40');
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.ip.dhcp.host': {host: [{mac: MAC, ip: '192.168.1.200'}]},
        },
      ))
    );

    await fixture.componentInstance.saveSettings();
    fixture.detectChanges();

    expect(setClientSettings).toHaveBeenCalledWith(MAC, {staticIp: '192.168.1.40'});
    expect((fixture.nativeElement.querySelector('[data-field="static-ip"]') as HTMLElement & {value: string}).value)
      .toBe('192.168.1.200');
    expect(query.mock.calls[1]?.[0]).toEqual([
      {path: 'show.sc.ip.dhcp.host'},
      {path: 'show.interface'},
      {path: 'show.sc.mws.zone'},
      {path: 'show.sc.interface'},
      {path: 'show.identification'},
    ]);

    setInputValue(fixture, 'static-ip', '192.168.1.40');
    (fixture.nativeElement.querySelector('[data-action="cancel-settings"]') as HTMLElement).click();
    fixture.detectChanges();

    expect((fixture.nativeElement.querySelector('[data-field="static-ip"]') as HTMLElement & {value: string}).value)
      .toBe('192.168.1.200');
  });

  it('re-reads limits and retries once after two seconds when the first read is stale', async () => {
    query.mockImplementationOnce((paths: readonly {path: string}[]) => Promise.resolve(queryAnswers(paths)));
    query.mockImplementationOnce((paths: readonly {path: string}[]) => Promise.resolve(queryAnswers(paths)));
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.mws.zone': [{mac: MAC, cid: EXTENDER_CID}],
        },
      ))
    );

    const fixture = await render();

    setNodeChecked(fixture, CONTROLLER_CID, false);
    vi.useFakeTimers();

    const save = fixture.componentInstance.saveSettings();

    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();
    expect(query).toHaveBeenCalledTimes(2);
    expect(fixture.nativeElement.querySelector('.client-limits')).not.toBeNull();
    expect(
      (fixture.nativeElement.querySelector(`[data-node-cid="${EXTENDER_CID}"]`) as HTMLElement & {
        disabled: boolean;
      }).disabled,
    ).toBe(true);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(query).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    await save;
    fixture.detectChanges();

    expect(query).toHaveBeenCalledTimes(3);
    expect(fixture.nativeElement.querySelector('[data-save-success]')).not.toBeNull();
  });

  it('shows partial failure after name and stale-delete failures without warning for a subset', async () => {
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.mws.zone': [{mac: MAC, cid: STALE_CID}],
        },
      ))
    );
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.mws.zone': [{mac: MAC, cid: STALE_CID}],
        },
      ))
    );
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.mws.zone': [{mac: MAC, cid: STALE_CID}],
        },
      ))
    );
    setClientSettings.mockResolvedValueOnce({
      ok: false,
      steps: [
        {
          step: 'set-name',
          ok: false,
          status: [{status: 'error', code: '4', ident: 'MwsClient', message: 'name failed'}],
        },
        {
          step: `zone-add-${CONTROLLER_CID}`,
          ok: true,
          status: [],
        },
        {
          step: `zone-delete-${STALE_CID}`,
          ok: false,
          status: [{status: 'error', code: '4', ident: 'MwsZone', message: 'failed'}],
        },
      ],
    });

    const fixture = await render();

    setInputValue(fixture, 'name', 'Phone Anna 2');
    setNodeChecked(fixture, CONTROLLER_CID, true);
    vi.useFakeTimers();

    const save = fixture.componentInstance.saveSettings();

    await vi.advanceTimersByTimeAsync(2_000);
    await save;
    fixture.detectChanges();

    expect(query).toHaveBeenCalledTimes(3);
    expect(fixture.nativeElement.querySelector('[data-save-error]')?.textContent)
      .toContain('Some settings could not be saved.');
    expect(fixture.nativeElement.querySelector('[data-save-warning]')).toBeNull();

    (fixture.nativeElement.querySelector('[data-action="cancel-settings"]') as HTMLElement).click();
    fixture.detectChanges();

    expect((fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string}).value)
      .toBe('Phone Anna');
  });

  it('does not show a stale reconciliation error after switching clients during the delay', async () => {
    const fixture = await render();

    query.mockImplementationOnce((paths: readonly {path: string}[]) => Promise.resolve(queryAnswers(paths)));
    setNodeChecked(fixture, CONTROLLER_CID, false);
    vi.useFakeTimers();

    const save = fixture.componentInstance.saveSettings();

    await Promise.resolve();
    await Promise.resolve();
    expect(query).toHaveBeenCalledTimes(2);

    const nextDetails = makeDetails(true, {mac: OTHER_MAC, name: 'Other client'});

    roots.set([makeController(), nextDetails.node]);
    fixture.componentRef.setInput('details', nextDetails);
    fixture.detectChanges();
    await Promise.resolve();
    await Promise.resolve();
    fixture.detectChanges();

    await vi.advanceTimersByTimeAsync(2_000);
    await save;
    fixture.detectChanges();

    expect(query).toHaveBeenCalledTimes(3);
    expect((fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string}).value)
      .toBe('Other client');
    expect(fixture.nativeElement.querySelector('[data-save-error]')).toBeNull();
  });

  it('treats a stale-delete-only failure as saved and warns when every node is chosen', async () => {
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.mws.zone': [{mac: MAC, cid: STALE_CID}],
        },
      ))
    );
    query.mockImplementationOnce((paths: readonly {path: string}[]) =>
      Promise.resolve(queryAnswers(
        paths,
        {
          ...defaultAnswers(),
          'show.sc.mws.zone': [
            {mac: MAC, cid: STALE_CID},
            {mac: MAC, cid: CONTROLLER_CID},
            {mac: MAC, cid: EXTENDER_CID},
          ],
        },
      ))
    );
    setClientSettings.mockResolvedValueOnce({
      ok: false,
      steps: [
        {
          step: 'set-name',
          ok: true,
          status: [],
        },
        {
          step: `zone-add-${CONTROLLER_CID}`,
          ok: true,
          status: [],
        },
        {
          step: `zone-add-${EXTENDER_CID}`,
          ok: true,
          status: [],
        },
        {
          step: `zone-delete-${STALE_CID}`,
          ok: false,
          status: [{status: 'error', code: '4', ident: 'MwsZone', message: 'failed'}],
        },
      ],
    });

    const fixture = await render();

    setInputValue(fixture, 'name', 'Phone Anna 2');
    setNodeChecked(fixture, CONTROLLER_CID, true);
    setNodeChecked(fixture, EXTENDER_CID, true);
    await fixture.componentInstance.saveSettings();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-save-error]')).toBeNull();
    expect(fixture.nativeElement.querySelector('[data-save-success]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-save-warning]')?.textContent)
      .toContain('The client may end up allowed nowhere.');

    (fixture.nativeElement.querySelector('[data-action="cancel-settings"]') as HTMLElement).click();
    fixture.detectChanges();

    expect((fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string}).value)
      .toBe('Phone Anna 2');
  });

  it('starts an unregistered client name field empty and saves a typed hostname as a registration', async () => {
    const fixture = await render(true, {registered: false, name: 'phone-hostname'});
    const nameInput = fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string};

    expect(nameInput.value).toBe('');
    expect(fixture.nativeElement.textContent).toContain('Give the client a name to set Wi-Fi limits.');
    expect(query.mock.calls[0]?.[0]).toEqual([
      {path: 'show.sc.ip.dhcp.host'},
      {path: 'show.interface'},
    ]);

    fixture.componentRef.setInput('details', makeDetails(true, {registered: false, name: 'phone-hostname'}));
    fixture.detectChanges();
    await Promise.resolve();
    fixture.detectChanges();

    setInputValue(fixture, 'name', 'phone-hostname');
    await fixture.componentInstance.saveSettings();
    fixture.detectChanges();

    expect(setClientSettings).toHaveBeenCalledWith('02:7d:4a:91:c3:43', {name: 'phone-hostname'});
    expect((fixture.nativeElement.querySelector('[data-field="name"]') as HTMLElement & {value: string}).value)
      .toBe('phone-hostname');
    expect(fixture.nativeElement.querySelector('[data-save-success]')).not.toBeNull();
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('refreshes client zones once after an accepted save', async () => {
    const fixture = await render();

    setInputValue(fixture, 'name', 'Phone Anna 2');
    await fixture.componentInstance.saveSettings();

    expect(refreshClientZones).toHaveBeenCalledOnce();
  });

  it('does not refresh client zones when the write fails', async () => {
    setClientSettings.mockResolvedValueOnce({
      ok: false,
      steps: [{
        step: 'set-name',
        ok: false,
        status: [{status: 'error', code: '4', ident: 'MwsClient', message: 'name failed'}],
      }],
    });

    const fixture = await render();

    setInputValue(fixture, 'name', 'Phone Anna 2');
    await fixture.componentInstance.saveSettings();
    fixture.detectChanges();

    expect(refreshClientZones).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('[data-save-error]')).not.toBeNull();
  });

  it('shows Saved and the limits load error when the post-save settings read fails', async () => {
    const fixture = await render();

    query.mockRejectedValueOnce(new Error('device read failed'));
    setInputValue(fixture, 'name', 'Phone Anna 2');
    await fixture.componentInstance.saveSettings();
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('[data-save-success]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-client-limits="error"]')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('[data-save-error]')).toBeNull();
    expect(refreshClientZones).toHaveBeenCalledOnce();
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
      {
        host: [{mac: '02:7d:4a:91:c3:43', ip: '192.168.1.100'}],
      },
      {
        interface: [
          {id: 'Bridge0', type: 'Bridge', address: '192.168.1.1', mask: '255.255.255.0'},
          {id: 'Bridge1', type: 'Bridge', address: '192.168.20.1', mask: '255.255.255.0'},
        ],
      },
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
      {
        host: [{mac: '02:7d:4a:91:c3:43', ip: '192.168.20.100'}],
      },
      {
        interface: [
          {id: 'Bridge0', type: 'Bridge', address: '192.168.1.1', mask: '255.255.255.0'},
          {id: 'Bridge1', type: 'Bridge', address: '192.168.20.1', mask: '255.255.255.0'},
        ],
      },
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
