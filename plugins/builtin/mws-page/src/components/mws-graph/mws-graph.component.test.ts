import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {DestroyRef, inject, signal, ɵresolveComponentResources as resolveComponentResources} from '@angular/core';
import {defineMndwUi} from '@mndw/ui';
import {createTranslatorSignals} from '@mndw/sdk/angular';
import {TestBed} from '@angular/core/testing';
import {createTestI18n} from '@mndw/sdk/testing';
import * as d3 from 'd3';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {BandLoadResult, NodeLoadResult} from '../../domain/mws/airtime-load';
import {buildMap} from '../../domain/mws/map-builder';
import type {ControllerInfo, MwsNode} from '../../domain/mws/mws.types';
import {fixtureMwsNodes, mwsNodesFromReply} from '../../test-support/mws-data-test-support';
import {DEFAULT_LAYOUT_CONFIG, type GraphLayout} from './graph-layout';
import {EDGE_LABEL_GAP, NODE_CARD_TOP} from './graph-rendering';
import {nodeBodyHeight, nodeIconsWidth, nodeLineY, nodeNameY} from './node-card-geometry';
import {MwsGraphComponent} from './mws-graph.component';
import {RssiThresholdsStore} from '../../services/rssi-thresholds.store';
import {LoadThresholdsStore} from '../../services/load-thresholds.store';
import {NodeLoadService} from '../../services/node-load.service';
import {OVERLAY, SHARED_PLUGIN_STORAGE, TRANSLATOR} from '../../tokens';
import {FakePluginStorage} from '../../test-support/plugin-storage.fake';
import enCatalog from '../../../i18n/en.json';
import ruCatalog from '../../../i18n/ru.json';

const graphStyles = readFileSync('src/components/mws-graph/mws-graph.component.scss', 'utf8');
// The d3 sheet is global. The Angular compiler treats any quoted `<name>.scss` path in a .ts file as a component
// stylesheet, so the path is built from parts here.
const GRAPH_SVG_STYLES_PATH = ['src/components/mws-graph/mws-graph-svg', 'scss'].join('.');
const graphSvgStyles = readFileSync(GRAPH_SVG_STYLES_PATH, 'utf8');

let testI18n = createTestI18n(enCatalog);
let loadResults = signal<ReadonlyMap<string, NodeLoadResult>>(new Map());
let overlayOpen: ReturnType<typeof vi.fn>;

const NO_LOAD: NodeLoadResult = {
  wifi24: {kind: 'no-data'},
  wifi5: {kind: 'no-data'},
  worst: {kind: 'no-data'},
  highlighted: false,
};

const dataBand = (average: number, secondsAbove = 0): BandLoadResult => ({
  kind: 'data',
  average,
  secondsAbove,
  coverage: 1,
});

function loadResult(wifi24: BandLoadResult, wifi5: BandLoadResult): NodeLoadResult {
  const worst = wifi24.kind === 'data' && wifi5.kind === 'data'
    ? wifi24.average >= wifi5.average ? wifi24 : wifi5
    : wifi24.kind === 'data'
    ? wifi24
    : wifi5.kind === 'data'
    ? wifi5
    : wifi24;
  const highlighted = [wifi24, wifi5].some((band) => band.kind === 'data' && Math.round(band.average) > 70);

  return {wifi24, wifi5, worst, highlighted};
}

const ICON_SPRITE_URL = '/assets/test-icons.svg';

const CONTROLLER: ControllerInfo = {
  mac: '02:7d:4a:91:c3:10',
  ip: null,
  name: 'Router',
  model: 'Hopper (KN-3811)',
  firmware: '5.2 Alpha 1',
  interfaceUptime: null,
  isOnline: true,
};

function fixtureRoots(): MwsNode[] {
  return buildMap(fixtureMwsNodes(), [], CONTROLLER);
}

function mockComputedTextLength(measure: (value: string) => number): () => void {
  const original = Object.getOwnPropertyDescriptor(SVGTextElement.prototype, 'getComputedTextLength');

  Object.defineProperty(
    SVGTextElement.prototype,
    'getComputedTextLength',
    {
      configurable: true,
      value(this: SVGTextElement): number {
        return measure(this.textContent ?? '');
      },
    },
  );

  return () => {
    if (original === undefined) {
      delete (SVGTextElement.prototype as SVGTextElement & {getComputedTextLength?: () => number})
        .getComputedTextLength;
    } else {
      Object.defineProperty(SVGTextElement.prototype, 'getComputedTextLength', original);
    }
  };
}

describe('MwsGraphComponent', () => {
  beforeEach(async () => {
    TestBed.resetTestingModule();

    testI18n = createTestI18n(enCatalog);
    loadResults = signal<ReadonlyMap<string, NodeLoadResult>>(new Map());
    overlayOpen = vi.fn();

    defineMndwUi({iconSpriteUrl: ICON_SPRITE_URL});
    await resolveComponentResources((url: string) => {
      if (url.endsWith('mws-graph.component.scss')) {
        return Promise.resolve(graphStyles);
      }

      throw new Error(`resource URL: ${url}`);
    });
    await TestBed.configureTestingModule({
      imports: [MwsGraphComponent],
      providers: [
        RssiThresholdsStore,
        LoadThresholdsStore,
        {
          provide: NodeLoadService,
          useValue: {
            results: loadResults,
            forNode: (id: string): NodeLoadResult => loadResults().get(id) ?? NO_LOAD,
          },
        },
        {
          provide: OVERLAY,
          useValue: {open: overlayOpen, closeAll: vi.fn()},
        },
        {
          provide: SHARED_PLUGIN_STORAGE,
          useValue: new FakePluginStorage(),
        },
        {
          provide: TRANSLATOR,
          useFactory: () => createTranslatorSignals(testI18n, inject(DestroyRef)),
        },
      ],
    }).compileComponents();
  });

  it('renders a group per node and a path per edge without getBBox', () => {
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    expect(fixture.componentInstance.roots()).toHaveLength(1);

    const element: HTMLElement = fixture.nativeElement;

    expect(element.querySelectorAll('g.node')).toHaveLength(3);
    expect(element.querySelectorAll('path.edge')).toHaveLength(2);
    expect(element.querySelectorAll('path.edge.wireless')).toHaveLength(1);
    expect(element.querySelector('g.node.controller')).not.toBeNull();
  });

  it('renders separate body and selection-ring rectangles for every node', () => {
    const roots = fixtureRoots();
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;

    expect(element.querySelectorAll('rect.selection-ring')).toHaveLength(3);
    expect(element.querySelectorAll('rect.focus-ring')).toHaveLength(3);
    expect(element.querySelectorAll('rect.node-body')).toHaveLength(3);
    expect(element.querySelector('rect.node-body')?.getAttribute('width')).toBe(
      String(DEFAULT_LAYOUT_CONFIG.nodeWidth),
    );
    expect(element.querySelector('rect.node-body')?.getAttribute('height')).toBe(
      String(nodeBodyHeight(0)),
    );
    expect(DEFAULT_LAYOUT_CONFIG.nodeWidth).toBe(180);
    expect([...element.querySelectorAll<SVGRectElement>('rect.selection-ring')]
      .every((ring) => ring.style.display === 'none')).toBe(true);
    expect(graphSvgStyles).not.toMatch(/:focus-visible\s+rect\s*\{/);
    expect(graphSvgStyles).toContain('rect.focus-ring');
    expect(graphSvgStyles).toContain('outline: none');
  });

  it('gives every block the height the map settings ask for, whatever the node shows', () => {
    const roots = fixtureRoots();
    const controller = roots[0];

    if (controller === undefined) {
      throw new Error('fixture roots missing controller');
    }

    const store = TestBed.inject(LoadThresholdsStore);
    const client = {
      mac: '02:00:00:00:00:01',
      name: 'Client',
      registered: false,
      ip: null,
      uptime: null,
      lastSeen: null,
      connection: 'wifi',
      port: null,
      speed: null,
      active: true,
    };
    const settings = [
      {name: 'load off', showLoad: false, bandMode: 'higher', slots: 0, height: 48},
      {name: 'one band', showLoad: true, bandMode: 'higher', slots: 1, height: 64},
      {name: 'both bands', showLoad: true, bandMode: 'each', slots: 2, height: 80},
    ] as const;
    const states = [
      {
        name: 'no clients',
        clients: [],
        online: true,
        load: loadResult(dataBand(15), {kind: 'no-data'}),
        text: '0 clients',
      },
      {
        name: 'clients and a high load',
        clients: [client],
        online: true,
        load: loadResult(dataBand(90), dataBand(10)),
        text: '1 client',
      },
      {
        name: 'no value',
        clients: [client],
        online: true,
        load: NO_LOAD,
        text: '1 client',
      },
      {
        name: 'offline',
        clients: [],
        online: false,
        load: NO_LOAD,
        text: 'Offline',
      },
    ];

    for (const setting of settings) {
      store.setShowLoad(setting.showLoad);
      store.setBandMode(setting.bandMode);

      const heights = new Set<string | null | undefined>();

      for (const state of states) {
        controller.clients = state.clients;
        controller.isOnline = state.online;

        loadResults.set(new Map([[controller.id, state.load]]));

        const fixture = TestBed.createComponent(MwsGraphComponent);

        fixture.componentRef.setInput('roots', roots);
        fixture.detectChanges();

        for (const body of fixture.nativeElement.querySelectorAll('rect.node-body')) {
          heights.add(body.getAttribute('height'));
        }

        // The line is there for every state: a block never goes without it.
        expect(nodeElement(fixture, controller.id)?.querySelector('text.status-line')?.textContent, state.name)
          .toBe(state.text);

        fixture.destroy();
      }

      expect([...heights], setting.name).toEqual([String(setting.height)]);
      expect(nodeBodyHeight(setting.slots), setting.name).toBe(setting.height);
    }
  });

  it('aligns node text to a padded left edge with balanced baselines and readable sizes', () => {
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    const node = fixture.nativeElement.querySelector('g.node') as SVGGElement;
    const name = node.querySelector('text.name');
    const status = node.querySelector('text.status-line');

    expect(node.querySelector('text.model')).toBeNull();
    expect([name, status].map((text) => text?.getAttribute('text-anchor'))).toEqual(['start', 'start']);
    expect([name, status].map((text) => text?.getAttribute('x'))).toEqual(['-78', '-78']);
    expect([name, status].map((text) => text?.getAttribute('y'))).toEqual([
      String(NODE_CARD_TOP + nodeNameY()),
      String(NODE_CARD_TOP + nodeLineY(0)),
    ]);

    const textRule = graphSvgStyles.match(/\n\s{4}text\s*\{([^}]*?)\n\s+&/s)?.[1] ?? '';
    const nameRule = graphSvgStyles.match(/(?:&)?\.name\s*\{([^}]*)\}/s)?.[1] ?? '';
    const lineRule = graphSvgStyles.match(/&\.status-line,\s*&\.load-line\s*\{([^}]*)\}/s)?.[1] ?? '';

    expect(nameRule).toContain('font: var(--mndw-type-heading-3);');
    expect(nameRule).toContain('fill: var(--mndw-text);');
    expect(textRule).toContain('font: var(--mndw-type-caption);');
    expect(lineRule).not.toContain('font');
    expect(lineRule).toContain('fill: var(--mndw-text-subtle);');
    expect(graphSvgStyles).not.toMatch(/load-heading|\.model/);
  });

  it('refreshes imperative SVG translations after a locale switch', () => {
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    const edgeTitle = fixture.nativeElement.querySelector<SVGTitleElement>('path.edge.wireless title');

    expect(edgeTitle?.textContent).toContain('Wireless');

    testI18n.setLocale('ru', ruCatalog);
    fixture.changeDetectorRef.detectChanges();

    expect(edgeTitle?.textContent).toContain('Беспроводное');
  });

  it('shows the selection ring only on the selected node and moves it when selection changes', () => {
    const roots = fixtureRoots();
    const firstNode = roots[0];
    const secondNode = firstNode?.children[0]?.node;
    const fixture = TestBed.createComponent(MwsGraphComponent);

    expect(firstNode).toBeDefined();
    expect(secondNode).toBeDefined();

    fixture.componentRef.setInput('roots', roots);
    fixture.componentRef.setInput('selectedNodeId', null);
    fixture.detectChanges();

    fixture.componentRef.setInput('selectedNodeId', firstNode?.id ?? null);
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;
    const visibleRings = (): SVGRectElement[] =>
      [...element.querySelectorAll<SVGRectElement>('rect.selection-ring')]
        .filter((ring) => ring.style.display !== 'none');

    expect(visibleRings()).toHaveLength(1);
    expect(element.querySelector('g.node.selected rect.selection-ring')).not.toBeNull();

    fixture.componentRef.setInput('selectedNodeId', secondNode?.id ?? null);
    fixture.detectChanges();

    expect(visibleRings()).toHaveLength(1);
    expect(element.querySelector('g.node.selected rect.selection-ring')).not.toBeNull();
    expect(element.querySelector('g.node.selected')?.getAttribute('aria-label')).toContain(secondNode?.name ?? '');
  });

  it('marks nodes focusable with role=button and an aria-label', () => {
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    const node = fixture.nativeElement.querySelector('g.node') as SVGGElement;

    expect(node.getAttribute('role')).toBe('button');
    expect(node.getAttribute('tabindex')).toBe('0');
    expect(node.getAttribute('aria-label')).toBeTruthy();
  });

  it('hides telemetry and remote-control markers while extra features are inactive', () => {
    const roots = fixtureRoots();
    const extender = roots.flatMap((root) => collectNodes(root)).find((node) => !node.isController);

    if (extender === undefined) {
      throw new Error('fixture roots missing an extender');
    }

    extender.mwsdStatus = {state: 'stale', lastTelemetryAt: Date.now() - 100_000};
    extender.persistentSession = false;

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.componentRef.setInput('extraFeaturesAvailability', 'limited');
    fixture.detectChanges();

    const node = fixture.nativeElement.querySelector(`g.node[data-node-id="${extender.id}"]`) as SVGGElement;

    expect(node.querySelectorAll('svg.node-icon')).toHaveLength(0);
    expect(
      fixture.nativeElement.querySelectorAll(
        'circle.update-dot, circle.mwsd-status-dot, circle.persistent-session-dot',
      ),
    )
      .toHaveLength(0);
    expect(node.getAttribute('aria-label')).not.toContain('Telemetry: stale');
    expect(node.getAttribute('aria-label')).not.toContain('Remote control: disconnected');
  });

  it('shows only online problem markers when extra features are active and names visible markers', () => {
    const roots = fixtureRoots();
    const extenders = roots.flatMap((root) => collectNodes(root)).filter((node) => !node.isController);
    const first = extenders[0];
    const second = extenders[1];

    if (first === undefined || second === undefined) {
      throw new Error('fixture roots missing expected extenders');
    }

    const variants = ['live', 'starting', 'stale', 'offline', 'unavailable'].map((state) => ({
      ...first,
      id: `status-${state}`,
      name: `Status ${state}`,
      isOnline: true,
      parent: null,
      children: [],
      mwsdStatus: {state: state as 'live' | 'starting' | 'stale' | 'offline' | 'unavailable', lastTelemetryAt: null},
      persistentSession: state !== 'stale',
    }));
    const offlineNode = {
      ...second,
      id: 'offline-node',
      name: 'Offline node',
      isOnline: false,
      parent: null,
      children: [],
      mwsdStatus: {state: 'stale' as const, lastTelemetryAt: null},
      persistentSession: false,
      fw: '1.0',
      fwAvailable: '2.0',
      clients: [{
        mac: '02:00:00:00:00:01',
        name: 'Test client',
        registered: false,
        ip: null,
        uptime: null,
        lastSeen: null,
        connection: 'wifi',
        port: null,
        speed: null,
        active: true,
      }],
    };
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', [...roots, ...variants, offlineNode]);
    fixture.componentRef.setInput('extraFeaturesAvailability', 'active');
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;

    expect(element.querySelectorAll('circle.update-dot, circle.mwsd-status-dot, circle.persistent-session-dot'))
      .toHaveLength(0);
    expect(element.querySelectorAll('g.node[data-node-id="status-live"] svg.node-icon')).toHaveLength(0);
    expect(element.querySelectorAll('g.node[data-node-id="status-starting"] svg.node-icon')).toHaveLength(0);
    expect(element.querySelectorAll('g.node[data-node-id="status-unavailable"] svg.node-icon')).toHaveLength(0);
    expect(element.querySelector('g.node[data-node-id="status-stale"] svg.node-icon[data-icon="activity"]'))
      .not.toBeNull();
    expect(element.querySelector('g.node[data-node-id="status-offline"] svg.node-icon[data-icon="activity"]'))
      .not.toBeNull();
    expect(element.querySelector('g.node[data-node-id="status-stale"] svg.node-icon[data-icon="unlink"]'))
      .not.toBeNull();
    expect(element.querySelectorAll('g.node[data-node-id="status-live"] svg.node-icon[data-icon="unlink"]'))
      .toHaveLength(0);
    expect(element.querySelector('g.node[data-node-id="offline-node"]')?.classList.contains('offline')).toBe(true);
    expect(element.querySelectorAll('g.node[data-node-id="offline-node"] svg.node-icon')).toHaveLength(0);
    expect(element.querySelector('g.node[data-node-id="status-stale"]')?.getAttribute('aria-label'))
      .toContain('Telemetry: stale');
    expect(element.querySelector('g.node[data-node-id="status-stale"]')?.getAttribute('aria-label'))
      .toContain('Remote control: disconnected');
    expect(element.querySelector('g.node[data-node-id="status-live"]')?.getAttribute('aria-label'))
      .not.toContain('Telemetry: live');
    expect(element.querySelector('g.node[data-node-id="offline-node"]')?.getAttribute('aria-label'))
      .not.toContain('Telemetry: stale');
    expect(element.querySelector('g.node[data-node-id="offline-node"]')?.getAttribute('aria-label'))
      .toContain('Offline');
    expect(element.querySelector('g.node[data-node-id="offline-node"] text.status-line')?.textContent)
      .toBe('Offline');
    expect(element.querySelector('g.node[data-node-id="offline-node"] text.status-line')?.textContent)
      .not.toContain('client');
    expect(element.querySelector('g.node[data-node-id="offline-node"] text.status-line')?.getAttribute('fill'))
      .toBeNull();

    expect(graphSvgStyles).toMatch(
      /&\.controller rect\.node-body\s*\{[^}]*stroke-width:\s*3;/s,
    );
  });

  it('renders only failing remote-control state for configured extenders when active', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const extenders = nodes.filter((node) => !node.isController);

    extenders[0].persistentSession = true;
    extenders[1].persistentSession = false;

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.componentRef.setInput('extraFeaturesAvailability', 'active');
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;

    expect(element.querySelectorAll('circle.persistent-session-dot')).toHaveLength(0);
    expect(element.querySelectorAll('g.node svg.node-icon[data-icon="unlink"]')).toHaveLength(1);
    expect(element.querySelector('g.node.persistent-failing svg.node-icon[data-icon="unlink"]')).not.toBeNull();
    expect(element.querySelector('g.node.controller svg.node-icon[data-icon="unlink"]')).toBeNull();
    expect(element.querySelector('g.node.persistent-live')?.getAttribute('aria-label')).not.toContain(
      'Remote control: connected',
    );
    expect(element.querySelector('g.node.persistent-failing')?.getAttribute('aria-label')).toContain(
      'Remote control: disconnected',
    );
    expect(element.querySelector('svg.node-icon[data-icon="unlink"] title')?.textContent)
      .toBe('Remote control: disconnected');
  });

  it('shows a refresh icon instead of the warning icons while an extender reboots or connects', () => {
    const roots = fixtureRoots();
    const extenders = roots.flatMap((root) => collectNodes(root)).filter((node) => !node.isController);

    extenders[0].persistentSession = false;
    extenders[0].connectionState = 'rebooting';
    extenders[0].mwsdStatus = {state: 'offline', lastTelemetryAt: null};
    extenders[1].persistentSession = false;
    extenders[1].connectionState = 'reconnecting';
    extenders[1].mwsdStatus = {state: 'stale', lastTelemetryAt: null};

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.componentRef.setInput('extraFeaturesAvailability', 'active');
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const rebooting = element.querySelector(`g.node[data-node-id="${extenders[0].id}"]`);
    const reconnecting = element.querySelector(`g.node[data-node-id="${extenders[1].id}"]`);

    expect(element.querySelectorAll('svg.node-icon[data-icon="unlink"], svg.node-icon[data-icon="activity"]'))
      .toHaveLength(0);
    expect(rebooting?.classList.contains('persistent-reconnecting')).toBe(true);
    expect(rebooting?.querySelector('svg.node-icon[data-icon="refresh-cw"] title')?.textContent)
      .toBe('Remote control: back after the reboot');
    expect(rebooting?.getAttribute('aria-label')).toContain('Rebooting…');
    expect(reconnecting?.classList.contains('persistent-reconnecting')).toBe(true);
    expect(reconnecting?.querySelector('svg.node-icon[data-icon="refresh-cw"] title')?.textContent)
      .toBe('Remote control: connecting…');
    expect(reconnecting?.getAttribute('aria-label')).toContain('Remote control: connecting…');
  });

  it('stacks update, telemetry, and remote-control icons in order with sprite hrefs', () => {
    const roots = fixtureRoots();
    const extender = roots[0]?.children[0]?.node;

    if (extender === undefined) {
      throw new Error('fixture roots missing an extender');
    }

    extender.fw = '1.0';
    extender.fwAvailable = '2.0';
    extender.mwsdStatus = {state: 'stale', lastTelemetryAt: null};
    extender.persistentSession = false;

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.componentRef.setInput('extraFeaturesAvailability', 'active');
    fixture.detectChanges();

    const node = fixture.nativeElement.querySelector(`g.node[data-node-id="${extender.id}"]`) as SVGGElement;
    const icons = [...node.querySelectorAll<SVGSVGElement>('svg.node-icon')];

    expect(icons.map((icon) => icon.getAttribute('data-icon'))).toEqual([
      'circle-arrow-up',
      'activity',
      'unlink',
    ]);
    // Two marks to a column, the first column at the right edge.
    expect(icons.map((icon) => icon.getAttribute('x'))).toEqual(['64', '64', '44']);
    expect(icons.map((icon) => icon.getAttribute('y'))).toEqual(['-24', '-8', '-24']);
    expect(icons.map((icon) => [icon.getAttribute('width'), icon.getAttribute('height')])).toEqual([
      ['14', '14'],
      ['14', '14'],
      ['14', '14'],
    ]);
    expect(icons.map((icon) => icon.querySelector('use')?.getAttribute('href'))).toEqual([
      `${ICON_SPRITE_URL}#mndw-icon-circle-arrow-up`,
      `${ICON_SPRITE_URL}#mndw-icon-activity`,
      `${ICON_SPRITE_URL}#mndw-icon-unlink`,
    ]);
    expect(icons.map((icon) => icon.querySelector('title')?.textContent)).toEqual([
      'Update available',
      'Telemetry: stale',
      'Remote control: disconnected',
    ]);
    expect(icons.map((icon) => icon.style.color)).toEqual([
      'var(--mndw-info)',
      'var(--mndw-warning)',
      'var(--mndw-warning)',
    ]);
    expect(icons.every((icon) => icon.style.stroke === 'currentColor')).toBe(true);
    expect(node.querySelector('text.name')?.textContent?.length).toBeLessThanOrEqual(16);
    expect(node.getAttribute('aria-label')).toContain('Update available');
    expect(node.getAttribute('aria-label')).toContain('Telemetry: stale');
    expect(node.getAttribute('aria-label')).toContain('Remote control: disconnected');
  });

  it('uses computed SVG text width to truncate when the browser exposes it', () => {
    const original = Object.getOwnPropertyDescriptor(SVGTextElement.prototype, 'getComputedTextLength');

    Object.defineProperty(
      SVGTextElement.prototype,
      'getComputedTextLength',
      {
        configurable: true,
        value(this: SVGElement): number {
          return (this.textContent?.length ?? 0) * 20;
        },
      },
    );

    try {
      const roots = fixtureRoots();
      const controller = roots[0];

      if (controller === undefined) {
        throw new Error('fixture roots missing controller');
      }

      controller.name = 'A very long controller name';

      const fixture = TestBed.createComponent(MwsGraphComponent);

      fixture.componentRef.setInput('roots', roots);
      fixture.detectChanges();

      const name = fixture.nativeElement.querySelector('g.node.controller text.name')?.textContent ?? '';

      expect(name.endsWith('…')).toBe(true);
      expect(name.length).toBeLessThan('A very long controller name'.length);
      fixture.destroy();
    } finally {
      if (original === undefined) {
        delete (SVGTextElement.prototype as SVGTextElement & {getComputedTextLength?: () => number})
          .getComputedTextLength;
      } else {
        Object.defineProperty(SVGTextElement.prototype, 'getComputedTextLength', original);
      }
    }
  });

  it('re-fits pending node text after resize without a data change and stops retrying after success', () => {
    let measurable = false;
    let resizeCallback: ResizeObserverCallback | null = null;
    const restoreTextMeasurement = mockComputedTextLength((value) => measurable ? value.length * 20 : 0);
    const frames: FrameRequestCallback[] = [];
    const requestFrame = vi.fn((callback: FrameRequestCallback): number => {
      frames.push(callback);

      return frames.length;
    });
    const cancelFrame = vi.fn();

    vi.stubGlobal('requestAnimationFrame', requestFrame);
    vi.stubGlobal('cancelAnimationFrame', cancelFrame);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        public constructor(callback: ResizeObserverCallback) {
          resizeCallback = callback;
        }

        public observe(): void {}
        public disconnect(): void {}
      },
    );

    const roots = fixtureRoots();
    const controller = roots[0];

    if (controller === undefined) {
      throw new Error('fixture roots missing controller');
    }

    const originalName = 'A deliberately long controller name that must be refitted';

    controller.name = originalName;

    const fixture = TestBed.createComponent(MwsGraphComponent);

    try {
      fixture.componentRef.setInput('roots', roots);
      fixture.detectChanges();

      const name = fixture.nativeElement.querySelector('g.node.controller text.name') as SVGTextElement;
      const fallbackName = name.textContent ?? '';
      const scheduledFrame = (fixture.componentInstance as unknown as {textFitFrame: number | null}).textFitFrame;
      const requestCount = requestFrame.mock.calls.length;

      expect(fallbackName.endsWith('…')).toBe(true);
      expect(scheduledFrame).not.toBeNull();
      expect(requestCount).toBeGreaterThan(0);

      measurable = true;

      Object.defineProperties(
        name.ownerSVGElement?.parentElement,
        {
          clientWidth: {configurable: true, value: 800},
          clientHeight: {configurable: true, value: 300},
        },
      );
      resizeCallback?.([], {} as ResizeObserver);

      expect(name.textContent?.endsWith('…')).toBe(true);
      expect(name.textContent?.length).toBeLessThan(fallbackName.length);
      expect(controller.name).toBe(originalName);
      expect(cancelFrame).toHaveBeenCalledWith(scheduledFrame);

      if (scheduledFrame !== null) {
        frames[scheduledFrame - 1]?.(0);
      }

      expect(requestFrame).toHaveBeenCalledTimes(requestCount);
    } finally {
      fixture.destroy();
      vi.unstubAllGlobals();
      restoreTextMeasurement();
    }
  });

  it('keeps the zero-measurement fallback within the estimated text width', () => {
    const restoreTextMeasurement = mockComputedTextLength(() => 0);
    const roots = fixtureRoots();
    const controller = roots[0];

    if (controller === undefined) {
      throw new Error('fixture roots missing controller');
    }

    controller.name = 'An exceptionally long node name that exceeds its card width';

    const fixture = TestBed.createComponent(MwsGraphComponent);

    try {
      fixture.componentRef.setInput('roots', roots);
      fixture.detectChanges();

      const node = fixture.nativeElement.querySelector('g.node.controller') as SVGGElement;
      const iconWidth = nodeIconsWidth(node.querySelectorAll('svg.node-icon').length, 0);
      const maxWidth = DEFAULT_LAYOUT_CONFIG.nodeWidth - 24 - iconWidth;
      const name = node.querySelector('text.name')?.textContent ?? '';

      expect(name.length * 8.5).toBeLessThanOrEqual(maxWidth);
      expect(name.endsWith('…')).toBe(true);
    } finally {
      fixture.destroy();
      restoreTextMeasurement();
    }
  });

  it('writes the load line in its short form when the whole wording does not fit, and never cuts the value', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');

    if (wireless === undefined) {
      throw new Error('fixture roots missing the wireless extender');
    }

    loadResults.set(new Map([[wireless.id, loadResult(dataBand(10), dataBand(72.4))]]));
    TestBed.inject(LoadThresholdsStore).setShowLoad(true);

    for (
      const {glyph, expected} of [
        {glyph: 6, expected: '5 GHz load: 72%'},
        {glyph: 12, expected: '5 GHz: 72%'},
      ]
    ) {
      const restoreTextMeasurement = mockComputedTextLength((value) => value.length * glyph);
      const fixture = TestBed.createComponent(MwsGraphComponent);

      try {
        fixture.componentRef.setInput('roots', roots);
        fixture.detectChanges();

        expect(nodeElement(fixture, wireless.id)?.querySelector('text.load-line')?.textContent).toBe(expected);
      } finally {
        fixture.destroy();
        restoreTextMeasurement();
      }
    }
  });

  it('draws the lines, the marks and the room of the text for a larger text size', () => {
    const restoreTextMeasurement = mockComputedTextLength((value) => value.length * 12);
    const roots = fixtureRoots();
    const extender = firstExtender(roots);

    addMarks(extender, 3);

    extender.name = 'An exceptionally long node name that exceeds its card width';
    extender.dualBand = true;
    extender.wirelessBands = ['2.4', '5'];

    loadResults.set(new Map([[extender.id, loadResult(dataBand(10), dataBand(72.4))]]));

    const store = TestBed.inject(LoadThresholdsStore);

    store.setShowLoad(true);
    store.setBandMode('each');

    const fixture = TestBed.createComponent(MwsGraphComponent);

    withRootFontSize(
      '32px',
      () => {
        try {
          fixture.componentRef.setInput('roots', roots);
          fixture.componentRef.setInput('alerts', new Map([[extender.id, [{kind: 'no-owe', message: null}]]]));
          fixture.componentRef.setInput('extraFeaturesAvailability', 'active');
          fixture.detectChanges();

          const node = nodeElement(fixture, extender.id);
          const attributes = (selector: string, name: string): (string | null | undefined)[] =>
            [...(node?.querySelectorAll(selector) ?? [])].map((element) => element.getAttribute(name));
          const lines = [...(node?.querySelectorAll('text.load-line') ?? [])];

          // A block is 206 px wide at 200 % text: its left is at -103 and the text starts 12 px in.
          expect(node?.querySelector('rect.node-body')?.getAttribute('width')).toBe('206');
          expect(attributes('text.name, text.status-line, text.load-line', 'x')).toEqual(['-91', '-91', '-91', '-91']);
          expect(node?.querySelector('text.name')?.getAttribute('y')).toBe('8');
          expect(node?.querySelector('text.status-line')?.getAttribute('y')).toBe('44');
          expect(lines.map((line) => line.getAttribute('y'))).toEqual(['76', '108']);
          // The marks stand two to a column, 28 px large; the text has 182 px, 98 of them beside the marks.
          expect(attributes('svg.node-icon', 'x')).toEqual(['63', '63', '23']);
          expect(attributes('svg.node-icon', 'y')).toEqual(['-16', '16', '-16']);
          expect(attributes('svg.node-icon', 'width')).toEqual(['28', '28', '28']);
          expect(attributes('svg.node-icon', 'height')).toEqual(['28', '28', '28']);
          expect(lines.map((line) => line.textContent)).toEqual(['2.4 GHz: 10%', '5 GHz load: 72%']);

          const name = node?.querySelector('text.name')?.textContent ?? '';

          expect(name.endsWith('…')).toBe(true);
          expect(name.length * 12).toBeLessThanOrEqual(98);
          expect((name.length + 1) * 12).toBeGreaterThan(98 - 12);
        } finally {
          fixture.destroy();
          restoreTextMeasurement();
        }
      },
    );
  });

  it('leaves the marks their own room: in the name line, and in the clients line where a mark stands beside it', () => {
    const restoreTextMeasurement = mockComputedTextLength((value) => value.length * (/^\d/.test(value) ? 14 : 8));
    const roots = fixtureRoots();
    const [four, one] = collectNodes(roots[0]).filter((node) => !node.isController);

    if (four === undefined || one === undefined) {
      throw new Error('fixture roots missing two extenders');
    }

    addMarks(four, 4);
    addMarks(one, 1);

    for (const node of [four, one]) {
      node.name = 'An exceptionally long node name that exceeds its card width';
      node.clients = Array.from({length: 12}, (_, index) => ({...CLIENT, mac: `02:00:00:00:00:${index}`}));
    }

    const fixture = TestBed.createComponent(MwsGraphComponent);

    try {
      fixture.componentRef.setInput('roots', roots);
      fixture.componentRef.setInput('alerts', new Map([[four.id, [{kind: 'no-owe', message: null}]]]));
      fixture.componentRef.setInput('extraFeaturesAvailability', 'active');
      fixture.detectChanges();

      const text = (node: MwsNode, selector: string): string =>
        nodeElement(fixture, node.id)?.querySelector(selector)?.textContent ?? '';

      expect(nodeElement(fixture, four.id)?.querySelectorAll('svg.node-icon')).toHaveLength(4);
      expect(nodeElement(fixture, one.id)?.querySelectorAll('svg.node-icon')).toHaveLength(1);

      // Four marks take two columns of 42 px from the name and from the clients line; one mark takes 22 px from
      // the name only, as it stands beside the name line alone.
      expect(text(four, 'text.name').endsWith('…')).toBe(true);
      expect(text(four, 'text.name').length * 8).toBeLessThanOrEqual(114);
      expect(text(four, 'text.name').length * 8).toBeGreaterThan(114 - 8);
      expect(text(four, 'text.status-line').endsWith('…')).toBe(true);
      expect(text(four, 'text.status-line').length * 14).toBeLessThanOrEqual(114);
      expect(text(one, 'text.name').endsWith('…')).toBe(true);
      expect(text(one, 'text.name').length * 8).toBeLessThanOrEqual(134);
      expect(text(one, 'text.name').length * 8).toBeGreaterThan(134 - 8);
      expect(text(one, 'text.status-line')).toBe('12 clients');
    } finally {
      fixture.destroy();
      restoreTextMeasurement();
    }
  });

  it('draws one line for a node with no band to name when both bands are asked for', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wired = nodes.find((node) => node.backhaul?.ap === null && node.backhaul?.speed === '1000');

    if (wired === undefined) {
      throw new Error('fixture roots missing the wired extender');
    }

    wired.dualBand = false;
    wired.wirelessBands = [];

    const store = TestBed.inject(LoadThresholdsStore);

    store.setShowLoad(true);
    store.setBandMode('each');

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const node = nodeElement(fixture, wired.id);

    expect([...(node?.querySelectorAll('text.load-line') ?? [])].map((line) => line.textContent))
      .toEqual(['Wi-Fi load: —']);
    expect(node?.querySelector('rect.node-body')?.getAttribute('height')).toBe(String(nodeBodyHeight(2)));
  });

  it('refreshes icon hrefs when the sprite changes and unsubscribes on destroy', () => {
    const roots = fixtureRoots();
    const controller = roots[0];

    if (controller === undefined) {
      throw new Error('fixture roots missing controller');
    }

    controller.fw = '1.0';
    controller.fwAvailable = '2.0';

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const use = fixture.nativeElement.querySelector<SVGUseElement>('svg.node-icon use');

    expect(use?.getAttribute('href')).toBe(`${ICON_SPRITE_URL}#mndw-icon-circle-arrow-up`);

    defineMndwUi({iconSpriteUrl: '/assets/second-icons.svg'});

    expect(use?.getAttribute('href')).toBe('/assets/second-icons.svg#mndw-icon-circle-arrow-up');

    fixture.destroy();
    defineMndwUi({iconSpriteUrl: '/assets/third-icons.svg'});

    expect(use?.getAttribute('href')).toBe('/assets/second-icons.svg#mndw-icon-circle-arrow-up');
  });

  it('removes the client badge, pluralizes counts, and names the update marker', () => {
    const roots = fixtureRoots();
    const controller = roots[0];

    if (controller === undefined) {
      throw new Error('fixture roots missing controller');
    }

    const fixture = TestBed.createComponent(MwsGraphComponent);
    const element = fixture.nativeElement as HTMLElement;

    for (
      const [locale, catalog, count, expected, updateLabel] of [
        ['en', enCatalog, 1, '1 client', 'Update available'],
        ['en', enCatalog, 2, '2 clients', 'Update available'],
        ['en', enCatalog, 5, '5 clients', 'Update available'],
        ['ru', ruCatalog, 1, '1 клиент', 'Доступно обновление'],
        ['ru', ruCatalog, 2, '2 клиента', 'Доступно обновление'],
        ['ru', ruCatalog, 5, '5 клиентов', 'Доступно обновление'],
      ] as const
    ) {
      testI18n.setLocale(locale, catalog);

      controller.clients = Array.from(
        {length: count},
        (_, index) => ({
          mac: `02:00:00:00:00:${String(index).padStart(2, '0')}`,
          name: `Client ${index + 1}`,
          registered: false,
          ip: null,
          uptime: null,
          lastSeen: null,
          connection: 'wifi',
          port: null,
          speed: null,
          active: true,
        }),
      );
      controller.fw = '1.0';
      controller.fwAvailable = '2.0';

      fixture.componentRef.setInput('roots', [...roots]);
      fixture.detectChanges();

      const node = element.querySelector<SVGGElement>('g.node.controller');

      if (node === null) {
        throw new Error('controller node missing');
      }

      expect(node.querySelector('text.client-count')?.textContent).toBe(expected);
      expect(node.querySelector('g.client-badge')).toBeNull();
      expect(node.getAttribute('aria-label')).toContain(updateLabel);
    }

    const updateIcon = element.querySelector<SVGSVGElement>(
      'g.node.controller svg.node-icon[data-icon="circle-arrow-up"]',
    );

    expect(updateIcon?.style.color).toBe('var(--mndw-info)');
    expect(updateIcon?.querySelector('title')?.textContent).toBe('Доступно обновление');
    expect(updateIcon?.querySelector('use')?.getAttribute('href'))
      .toBe(`${ICON_SPRITE_URL}#mndw-icon-circle-arrow-up`);
  });

  it('emits nodeSelected on click and on Enter', () => {
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    const selected: string[] = [];

    fixture.componentInstance.nodeSelected.subscribe((id: string) => selected.push(id));

    const root = fixture.nativeElement as HTMLElement;
    const nodes = Array.from(root.querySelectorAll<SVGGElement>('g.node'));

    nodes[0].dispatchEvent(new MouseEvent('click', {bubbles: true}));
    nodes[1].dispatchEvent(new KeyboardEvent('keydown', {key: 'Enter', bubbles: true}));

    expect(selected).toHaveLength(2);
    expect(new Set(selected).size).toBe(2);
  });

  it('renders edit actions beside view controls and emits their requests', () => {
    const fixture = TestBed.createComponent(MwsGraphComponent);
    const component = fixture.componentInstance;
    const toggled = vi.fn();
    const autoLayout = vi.fn();
    const done = vi.fn();

    component.editModeToggled.subscribe(toggled);
    component.autoLayoutRequested.subscribe(autoLayout);
    component.doneEditingRequested.subscribe(done);
    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;

    expect(element.querySelector('.graph-view-controls .graph-action-group')).not.toBeNull();

    element.querySelector<HTMLElement>('[aria-label="Rearrange"]')?.click();
    expect(toggled).toHaveBeenCalledOnce();
    expect(element.querySelector('[aria-label="Auto layout"]')).toBeNull();

    fixture.componentRef.setInput('editMode', true);
    fixture.detectChanges();
    element.querySelector<HTMLElement>('[aria-label="Auto layout"]')?.click();
    element.querySelector<HTMLElement>('[aria-label="Done"]')?.click();

    expect(autoLayout).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledOnce();
  });

  it('keeps the control groups in visual order while editing', () => {
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.componentRef.setInput('editMode', true);
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const rearrange = element.querySelector<HTMLElement>('[aria-label="Rearrange"]') as
      | (HTMLElement & {disabled?: boolean})
      | null;
    const gear = element.querySelector<HTMLElement>('[aria-label="Map settings"]');
    const settingsButtons = Array.from(element.querySelectorAll<HTMLElement>('.graph-settings-controls mndw-button'));
    const viewButtons = Array.from(element.querySelectorAll<HTMLElement>('.graph-view-controls mndw-button'));

    expect(rearrange?.textContent?.trim()).toBe('Rearrange');
    expect(rearrange?.disabled).toBe(true);
    expect(rearrange?.closest('.graph-view-controls')).not.toBeNull();
    expect(rearrange?.closest('.graph-action-group')).not.toBeNull();
    expect(gear?.closest('.graph-settings-controls')).not.toBeNull();
    expect(
      Array.from(element.querySelectorAll('.graph-settings-controls, .graph-view-controls'))
        .map((group) => group.getAttribute('aria-label')),
    ).toEqual([null, 'View controls']);
    expect(settingsButtons.map((button) => button.getAttribute('aria-label'))).toEqual(['Map settings']);
    expect(viewButtons.map((button) => button.getAttribute('aria-label'))).toEqual([
      'Zoom in',
      'Zoom out',
      'Fit to content',
      'Auto layout',
      'Done',
      'Rearrange',
    ]);
    expect(viewButtons.map((button) => button.querySelector('mndw-icon')?.getAttribute('name') ?? null)).toEqual([
      'plus',
      'minus',
      'locate',
      null,
      null,
      'pencil',
    ]);
    expect(viewButtons.slice(0, 3).map((button) => button.getAttribute('title'))).toEqual([
      'Zoom in',
      'Zoom out',
      'Fit to content',
    ]);
    expect(gear?.textContent?.trim()).toBe('Settings');
    expect(gear?.getAttribute('title')).toBe('Map settings');
    expect(gear?.getAttribute('aria-haspopup')).toBe('dialog');
    expect(element.querySelector('.graph-view-controls')?.getAttribute('role')).toBe('group');
    expect(graphStyles).toMatch(/\.graph-view-controls\s*\{[^}]*flex-wrap:\s*wrap;/s);
    expect(graphStyles).toMatch(/\.graph-settings-controls\s*\{[^}]*flex-wrap:\s*wrap;/s);
    expect(graphStyles).toMatch(/\.graph-action-group\s*\{[^}]*margin-inline-start:\s*var\(--mndw-space-2\);/s);
    expect(graphStyles).toMatch(
      /\.graph-view-controls \.graph-action,\s*\.graph-settings-controls \.graph-action\s*\{[^}]*&::part\(button\)\s*\{[^}]*font-size:\s*inherit;[^}]*line-height:\s*inherit;/s,
    );
  });

  it('labels each link with the target rate above the top-left card corner', () => {
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const labels = [...element.querySelectorAll<SVGTextElement>('text.edge-label')];

    expect(labels.map((label) => label.textContent).sort()).toEqual(['1 Gb/s', '1.2 Gb/s']);

    for (const label of labels) {
      const id = label.getAttribute('data-target-id') ?? '';
      const node = element.querySelector<SVGGElement>(`g.node[data-node-id="${id}"]`);
      const transform = node?.getAttribute('transform') ?? '';
      const [, nodeX = '0', nodeYValue = '0'] = /translate\(([-\d.]+),([-\d.]+)\)/.exec(transform) ?? [];

      expect(Number(label.getAttribute('x'))).toBeCloseTo(Number(nodeX) - DEFAULT_LAYOUT_CONFIG.nodeWidth / 2);
      expect(Number(label.getAttribute('y'))).toBeCloseTo(
        Number(nodeYValue) - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2 - EDGE_LABEL_GAP,
      );
      expect(label.getAttribute('aria-hidden')).toBe('true');
    }

    expect(graphSvgStyles).toMatch(/\.zoom-hide-indicators \.edge-label\s*\{[^}]*display:\s*none;/s);
  });

  it('draws no label when the target has no link value', () => {
    const roots = fixtureRoots();

    for (const node of roots.flatMap((root) => collectNodes(root))) {
      if (node.backhaul !== null) {
        node.backhaul.txrate = null;
        node.backhaul.speed = null;
      }
    }

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelectorAll('text.edge-label')).toHaveLength(0);
  });

  it('keeps the label layer above node cards added after the first render', () => {
    const roots = fixtureRoots();
    const controller = roots[0];
    const firstChild = controller?.children[0]?.node;

    if (controller === undefined || firstChild === undefined) {
      throw new Error('fixture roots missing controller child');
    }

    const extra: MwsNode = {
      ...firstChild,
      id: 'extra-node',
      mac: 'extra-node',
      name: 'Extra node',
      children: [],
      parent: {type: 'wired', node: controller},
    };
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    controller.children = [...controller.children, {type: 'wired', node: extra}];

    fixture.componentRef.setInput('roots', [...roots]);
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const group = element.querySelector('svg > g');
    const children = [...(group?.children ?? [])];
    const layerIndex = children.findIndex((child) => child.classList.contains('edge-labels'));
    const nodeIndexes = children.flatMap((child, index) => child.classList.contains('node') ? [index] : []);
    const lastNodeIndex = Math.max(...nodeIndexes);

    expect(element.querySelector('g.node[data-node-id="extra-node"]')).not.toBeNull();
    expect(children[layerIndex]?.classList.contains('edge-labels')).toBe(true);
    expect(layerIndex).toBeGreaterThan(lastNodeIndex);
    expect(element.querySelectorAll('text.edge-label')).toHaveLength(3);
  });

  it('moves the label with the node position', () => {
    const roots = fixtureRoots();
    const target = roots.flatMap((root) => collectNodes(root))
      .find((node) => !node.isController && node.backhaul?.txrate !== null && node.backhaul?.txrate !== undefined);

    if (target === undefined) {
      throw new Error('fixture roots missing a wireless extender');
    }

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    fixture.componentRef.setInput('nodePositions', new Map([[target.id, {x: 360, y: 240}]]));
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const label = element.querySelector<SVGTextElement>(`text.edge-label[data-target-id="${target.id}"]`);
    const node = element.querySelector<SVGGElement>(`g.node[data-node-id="${target.id}"]`);
    const layout = (fixture.componentInstance as unknown as {layout: GraphLayout}).layout;
    const positioned = layout.nodes.find((entry) => entry.node.id === target.id);
    const shift = positioned === undefined ? 0 : layout.rowShifts.get(positioned.rowY) ?? 0;
    const renderedY = 240 + shift;

    expect(label).not.toBeNull();
    expect(node?.getAttribute('transform')).toBe(`translate(360,${renderedY})`);
    expect(Number(label?.getAttribute('x'))).toBeCloseTo(360 - DEFAULT_LAYOUT_CONFIG.nodeWidth / 2);
    expect(Number(label?.getAttribute('y'))).toBeCloseTo(
      renderedY - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2 - EDGE_LABEL_GAP,
    );
  });

  it('updates the label through the drag update path', () => {
    const roots = fixtureRoots();
    const target = roots.flatMap((root) => collectNodes(root))
      .find((node) => !node.isController && node.backhaul?.txrate !== null && node.backhaul?.txrate !== undefined);

    if (target === undefined) {
      throw new Error('fixture roots missing a wireless extender');
    }

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const component = fixture.componentInstance as unknown as {
      dragPositions: Map<string, {x: number; y: number}>;
      updateIncidentEdges: (id: string) => void;
    };

    component.dragPositions.set(target.id, {x: 360, y: 240});
    component.updateIncidentEdges(target.id);

    const label = (fixture.nativeElement as HTMLElement)
      .querySelector<SVGTextElement>(`text.edge-label[data-target-id="${target.id}"]`);

    expect(Number(label?.getAttribute('x'))).toBeCloseTo(360 - DEFAULT_LAYOUT_CONFIG.nodeWidth / 2);
    expect(Number(label?.getAttribute('y'))).toBeCloseTo(
      240 - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2 - EDGE_LABEL_GAP,
    );
  });

  it('recolors edges when the RSSI thresholds change', () => {
    const store = TestBed.inject(RssiThresholdsStore);
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    const edge = (): SVGPathElement | null => fixture.nativeElement.querySelector('path.edge.wireless');

    expect(edge()?.classList.contains('good')).toBe(true);

    store.setThresholds({good: -20, fair: -30});
    fixture.detectChanges();

    expect(edge()?.classList.contains('good')).toBe(false);
    expect(edge()?.classList.contains('weak')).toBe(true);
  });

  it('opens the map settings dialog from the gear', () => {
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const gear = element.querySelector<HTMLElement>('[aria-label="Map settings"]');

    expect(gear).not.toBeNull();
    gear?.blur();
    gear?.click();

    expect(document.activeElement).toBe(gear);
    expect(overlayOpen).toHaveBeenCalledOnce();

    const options = overlayOpen.mock.calls[0][0];

    expect(options.kind).toBe('modal');
    expect(options.title).toBe('Map settings');
    expect(options.closeOnEscape).toBe(true);
    expect(options.closeOnOutsideClick).toBe(true);
    expect(options.restoreFocus).toBe(true);
  });

  it('keeps the graph zoom shortcuts', () => {
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const svg = element.querySelector('svg');
    const zoomGroup = element.querySelector('svg > g');
    const beforeTransform = zoomGroup?.getAttribute('transform');
    const minus = new KeyboardEvent('keydown', {key: '-', bubbles: true, composed: true, cancelable: true});

    svg?.dispatchEvent(minus);
    fixture.detectChanges();

    expect(minus.defaultPrevented).toBe(true);
    expect(zoomGroup?.getAttribute('transform')).not.toBe(beforeTransform);
  });

  it('shows load inside the node and keeps signal colors and speed labels on links', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');
    const wired = nodes.find((node) => node.backhaul?.ap === null && node.backhaul?.speed === '1000');

    if (wireless === undefined || wired === undefined) {
      throw new Error('fixture roots missing the wireless and wired extenders');
    }

    loadResults.set(
      new Map([
        [wireless.id, loadResult(dataBand(10), dataBand(72.4))],
        [wired.id, loadResult(dataBand(15), {kind: 'no-data'})],
      ]),
    );

    const store = TestBed.inject(LoadThresholdsStore);

    store.setShowLoad(true);

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const wirelessEdge = element.querySelector<SVGPathElement>('path.edge.wireless');
    const wirelessLabel = element.querySelector<SVGTextElement>(`text.edge-label[data-target-id="${wireless.id}"]`);
    const wiredLabel = element.querySelector<SVGTextElement>(`text.edge-label[data-target-id="${wired.id}"]`);
    const wirelessNode = element.querySelector<SVGGElement>(`g.node[data-node-id="${wireless.id}"]`);
    const wirelessBody = wirelessNode?.querySelector<SVGRectElement>('rect.node-body');
    const wirelessLoad = wirelessNode?.querySelector<SVGTextElement>('text.load-line');

    expect(wirelessEdge?.classList.contains('wireless')).toBe(true);
    expect(wirelessEdge?.classList.contains('good')).toBe(true);
    expect(wirelessLabel?.textContent).toMatch(/Gb\/s/);
    expect(wiredLabel?.textContent).toBe('1 Gb/s');
    expect(wirelessNode?.classList.contains('load-high')).toBe(true);
    expect(wirelessNode?.querySelector('text.status-line')?.textContent).not.toContain('Load');
    expect(wirelessLoad?.textContent).toBe('5 GHz load: 72%');
    expect(wirelessNode?.querySelector('text.load-heading')).toBeNull();
    expect(wirelessBody?.getAttribute('height')).toBe(String(nodeBodyHeight(1)));
    expect(wirelessLoad?.getAttribute('y')).toBe(String(NODE_CARD_TOP + nodeLineY(1)));
    expect(wirelessNode?.querySelector('title.node-name-title')?.textContent).toContain(wireless.name);
    expect(wirelessNode?.querySelector('title.node-name-title')?.textContent)
      .toContain('Average share of time the Wi-Fi channel was busy');
    expect(wirelessNode?.querySelector('title.node-name-title')?.textContent).toContain('3 min');
    expect(wirelessNode?.querySelector('title.node-name-title')?.textContent).toContain('70%');
    expect(wirelessNode?.getAttribute('aria-label')).toContain('72% (5 GHz)');
    expect(wirelessNode?.getAttribute('aria-label')).toContain('Wi-Fi channel busy');
    expect(wirelessEdge?.querySelector('title')?.textContent).not.toContain('Wi-Fi 5 GHz');

    wirelessNode?.dispatchEvent(new Event('pointerenter', {bubbles: true}));
    fixture.detectChanges();

    expect(wirelessEdge?.classList.contains('good')).toBe(true);
    expect(wirelessEdge?.classList.contains('on-path')).toBe(true);

    const wiredNode = element.querySelector<SVGGElement>(`g.node[data-node-id="${wired.id}"]`);

    expect(wiredNode?.classList.contains('load-high')).toBe(false);
    expect(wiredNode?.querySelector('text.load-line')?.textContent).toBe('2.4 GHz load: 15%');

    const controller = element.querySelector<SVGGElement>('g.node.controller');

    expect(controller?.querySelector('text.load-line')?.textContent).toBe('Wi-Fi load: —');
  });

  it('hides the Wi-Fi load part on an offline node and keeps it on an online neighbour', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');
    const wired = nodes.find((node) => node.backhaul?.ap === null && node.backhaul?.speed === '1000');

    if (wireless === undefined || wired === undefined) {
      throw new Error('fixture roots missing the wireless and wired extenders');
    }

    wired.isOnline = false;

    loadResults.set(
      new Map([
        [wireless.id, loadResult(dataBand(10), dataBand(72.4))],
        [wired.id, loadResult(dataBand(10), dataBand(72.4))],
      ]),
    );
    TestBed.inject(LoadThresholdsStore).setShowLoad(true);

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const offline = nodeElement(fixture, wired.id);
    const online = nodeElement(fixture, wireless.id);

    expect(offline?.classList.contains('load-high')).toBe(false);
    expect(offline?.querySelectorAll('text.load-line')).toHaveLength(0);
    expect(offline?.querySelector('text.status-line')?.textContent).toBe('Offline');
    // The room of the load line stays: a node going offline does not move the others.
    expect(offline?.querySelector<SVGRectElement>('rect.node-body')?.getAttribute('height'))
      .toBe(String(nodeBodyHeight(1)));
    expect(offline?.getAttribute('aria-label')).not.toContain('Wi-Fi load');
    expect(offline?.getAttribute('aria-label')).not.toContain('72%');
    expect(offline?.querySelector('title.node-name-title')?.textContent).toBe(wired.name);
    expect(online?.classList.contains('load-high')).toBe(true);
    expect(online?.querySelector('text.load-line')?.textContent).toBe('5 GHz load: 72%');
    expect(online?.getAttribute('aria-label')).toContain('72% (5 GHz)');
    expect(online?.querySelector('title.node-name-title')?.textContent)
      .toContain('Average share of time the Wi-Fi channel was busy');

    wired.isOnline = true;

    fixture.componentRef.setInput('roots', [...roots]);
    fixture.detectChanges();

    expect(nodeElement(fixture, wired.id)?.querySelector('text.load-line')?.textContent).toBe('5 GHz load: 72%');
  });

  it('starts the link at the bottom of a card with load lines', () => {
    const roots = fixtureRoots();
    const controller = roots[0];
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');

    if (controller === undefined || wireless === undefined) {
      throw new Error('fixture roots missing controller or wireless extender');
    }

    loadResults.set(
      new Map([
        [controller.id, loadResult(dataBand(10), dataBand(72.4))],
        [wireless.id, loadResult(dataBand(10), dataBand(72.4))],
      ]),
    );

    const store = TestBed.inject(LoadThresholdsStore);

    store.setShowLoad(true);

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const node = element.querySelector<SVGGElement>(`g.node[data-node-id="${controller.id}"]`);
    const edge = element.querySelector<SVGPathElement>('path.edge.wireless');
    const transform = node?.getAttribute('transform') ?? '';
    const [, , nodeYValue = '0'] = /translate\(([-\d.]+),([-\d.]+)\)/.exec(transform) ?? [];
    const path = edge?.getAttribute('d') ?? '';
    const [, , startY = '0'] = /^M ([-\d.]+) ([-\d.]+)/.exec(path) ?? [];
    const height = nodeBodyHeight(1);

    expect(Number(startY)).toBe(Number(nodeYValue) + height - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2);
  });

  it('fits the view again when the settings make the blocks higher or lower', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');

    if (wireless === undefined) {
      throw new Error('fixture roots missing the wireless extender');
    }

    const extra: MwsNode = {
      ...wireless,
      id: 'extra-node',
      mac: 'extra-node',
      name: 'Extra node',
      children: [],
      clients: [],
      parent: {type: 'wireless', node: wireless},
    };

    wireless.children = [...wireless.children, {type: 'wireless', node: extra}];
    extra.dualBand = true;
    extra.wirelessBands = ['2.4', '5'];

    loadResults.set(new Map([[extra.id, loadResult(dataBand(10), dataBand(72.4))]]));

    const store = TestBed.inject(LoadThresholdsStore);

    store.setShowLoad(true);
    store.setBandMode('each');

    const fixture = TestBed.createComponent(MwsGraphComponent);

    Object.defineProperties(
      fixture.nativeElement,
      {
        clientWidth: {configurable: true, value: 800},
        clientHeight: {configurable: true, value: 600},
      },
    );
    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const transform = (): string | null =>
      (fixture.nativeElement as HTMLElement).querySelector('svg > g')?.getAttribute('transform') ?? null;
    const tall = transform();

    store.setBandMode('higher');
    fixture.detectChanges();

    expect(tall).not.toBeNull();
    expect(transform()).not.toBe(tall);
  });

  it('lists each band on its own line and keeps the any-band highlight', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');

    if (wireless === undefined) {
      throw new Error('fixture roots missing the wireless extender');
    }

    loadResults.set(
      new Map([[
        wireless.id,
        loadResult({kind: 'too-little', coverage: 0.4}, dataBand(72.4)),
      ]]),
    );

    const store = TestBed.inject(LoadThresholdsStore);

    store.setShowLoad(true);
    store.setBandMode('each');

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const node = nodeElement(fixture, wireless.id);
    const lines = [...(node?.querySelectorAll<SVGTextElement>('text.load-line') ?? [])]
      .map((line) => line.textContent);

    expect(lines).toEqual(['2.4 GHz load: —', '5 GHz load: 72%']);
    expect(node?.querySelector<SVGRectElement>('rect.node-body')?.getAttribute('height'))
      .toBe(String(nodeBodyHeight(2)));
    expect(node?.classList.contains('load-high')).toBe(true);
    expect(node?.getAttribute('aria-label')).toContain('2.4 GHz: Too little data');
    expect(node?.getAttribute('aria-label')).toContain('5 GHz: 72%');
  });

  it('draws one band line for a node with one radio', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');

    if (wireless === undefined) {
      throw new Error('fixture roots missing the wireless extender');
    }

    wireless.dualBand = false;
    wireless.wirelessBands = ['5'];

    loadResults.set(new Map([[wireless.id, loadResult(dataBand(10), dataBand(72.4))]]));

    const store = TestBed.inject(LoadThresholdsStore);

    store.setShowLoad(true);
    store.setBandMode('each');

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const node = nodeElement(fixture, wireless.id);
    const lines = [...(node?.querySelectorAll<SVGTextElement>('text.load-line') ?? [])]
      .map((line) => line.textContent);

    expect(lines).toEqual(['5 GHz load: 72%']);
    // The second line stays empty: the block is as high as the settings make every block.
    expect(node?.querySelector<SVGRectElement>('rect.node-body')?.getAttribute('height'))
      .toBe(String(nodeBodyHeight(2)));
  });

  it('reports too little load data without highlighting the node', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');

    if (wireless === undefined) {
      throw new Error('fixture roots missing the wireless extender');
    }

    loadResults.set(
      new Map([[
        wireless.id,
        {
          wifi24: {kind: 'too-little', coverage: 0.4},
          wifi5: {kind: 'no-data'},
          worst: {kind: 'too-little', coverage: 0.4},
          highlighted: false,
        },
      ]]),
    );

    const store = TestBed.inject(LoadThresholdsStore);

    store.setShowLoad(true);

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const node = nodeElement(fixture, wireless.id);

    expect(node?.classList.contains('load-high')).toBe(false);
    expect(node?.querySelector('text.load-line')?.textContent).toBe('Wi-Fi load: —');
    expect(node?.getAttribute('aria-label')).toContain('Too little data');
    expect(node?.querySelector('title.node-name-title')?.textContent).toContain(wireless.name);
    expect(node?.querySelector('title.node-name-title')?.textContent)
      .toContain('Average share of time the Wi-Fi channel was busy');
  });

  it('lays out again when the settings ask for load lines', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');

    if (wireless === undefined) {
      throw new Error('fixture roots missing the wireless extender');
    }

    const extra: MwsNode = {
      ...wireless,
      id: 'extra-node',
      mac: 'extra-node',
      name: 'Extra node',
      children: [],
      clients: [],
      dualBand: false,
      wirelessBands: [],
      deviceErrors: [],
      deleted: false,
      capabilities: {},
      hasModem: false,
      parent: {type: 'wireless', node: wireless},
    };

    wireless.children = [...wireless.children, {type: 'wireless', node: extra}];

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const before = nodeY(fixture, extra.id);

    loadResults.set(new Map([[wireless.id, loadResult(dataBand(10), dataBand(72.4))]]));
    TestBed.inject(LoadThresholdsStore).setShowLoad(true);
    TestBed.inject(LoadThresholdsStore).setBandMode('each');
    fixture.detectChanges();

    expect(nodeY(fixture, extra.id)).toBeGreaterThan(before);
  });

  it('does not lay out again when a node gains its first client', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');

    if (wireless === undefined) {
      throw new Error('fixture roots missing the wireless extender');
    }

    const extra: MwsNode = {
      ...wireless,
      id: 'extra-node',
      mac: 'extra-node',
      name: 'Extra node',
      children: [],
      clients: [],
      dualBand: false,
      wirelessBands: [],
      deviceErrors: [],
      deleted: false,
      capabilities: {},
      hasModem: false,
      parent: {type: 'wireless', node: wireless},
    };

    wireless.children = [...wireless.children, {type: 'wireless', node: extra}];

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const before = nodeY(fixture, extra.id);

    wireless.clients = [{
      mac: '02:00:00:00:00:01',
      name: 'Client',
      ip: null,
      uptime: null,
      lastSeen: null,
      connection: 'wifi',
      port: null,
      speed: null,
      active: true,
    }];

    fixture.componentRef.setInput('roots', [...roots]);
    fixture.detectChanges();

    expect(nodeY(fixture, extra.id)).toBe(before);
  });

  it('hides each map part and its own fields from the switches', () => {
    const roots = fixtureRoots();
    const nodes = roots.flatMap((root) => collectNodes(root));
    const wireless = nodes.find((node) => node.backhaul?.ap === 'WifiMaster1/Backhaul0');
    const store = TestBed.inject(LoadThresholdsStore);
    const fixture = TestBed.createComponent(MwsGraphComponent);

    if (wireless === undefined) {
      throw new Error('fixture roots missing the wireless extender');
    }

    loadResults.set(new Map([[wireless.id, loadResult(dataBand(10), dataBand(72.4))]]));

    store.setShowSpeed(false);
    store.setShowLoad(false);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const edge = (): SVGPathElement | null => element.querySelector('path.edge.wireless');
    const loadLine = (): SVGTextElement | null =>
      element.querySelector(`g.node[data-node-id="${wireless.id}"] text.load-line`);
    const body = (): SVGRectElement | null =>
      element.querySelector(`g.node[data-node-id="${wireless.id}"] rect.node-body`);

    expect(store.settings().showSpeed).toBe(false);
    expect(store.settings().showLoad).toBe(false);
    expect(element.querySelectorAll('text.edge-label')).toHaveLength(0);
    expect(loadLine()).toBeNull();
    expect(body()?.getAttribute('height')).toBe(String(nodeBodyHeight(0)));
    expect(edge()?.classList.contains('good')).toBe(true);
    expect(element.querySelector('mndw-segmented')).toBeNull();
    expect(element.querySelector('g.node.load-high')).toBeNull();

    store.setShowSpeed(true);
    store.setShowLoad(true);
    fixture.detectChanges();

    expect(element.querySelectorAll('text.edge-label').length).toBeGreaterThan(0);
    expect(loadLine()?.textContent).toBe('5 GHz load: 72%');
    expect(body()?.getAttribute('height')).toBe(String(nodeBodyHeight(1)));
    expect(element.querySelector('g.node.load-high')).not.toBeNull();
  });

  it('truncates visible names while retaining one top-level full-name title across rerenders', () => {
    const roots = fixtureRoots();
    const controller = roots[0];

    if (controller === undefined) {
      throw new Error('fixture roots missing controller');
    }

    const fullName = 'A node name that is deliberately much longer than the visible label';

    controller.name = fullName;

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const element = fixture.nativeElement as HTMLElement;
    const node = element.querySelector<SVGGElement>('g.node[data-node-id="02:7d:4a:91:c3:10"]');
    const title = node?.firstElementChild;
    const name = node?.querySelector('text.name');

    expect(title?.matches('title.node-name-title')).toBe(true);
    expect(title?.textContent).toBe(fullName);
    expect(name?.textContent).not.toBe(fullName);
    expect(name?.textContent?.endsWith('…')).toBe(true);
    expect(node?.querySelectorAll('title.node-name-title')).toHaveLength(1);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();

    const rerenderedNode = element.querySelector<SVGGElement>('g.node[data-node-id="02:7d:4a:91:c3:10"]');

    expect(rerenderedNode?.querySelectorAll('title.node-name-title')).toHaveLength(1);
  });

  it('highlights pointer paths and restores selected paths after pointerleave', () => {
    const roots = fixtureRoots();
    const controller = roots.find((node) => node.isController);
    const extenders = roots.flatMap((root) => collectNodes(root)).filter((node) => !node.isController);
    const firstChild = extenders[0];
    const secondChild = extenders[1];

    if (controller === undefined || firstChild === undefined || secondChild === undefined) {
      throw new Error('fixture roots missing expected topology');
    }

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.componentRef.setInput('selectedNodeId', secondChild.id);
    fixture.detectChanges();

    dispatchNodeEvent(fixture, firstChild.id, 'pointerenter');
    expect(fixture.nativeElement.querySelectorAll('path.edge.on-path')).toHaveLength(1);
    expect(fixture.nativeElement.querySelectorAll('path.edge:not(.on-path)')).toHaveLength(1);
    expect(visibleRing(fixture, firstChild.id)).toBe(true);

    dispatchNodeEvent(fixture, firstChild.id, 'pointerleave');
    expect(fixture.nativeElement.querySelectorAll('path.edge.on-path').length).toBeGreaterThan(0);
    expect(visibleRing(fixture, secondChild.id)).toBe(true);
  });

  it('lets focus override pointer and falls back to pointer after focusout', () => {
    const roots = fixtureRoots();
    const controller = roots.find((node) => node.isController);
    const extenders = roots.flatMap((root) => collectNodes(root)).filter((node) => !node.isController);
    const firstChild = extenders[0];
    const secondChild = extenders[1];

    if (controller === undefined || firstChild === undefined || secondChild === undefined) {
      throw new Error('fixture roots missing expected topology');
    }

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.componentRef.setInput('editMode', false);
    fixture.detectChanges();

    dispatchNodeEvent(fixture, firstChild.id, 'pointerenter');
    dispatchNodeEvent(fixture, secondChild.id, 'focusin');
    expect(visibleRing(fixture, secondChild.id)).toBe(true);

    dispatchNodeEvent(fixture, secondChild.id, 'focusout');
    expect(visibleRing(fixture, firstChild.id)).toBe(true);
  });

  it('ignores stale pointerleave and clears hover when edit mode starts', () => {
    const roots = fixtureRoots();
    const controller = roots.find((node) => node.isController);
    const extenders = roots.flatMap((root) => collectNodes(root)).filter((node) => !node.isController);
    const firstChild = extenders[0];
    const secondChild = extenders[1];

    if (controller === undefined || firstChild === undefined || secondChild === undefined) {
      throw new Error('fixture roots missing expected topology');
    }

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.componentRef.setInput('selectedNodeId', null);
    fixture.componentRef.setInput('editMode', false);
    fixture.detectChanges();

    dispatchNodeEvent(fixture, firstChild.id, 'pointerenter');
    dispatchNodeEvent(fixture, secondChild.id, 'pointerenter');
    dispatchNodeEvent(fixture, firstChild.id, 'pointerleave');
    expect(visibleRing(fixture, secondChild.id)).toBe(true);

    fixture.componentRef.setInput('editMode', true);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('g.node.selected')).toBeNull();
    expect(fixture.nativeElement.querySelectorAll('path.edge.on-path')).toHaveLength(0);
    expect([...fixture.nativeElement.querySelectorAll<SVGRectElement>('rect.selection-ring')]
      .every((ring) => ring.style.display === 'none')).toBe(true);
  });

  it('sweeps disappeared hover targets and does not dim orphan forests', () => {
    const roots = fixtureRoots();
    const controller = roots.find((node) => node.isController);
    const firstChild = roots.flatMap((root) => collectNodes(root)).find((node) => !node.isController);

    if (controller === undefined || firstChild === undefined) {
      throw new Error('fixture roots missing expected topology');
    }

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();
    dispatchNodeEvent(fixture, firstChild.id, 'pointerenter');

    const controllerOnly = buildMap([], [], CONTROLLER);

    fixture.componentRef.setInput('roots', controllerOnly);
    fixture.detectChanges();

    const orphan = {...firstChild, id: 'orphan', mac: 'orphan', name: 'Orphan', parent: null, children: []};

    fixture.componentRef.setInput('roots', [...fixtureRoots(), orphan]);
    fixture.detectChanges();
    dispatchNodeEvent(fixture, orphan.id, 'pointerenter');

    expect(visibleRing(fixture, orphan.id)).toBe(true);

    dispatchNodeEvent(fixture, controller.id, 'pointerenter');
    expect(visibleRing(fixture, controller.id)).toBe(true);
  });

  it('clears hover when a node is selected', () => {
    const roots = fixtureRoots();
    const child = roots.flatMap((root) => collectNodes(root)).find((node) => !node.isController);

    if (child === undefined) {
      throw new Error('fixture roots missing child');
    }

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();
    dispatchNodeEvent(fixture, child.id, 'pointerenter');
    dispatchNodeEvent(fixture, child.id, 'click');
    fixture.componentRef.setInput('selectedNodeId', child.id);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelector('g.node.selected')).not.toBeNull();
    expect(fixture.nativeElement.querySelectorAll('path.edge.on-path').length).toBeGreaterThan(0);
    expect(visibleRing(fixture, child.id)).toBe(true);
  });

  it('marks offline nodes and re-renders on input change without throwing', () => {
    const roots = fixtureRoots();
    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', roots);
    fixture.detectChanges();

    const offlineRoots = buildMap(
      mwsNodesFromReply([{cid: 'c-off', mac: 'aa:00:00:00:00:01'}]),
      [],
      CONTROLLER,
    );

    fixture.componentRef.setInput('roots', offlineRoots);
    fixture.detectChanges();

    expect(fixture.nativeElement.querySelectorAll('g.node')).toHaveLength(2);
    expect(fixture.nativeElement.querySelector('g.node.offline')).not.toBeNull();
  });

  it('disconnects its ResizeObserver on destroy', () => {
    const disconnect = vi.fn();

    vi.stubGlobal(
      'ResizeObserver',
      class {
        public observe(): void {}
        public disconnect = disconnect;
      },
    );

    const fixture = TestBed.createComponent(MwsGraphComponent);

    fixture.componentRef.setInput('roots', fixtureRoots());
    fixture.detectChanges();
    fixture.destroy();

    expect(disconnect).toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  describe('as a column on a narrow map', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('draws a column under 640 px of map width and a tree from 640 px, in the order of the column', () => {
      const roots = withExtenders(fixtureRoots(), 3);
      const map = sizedMap({width: 800, height: 600}, roots);
      const order = collectNodes(roots[0]).map(({id}) => id);

      expect(map.element.querySelectorAll('path.trunk')).toHaveLength(0);

      map.resize(639, 600);

      expect(map.nodes().map(({id}) => id)).toEqual(order);
      expect(map.nodes().map(({x}) => x)).toEqual([90, 118, 146, 118, 118, 118]);
      expect(new Set(map.nodes().map(({y}) => y)).size).toBe(6);
      expect(map.element.querySelectorAll('path.trunk')).toHaveLength(2);
      // The line of the controller, the lowest in the drawing order, goes down to its last child.
      expect([...map.element.querySelectorAll('path.trunk')].map((path) => path.getAttribute('d')?.split(' V ')[1]))
        .toContain(String(map.nodes().at(-1)?.y));

      map.resize(640, 600);

      expect(new Set(map.nodes().map(({y}) => y)).size).toBeLessThan(6);
      expect(map.element.querySelectorAll('path.trunk')).toHaveLength(0);
    });

    it('keeps the positions arranged for the wide map and does not use them in a column', () => {
      const roots = fixtureRoots();
      const last = collectNodes(roots[0])[2].id;
      const map = sizedMap({width: 639, height: 600}, roots, {nodePositions: new Map([[last, {x: 500, y: 700}]])});

      expect(map.nodes().find(({id}) => id === last)?.x).toBe(146);

      map.resize(1280, 800);

      expect(map.nodes().find(({id}) => id === last)).toMatchObject({x: 500});
    });

    it('leaves the wide map where the person moved it when new data arrive after a column', () => {
      const roots = fixtureRoots();
      const map = sizedMap({width: 319, height: 600}, roots);

      map.resize(1280, 800);
      map.move(-70, -50);

      const view = map.view();

      map.update([...roots]);

      expect(map.view()).toEqual(view);
    });

    it('shows "Rearrange" on a wide map only', () => {
      const map = sizedMap({width: 639, height: 600}, fixtureRoots());

      expect(map.element.querySelector('.rearrange-button')).toBeNull();

      map.resize(1000, 600);

      expect(map.element.querySelector('.rearrange-button')).not.toBeNull();
    });

    it('names the button with the target "To the controller" in a column and "Fit to content" on a wide map', () => {
      const names = (element: HTMLElement): (string | null)[] => {
        const button = element.querySelector('mndw-icon[name="locate"]')?.closest('mndw-button');

        return [button?.getAttribute('aria-label') ?? null, button?.getAttribute('title') ?? null];
      };
      const map = sizedMap({width: 639, height: 600}, fixtureRoots());

      expect(names(map.element)).toEqual(['To the controller', 'To the controller']);

      map.resize(1000, 600);

      expect(names(map.element)).toEqual(['Fit to content', 'Fit to content']);
    });

    it('starts at the controller at scale 1, under "Settings" only when the button would cover the block', () => {
      const beside = sizedMap({width: 319, height: 428}, fixtureRoots(), {}, {settings: box(193, 12, 307, 52)});
      const under = sizedMap({width: 264, height: 201}, fixtureRoots(), {}, {settings: box(139, 12, 252, 52)});

      expect(beside.view()).toEqual({x: 8, y: 24, k: 1});
      expect(under.view()).toEqual({x: 8, y: 52 + 24, k: 1});
    });

    it('puts the column at its start when the blocks arrive after an empty map', () => {
      const map = sizedMap({width: 319, height: 428}, []);

      map.update(fixtureRoots());

      expect(map.view()).toEqual({x: 8, y: 24, k: 1});
    });

    it('moves a start that is still where it began when the button gets its size later, and only then', () => {
      const boxes = {settings: box(193, 12, 307, 52)};
      const map = sizedMap({width: 319, height: 428}, withExtenders(fixtureRoots(), 8), {}, boxes);

      expect(map.watched).toEqual([
        map.element,
        map.element.querySelector('.settings-button'),
        map.element.querySelector('.graph-view-controls'),
      ]);

      boxes.settings = box(139, 12, 252, 52);

      map.resize(319, 428);

      expect(map.view().y).toBe(52 + 24);

      map.move(0, -100);

      boxes.settings = box(193, 12, 307, 52);

      map.resize(319, 428);

      expect(map.view().y).toBe(52 + 24 - 100);
    });

    it('scales a chain too deep for the width down to fit it', () => {
      const map = sizedMap({width: 264, height: 400}, withChain(fixtureRoots(), 9));
      const {x, k} = map.view();

      expect(map.nodes()).toHaveLength(12);
      expect(k).toBeLessThan(1);
      expect(Math.max(...map.nodes().map((node) => x + (node.x + 90) * k))).toBeLessThanOrEqual(264);
      expect(Math.min(...map.nodes().map((node) => x + (node.x - 90) * k))).toBeGreaterThanOrEqual(0);
    });

    it('moves up and down only, from the start to the last block with room for the buttons under it', () => {
      const map = sizedMap(
        {width: 319, height: 300},
        withExtenders(fixtureRoots(), 8),
        {},
        {controls: box(120, 248, 307, 288)},
      );
      const start = map.view();

      map.move(200, 0);
      map.move(0, 5000);

      expect(map.view()).toEqual(start);

      map.move(0, -100);

      expect(map.view()).toEqual({...start, y: start.y - 100});

      map.move(0, -99999);

      expect(map.blockBottom(map.nodes().at(-1)?.id ?? '')).toBe(300 - (300 - 248 + 8));
    });

    it('moves sideways only after zooming in, and goes back to the start with "Fit"', async () => {
      const map = sizedMap({width: 319, height: 300}, withExtenders(fixtureRoots(), 8));
      const start = map.view();

      map.component.zoomIn();
      map.component.zoomIn();
      map.move(-1000, 0);

      expect(map.view().k).toBeCloseTo(1.96);
      // The column is 236 px wide at scale 1.
      expect(map.view().x).toBeCloseTo(319 - 236 * 1.96 - 8);

      map.move(1000, 0);

      expect(map.view().x).toBeCloseTo(8);

      map.component.recenter();

      await vi.waitFor(() => {
        const view = map.view();

        expect(view.x).toBeCloseTo(start.x);
        expect(view.y).toBeCloseTo(start.y);
        expect(view.k).toBeCloseTo(start.k);
      });
    });

    it('keeps the place when only the height changes, and moves back inside the limits when it must', () => {
      const map = sizedMap({width: 319, height: 300}, withExtenders(fixtureRoots(), 8));
      const start = map.view();

      map.move(0, -150);
      map.resize(319, 400);

      expect(map.view()).toEqual({...start, y: start.y - 150});

      map.move(0, -99999);
      map.resize(319, 700);

      expect(map.blockBottom(map.nodes().at(-1)?.id ?? '')).toBe(700 - 64);
    });

    it('keeps the column and the place while the tab is hidden, also when new data arrive there', () => {
      const roots = withExtenders(fixtureRoots(), 8);
      const map = sizedMap({width: 319, height: 300}, roots);

      map.move(0, -150);

      const view = map.view();

      map.resize(0, 0);

      expect(map.element.querySelectorAll('path.trunk').length).toBeGreaterThan(0);

      map.update([...roots]);
      map.resize(319, 300);

      expect(map.view()).toEqual(view);
    });

    it('starts at the controller when the map was opened in a hidden tab', () => {
      const map = sizedMap({width: 0, height: 0}, fixtureRoots());

      map.resize(319, 300);

      expect(map.element.querySelectorAll('path.trunk').length).toBeGreaterThan(0);
      expect(map.view()).toEqual({x: 8, y: 24, k: 1});
    });

    it('reaches the start with "Fit" when new data arrive on the way', async () => {
      const roots = withExtenders(fixtureRoots(), 8);
      const map = sizedMap({width: 319, height: 300}, roots);
      const start = map.view();

      map.move(0, -500);

      const from = map.view().y;

      map.component.recenter();

      await vi.waitFor(() => expect(map.view().y).not.toBe(from), {interval: 5});

      map.update([...roots]);

      await vi.waitFor(() => expect(map.view()).toEqual(start));
    });

    it('lays out again and goes back to the start when the width changes', () => {
      const map = sizedMap({width: 319, height: 300}, withChain(fixtureRoots(), 4));
      const wide = map.nodes()[1].x;

      map.move(0, -150);
      map.resize(264, 300);

      expect(map.nodes()[1].x).toBeLessThan(wide);
      expect(map.view()).toEqual({x: 8, y: 24, k: 1});
    });

    it('leaves the view and the blocks where they are when a node gets a client or goes offline', () => {
      const roots = withExtenders(fixtureRoots(), 8);
      const map = sizedMap({width: 319, height: 300}, roots);
      const [, , , first, second] = collectNodes(roots[0]);

      map.move(0, -150);

      const view = map.view();
      const secondY = map.nodes().find(({id}) => id === second.id)?.y ?? 0;

      first.clients = [
        {mac: '02:00:00:00:00:01', name: 'Client', ip: null, uptime: null, lastSeen: null, connection: 'wifi'} as never,
      ];

      map.update([...roots]);

      expect(map.view()).toEqual(view);
      expect(map.nodes().find(({id}) => id === second.id)?.y).toBe(secondY);

      first.isOnline = false;

      map.update([...roots]);

      expect(map.view()).toEqual(view);
      expect(map.nodes().find(({id}) => id === second.id)?.y).toBe(secondY);
    });

    it('draws the blocks again for a larger text size: higher, wider, and with wider gaps', () => {
      const roots = withExtenders(fixtureRoots(), 2);
      const map = sizedMap({width: 319, height: 600}, roots);
      const heights = (): number[] => [...new Set(map.nodes().map(({height}) => height))];
      const gaps =
        (): number[] => [...new Set(map.nodes().slice(1).map(({y}, index) => y - (map.nodes()[index]?.y ?? 0)))];

      expect(heights()).toEqual([48]);
      expect(gaps()).toEqual([70]);

      document.documentElement.style.fontSize = '32px';

      try {
        map.resize(319, 600);

        expect(heights()).toEqual([96]);
        expect(gaps()).toEqual([140]);
        expect(map.element.querySelector('rect.node-body')?.getAttribute('width')).toBe('206');
        expect(map.element.querySelector('g.node text.status-line')?.getAttribute('y')).toBe(
          String(NODE_CARD_TOP + nodeLineY(0, 2)),
        );
      } finally {
        document.documentElement.style.fontSize = '';
      }

      map.resize(319, 600);

      expect(heights()).toEqual([48]);
      expect(map.element.querySelector('rect.node-body')?.getAttribute('width')).toBe('180');
    });

    it('draws the links and their labels to the block at the width it has at a larger text size', () => {
      withRootFontSize(
        '32px',
        () => {
          const column = sizedMap({width: 319, height: 900}, fixtureRoots());
          const [controller, ...children] = column.nodes();
          const labelOf = (id: string): number =>
            Number(column.element.querySelector(`text.edge-label[data-target-id="${id}"]`)?.getAttribute('x'));
          const ends = [...column.element.querySelectorAll('path.edge')].map((path) =>
            path.getAttribute('d')?.split(' H ')[1]
          );
          const trunk = column.element.querySelector('path.trunk')?.getAttribute('d')?.split(' ')[1];

          // Half of the width of the block is 103 px; the line of a column runs 8 px inside the left side of the parent.
          expect(children.map(({id}) => labelOf(id))).toEqual(children.map(({x}) => x - 103));
          expect(ends).toEqual(children.map(({x}) => String(x - 103)));
          expect(trunk).toBe(String(controller.x - 103 + 8));

          const tree = sizedMap({width: 1280, height: 900}, fixtureRoots());

          for (
            const node of tree.nodes().filter(({id}) =>
              tree.element.querySelector(`text.edge-label[data-target-id="${id}"]`)
            )
          ) {
            expect(
              Number(tree.element.querySelector(`text.edge-label[data-target-id="${node.id}"]`)?.getAttribute('x')),
            ).toBe(node.x - 103);
          }
        },
      );
    });

    it('keeps the room above the first block for "controller" as large as the text', () => {
      withRootFontSize(
        '32px',
        () => {
          const beside = sizedMap({width: 319, height: 900}, fixtureRoots(), {}, {settings: box(240, 12, 307, 52)});
          const under = sizedMap({width: 319, height: 900}, fixtureRoots(), {}, {settings: box(139, 12, 252, 52)});

          expect(beside.view()).toEqual({x: 8, y: 48, k: 1});
          expect(under.view()).toEqual({x: 8, y: 52 + 48, k: 1});
        },
      );
    });

    it('spaces the levels of the wide map for the text size, too', () => {
      const levelGap = (): number => {
        const map = sizedMap({width: 1280, height: 800}, fixtureRoots());
        const rows = [...new Set(map.nodes().map(({y}) => y))].sort((a, b) => a - b);

        return (rows[1] ?? 0) - (rows[0] ?? 0);
      };

      expect(levelGap()).toBe(120);

      document.documentElement.style.fontSize = '32px';

      try {
        expect(levelGap()).toBe(160);
      } finally {
        document.documentElement.style.fontSize = '';
      }
    });

    it('finishes editing before it turns narrow: nothing is saved, and the column comes with "Done"', () => {
      const map = sizedMap({width: 800, height: 600}, fixtureRoots(), {editMode: true});
      const emitted = vi.fn();

      map.component.nodePositionChanged.subscribe(emitted);
      map.component.doneEditingRequested.subscribe(emitted);
      map.component.editModeToggled.subscribe(emitted);
      map.resize(500, 600);

      expect(new Set(map.nodes().map(({x}) => x)).size).toBe(1);
      expect(map.element.querySelector('[aria-label="Done"]')).not.toBeNull();
      expect(emitted).not.toHaveBeenCalled();

      map.update(undefined, {editMode: false});

      expect(map.nodes().map(({x}) => x)).toEqual([90, 118, 146]);
      expect(map.element.querySelector('.rearrange-button')).toBeNull();
      expect(map.view()).toEqual({x: 8, y: 24, k: 1});
    });

    it('moves the block with the keyboard focus clear of "Settings" and sideways, and leaves it there', () => {
      const roots = withExtenders(fixtureRoots(), 8);
      const map = sizedMap({width: 264, height: 400}, roots, {}, {settings: box(139, 12, 252, 52)});
      const [first, second] = map.nodes();
      const topOf = (y: number): number => map.view().y + (y - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2) * map.view().k;

      map.move(0, -99999);
      map.focus(second.id, true);

      expect(topOf(second.y)).toBeCloseTo(52 + 8);

      const view = map.view();

      map.update([...roots]);

      expect(map.view()).toEqual(view);

      map.component.zoomIn();
      map.move(-99999, 0);
      map.focus(first.id, true);

      expect(map.view().x + (first.x - 90) * map.view().k).toBeCloseTo(0);
    });

    it('moves the block with the keyboard focus into view, but not the one under a tap', () => {
      const roots = withExtenders(fixtureRoots(), 8);
      const map = sizedMap({width: 319, height: 300}, roots);
      const last = map.nodes().at(-1)?.id ?? '';
      const start = map.view();

      map.focus(last, false);

      expect(map.view()).toEqual(start);

      map.focus(last, true);

      expect(map.blockBottom(last)).toBeLessThanOrEqual(300 - 64);
      expect(map.view().y).toBeLessThan(start.y);

      const view = map.view();

      map.update([...roots]);

      expect(map.view()).toEqual(view);
    });
  });
});

describe('mws-graph d3 stylesheet', () => {
  it('stays global: no source file names it as a quoted stylesheet path', () => {
    const svgSheet = resolve(GRAPH_SVG_STYLES_PATH);
    const referenced = readdirSync('src', {recursive: true, encoding: 'utf8'})
      .filter((file) => file.endsWith('.ts'))
      .flatMap((file) => {
        const path = resolve('src', file);

        // Copy of the component-style detection in compileScss, frontend/angular-compiler/src/index.ts:358.
        // Keep the two in step: if the compiler's rule changes, this guard must change with it.
        return [...readFileSync(path, 'utf8').matchAll(/['"]([^'"]+\.scss)['"]/g)]
          .map(([, reference]) => resolve(path, '..', reference));
      });

    expect(referenced).not.toContain(svgSheet);
    expect(graphSvgStyles).toMatch(/^\.mws-page \.mws-graph \{/m);
  });

  it('shows the grab cursor over nodes in edit mode', () => {
    expect(graphSvgStyles).toMatch(/mws-map-graph\.editing \.mws-graph \.node\s*\{[^}]*cursor:\s*grab;/s);
  });

  it('keeps d3 node and edge rules out of the encapsulated component sheet', () => {
    expect(graphStyles).not.toMatch(/\.edge\b|rect\.node-body/);
  });

  it('draws the busy border in the critical color and lets selection keep its shadow', () => {
    expect(graphSvgStyles).toMatch(
      /&\.load-high rect\.node-body\s*\{[^}]*stroke:\s*var\(--mndw-util-critical\);[^}]*stroke-width:\s*3;/s,
    );
    expect(graphSvgStyles).toMatch(
      /&\.load-high\.on-path rect\.node-body\s*\{[^}]*filter:\s*drop-shadow\(0 0 4px var\(--mndw-accent\)\);[^}]*\}/s,
    );
    expect(graphSvgStyles).toMatch(
      /&\.load-high\.selected rect\.node-body\s*\{[^}]*filter:\s*drop-shadow\(0 0 6px var\(--mndw-accent\)\);[^}]*\}/s,
    );
  });
});

function collectNodes(root: MwsNode): MwsNode[] {
  return [root, ...root.children.flatMap((link) => collectNodes(link.node))];
}

/** Runs a test step with another font size at the root of the page, as a person's text size setting does. */
function withRootFontSize(size: string, run: () => void): void {
  document.documentElement.style.fontSize = size;

  try {
    run();
  } finally {
    document.documentElement.style.fontSize = '';
  }
}

const CLIENT = {
  mac: '02:00:00:00:00:01',
  name: 'Client',
  registered: false,
  ip: null,
  uptime: null,
  lastSeen: null,
  connection: 'wifi',
  port: null,
  speed: null,
  active: true,
} as const;

function firstExtender(roots: MwsNode[]): MwsNode {
  const extender = collectNodes(roots[0]).find((node) => !node.isController);

  if (extender === undefined) {
    throw new Error('fixture roots missing an extender');
  }

  return extender;
}

/**
 * Gives an extender the first `count` marks, in the order the map draws them: update, alert, telemetry, remote
 * control. The alert and the extra features come in as inputs of the map.
 */
function addMarks(extender: MwsNode, count: number): void {
  extender.fw = '1.0';
  extender.fwAvailable = '2.0';
  extender.mwsdStatus = count >= 3 ? {state: 'stale', lastTelemetryAt: null} : undefined;
  extender.persistentSession = count >= 4 ? false : undefined;
}

function nodeElement(
  fixture: ReturnType<typeof TestBed.createComponent<MwsGraphComponent>>,
  id: string,
): SVGGElement | null {
  return fixture.nativeElement.querySelector(`g.node[data-node-id="${id}"]`);
}

function nodeY(
  fixture: ReturnType<typeof TestBed.createComponent<MwsGraphComponent>>,
  id: string,
): number {
  const transform = nodeElement(fixture, id)?.getAttribute('transform') ?? '';
  const [, , y = '0'] = /translate\(([-\d.]+),([-\d.]+)\)/.exec(transform) ?? [];

  return Number(y);
}

function visibleRing(
  fixture: ReturnType<typeof TestBed.createComponent<MwsGraphComponent>>,
  id: string,
): boolean {
  return nodeElement(fixture, id)?.querySelector<SVGRectElement>('rect.selection-ring')?.style.display !== 'none';
}

function dispatchNodeEvent(
  fixture: ReturnType<typeof TestBed.createComponent<MwsGraphComponent>>,
  id: string,
  type: string,
): void {
  const node = nodeElement(fixture, id);

  if (node === null) {
    throw new Error(`node ${id} not found`);
  }

  node.dispatchEvent(new Event(type, {bubbles: true}));
}

const box = (left: number, top: number, right: number, bottom: number): DOMRect =>
  ({left, top, right, bottom, width: right - left, height: bottom - top}) as DOMRect;

/** More extenders, each one with the controller as parent. */
function withExtenders(roots: MwsNode[], count: number): MwsNode[] {
  const [controller] = roots;
  const template = collectNodes(controller)[1];

  for (let index = 0; index < count; index += 1) {
    const id = `extra-${index}`;

    controller.children.push({
      type: 'wired',
      node: {...template, id, mac: id, name: id, children: [], clients: [], parent: {type: 'wired', node: controller}},
    });
  }

  return roots;
}

/** A chain of extenders under the last node. */
function withChain(roots: MwsNode[], count: number): MwsNode[] {
  let parent = collectNodes(roots[0]).at(-1) as MwsNode;
  const template = parent;

  for (let index = 0; index < count; index += 1) {
    const id = `deep-${index}`;
    const node: MwsNode = {...template, id, mac: id, name: id, children: [], clients: [],
      parent: {type: 'wired', node: parent}};

    parent.children.push({type: 'wired', node});

    parent = node;
  }

  return roots;
}

/**
 * A map of the given size, with the observer the test fires and the boxes the browser would report. The boxes
 * default to none, as in a runner without layout.
 */
function sizedMap(
  size: {width: number; height: number},
  roots: MwsNode[],
  inputs: Record<string, unknown> = {},
  boxes: {settings?: DOMRect; controls?: DOMRect} = {},
) {
  let observed: ResizeObserverCallback = () => undefined;
  const watched: Element[] = [];

  vi.stubGlobal(
    'ResizeObserver',
    class {
      public constructor(callback: ResizeObserverCallback) {
        observed = callback;
      }

      public observe(target: Element): void {
        watched.push(target);
      }

      public disconnect(): void {}
    },
  );

  const fixture = TestBed.createComponent(MwsGraphComponent);
  const element = fixture.nativeElement as HTMLElement;
  const stub = (target: Element | null, rect: () => DOMRect | undefined): void => {
    if (target !== null) {
      vi.spyOn(target, 'getBoundingClientRect').mockImplementation(() => rect() ?? box(0, 0, 0, 0));
    }
  };

  Object.defineProperties(
    element,
    {
      clientWidth: {configurable: true, get: () => size.width},
      clientHeight: {configurable: true, get: () => size.height},
    },
  );
  vi.spyOn(element, 'getBoundingClientRect').mockImplementation(() => box(0, 0, size.width, size.height));
  stub(element.querySelector('.settings-button'), () => boxes.settings);
  stub(element.querySelector('.graph-view-controls'), () => boxes.controls);

  fixture.componentRef.setInput('roots', roots);

  for (const [name, value] of Object.entries(inputs)) {
    fixture.componentRef.setInput(name, value);
  }

  fixture.detectChanges();

  const view = (): {x: number; y: number; k: number} => {
    const [, x, y, k] = /translate\(([-\d.]+),([-\d.]+)\) scale\(([-\d.]+)\)/
      .exec(element.querySelector('svg > g')?.getAttribute('transform') ?? '') ?? [];

    return {x: Number(x), y: Number(y), k: Number(k)};
  };
  const nodes = (): {id: string; x: number; y: number; height: number}[] =>
    [...element.querySelectorAll<SVGGElement>('g.node')].map((node) => {
      const [, x, y] = /translate\(([-\d.]+),([-\d.]+)\)/.exec(node.getAttribute('transform') ?? '') ?? [];

      return {
        id: node.dataset.nodeId ?? '',
        x: Number(x),
        y: Number(y),
        height: Number(node.querySelector('rect.node-body')?.getAttribute('height')),
      };
    });

  return {
    fixture,
    element,
    watched,
    component: fixture.componentInstance,
    view,
    nodes,
    resize: (width: number, height: number): void => {
      size.width = width;
      size.height = height;

      observed([], {} as ResizeObserver);
      fixture.detectChanges();
    },
    update: (next?: MwsNode[], more: Record<string, unknown> = {}): void => {
      fixture.componentRef.setInput('roots', next ?? roots);

      for (const [name, value] of Object.entries(more)) {
        fixture.componentRef.setInput(name, value);
      }

      fixture.detectChanges();
    },
    /** A swipe of the column by this many pixels, through the same limits a finger meets. */
    move: (dx: number, dy: number): void => {
      const zoom = (fixture.componentInstance as unknown as {zoom: d3.ZoomBehavior<SVGSVGElement, unknown>}).zoom;
      const {k} = view();

      zoom.translateBy(
        d3.select(element.querySelector<SVGSVGElement>('svg') as SVGSVGElement),
        dx / k,
        dy / k,
        new Event('touchmove'),
      );
    },
    /** Focus on a block; `visible` is what the browser says for a key, and not for a tap. */
    focus: (id: string, visible: boolean): void => {
      const node = [...element.querySelectorAll<SVGGElement>('g.node')].find((entry) => entry.dataset.nodeId === id);

      if (node !== undefined) {
        vi.spyOn(node, 'matches').mockImplementation((selector) => selector === ':focus-visible' && visible);
      }

      dispatchNodeEvent(fixture, id, 'focusin');
    },
    /** Where the bottom of a block is in the map. */
    blockBottom: (id: string): number => {
      const node = nodes().find((entry) => entry.id === id);
      const {y, k} = view();

      return y + ((node?.y ?? 0) - DEFAULT_LAYOUT_CONFIG.nodeHeight / 2 + (node?.height ?? 0)) * k;
    },
  };
}
