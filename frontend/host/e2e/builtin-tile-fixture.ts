/* eslint id-blacklist: 0 */
import '@mndw/sdk/tokens.css';
import '@mndw/ui/styles.css';
import 'gridstack/dist/gridstack.min.css';
import {defineMndwUi} from '@mndw/ui';
import {GridStack} from 'gridstack';
import {mount as mountSvelte} from 'svelte';
import {Observable, of} from 'rxjs';
import type {
  PluginContext,
  PluginInstance,
  RciQuery,
  TileAction,
  TileSize as WidgetTileSize,
  WidgetPluginContext,
} from '@mndw/sdk';
import {
  type TestCatalog,
  type TestPluginContext,
  createTestI18n,
  createTestInterfaceReplies,
  createTestPluginContext,
} from '@mndw/sdk/testing';
import OverlayHost from '../src/components/overlay/OverlayHost.svelte';
import {createTileHeader} from '../src/dashboard/tile-header.js';
import {createTileSizeSource} from '../src/dashboard/tile-size.js';
import {createOverlayRuntime} from '../src/services/overlay/overlay-manager.svelte.js';
import '../src/styles/global.css';
import clientsManifest from '../../../plugins/builtin/clients-widget/manifest.json';
import clientsCatalog from '../../../plugins/builtin/clients-widget/i18n/en.json';
import * as clientsWidget from '../../../plugins/builtin/clients-widget/src/index.js';
import clockManifest from '../../../plugins/builtin/clock-widget/manifest.json';
import clockCatalog from '../../../plugins/builtin/clock-widget/i18n/en.json';
import * as clockWidget from '../../../plugins/builtin/clock-widget/src/index.js';
import deviceInfoManifest from '../../../plugins/builtin/device-info-widget/manifest.json';
import deviceInfoCatalog from '../../../plugins/builtin/device-info-widget/i18n/en.json';
import * as deviceInfoWidget from '../../../plugins/builtin/device-info-widget/src/index.js';
import dnsManifest from '../../../plugins/builtin/dns-lookup-widget/manifest.json';
import dnsCatalog from '../../../plugins/builtin/dns-lookup-widget/i18n/en.json';
import * as dnsWidget from '../../../plugins/builtin/dns-lookup-widget/src/index.js';
import eventLoggerManifest from '../../../plugins/builtin/event-logger-widget/manifest.json';
import eventLoggerCatalog from '../../../plugins/builtin/event-logger-widget/i18n/en.json';
import * as eventLoggerWidget from '../../../plugins/builtin/event-logger-widget/src/index.js';
import internetManifest from '../../../plugins/builtin/internet-widget/manifest.json';
import internetCatalog from '../../../plugins/builtin/internet-widget/i18n/en.json';
import * as internetWidget from '../../../plugins/builtin/internet-widget/src/index.js';
import portsManifest from '../../../plugins/builtin/ports-widget/manifest.json';
import portsCatalog from '../../../plugins/builtin/ports-widget/i18n/en.json';
import * as portsWidget from '../../../plugins/builtin/ports-widget/src/index.js';
import temperatureManifest from '../../../plugins/builtin/temperature-widget/manifest.json';
import temperatureCatalog from '../../../plugins/builtin/temperature-widget/i18n/en.json';
import * as temperatureWidget from '../../../plugins/builtin/temperature-widget/src/index.js';
import txRxManifest from '../../../plugins/builtin/tx-rx-chart-widget/manifest.json';
import txRxCatalog from '../../../plugins/builtin/tx-rx-chart-widget/i18n/en.json';
import txRxCatalogRu from '../../../plugins/builtin/tx-rx-chart-widget/i18n/ru.json';
import * as txRxWidget from '../../../plugins/builtin/tx-rx-chart-widget/src/index.js';

interface TileSize {
  w: number;
  h: number;
  minW?: number;
  minH?: number;
}

interface WidgetModule {
  createInstance(container: HTMLElement, context: PluginContext): PluginInstance | Promise<PluginInstance>;
}

interface BuiltinWidget {
  name: string;
  label: string;
  size: TileSize;
  catalog: TestCatalog;
  module: WidgetModule;
}

interface HarnessState {
  ready: boolean;
  name: string;
  layout: 'desktop' | 'mobile';
  size: {w: number; h: number};
  chart: {
    width: number;
    height: number;
    plotWidth: number | null;
    labels: Array<{text: string; left: number; top: number; width: number; height: number}>;
  } | null;
}

declare global {
  interface Window {
    builtinTileHarness?: HarnessState;
  }
}

const widgets: BuiltinWidget[] = [
  {
    name: clientsManifest.name,
    label: clientsManifest.label,
    size: clientsManifest.size,
    catalog: clientsCatalog,
    module: clientsWidget,
  },
  {
    name: clockManifest.name,
    label: clockManifest.label,
    size: clockManifest.size,
    catalog: clockCatalog,
    module: clockWidget,
  },
  {
    name: deviceInfoManifest.name,
    label: deviceInfoManifest.label,
    size: deviceInfoManifest.size,
    catalog: deviceInfoCatalog,
    module: deviceInfoWidget,
  },
  {
    name: dnsManifest.name,
    label: dnsManifest.label,
    size: dnsManifest.size,
    catalog: dnsCatalog,
    module: dnsWidget,
  },
  {
    name: eventLoggerManifest.name,
    label: eventLoggerManifest.label,
    size: eventLoggerManifest.size,
    catalog: eventLoggerCatalog,
    module: eventLoggerWidget,
  },
  {
    name: internetManifest.name,
    label: internetManifest.label,
    size: internetManifest.size,
    catalog: internetCatalog,
    module: internetWidget,
  },
  {
    name: portsManifest.name,
    label: portsManifest.label,
    size: portsManifest.size,
    catalog: portsCatalog,
    module: portsWidget,
  },
  {
    name: temperatureManifest.name,
    label: temperatureManifest.label,
    size: temperatureManifest.size,
    catalog: temperatureCatalog,
    module: temperatureWidget,
  },
  {
    name: txRxManifest.name,
    label: txRxManifest.label,
    size: txRxManifest.size,
    catalog: txRxCatalog,
    module: txRxWidget,
  },
];

function queryValue(query: RciQuery, highTraffic: boolean): object {
  if (query.path === 'show.clock.date') {
    return {year: 2026, month: 12, day: 22, hour: 12, min: 30, sec: 0, msec: 0};
  }

  if (query.path === 'show.device-list') {
    return {host: []};
  }

  if (query.path === 'show.interface.rrd') {
    const now = Math.floor(new Date(2026, 11, 22, 12, 30).getTime() / 1000);
    const values = highTraffic ? [0, 500_000_000, 1_000_000_000] : [0, 12_000, 24_000, 36_000, 48_000, 72_000];

    return {data: values.map((value, index) => ({t: now - (values.length - index - 1) * 60, v: value}))};
  }

  return {};
}

async function createContext(
  widgetName: string,
  catalog: TestCatalog,
  locale: string,
  highTraffic: boolean,
): Promise<TestPluginContext<WidgetPluginContext>> {
  const interfaceReplies = createTestInterfaceReplies({
    show: {GigabitEthernet1: {id: 'GigabitEthernet1', type: 'GigabitEthernet', traits: ['Ip']}},
    sc: {GigabitEthernet1: {description: 'LAN'}},
  });
  const context = createTestPluginContext({
    kind: 'widget',
    i18n: createTestI18n(catalog, locale),
    events: true,
    device: {
      interfaces: {replies: interfaceReplies},
      rci: {
        queue: (request: RciQuery | RciQuery[]) => {
          const queries = Array.isArray(request) ? request : [request];
          const replies = queries.map((query) => queryValue(query, highTraffic));

          return of(Array.isArray(request) ? replies : replies[0]) as never;
        },
      },
    },
    telemetry: {
      fetchProjected: () =>
        Promise.resolve({
          keys: {
            cpu: {
              label: 'CPU',
              supported: true,
              unit: 'percent',
              points: [{time: 1000, value: 31}],
              segments: [{data: [{time: 1000, value: 31}]}],
              bands: [],
              valueDomain: {min: 0, max: 100},
            },
            ram: {
              label: 'RAM',
              supported: true,
              unit: 'percent',
              points: [{time: 1000, value: 42}],
              segments: [{data: [{time: 1000, value: 42}]}],
              bands: [],
              valueDomain: {min: 0, max: 100},
            },
            temp: {
              label: 'CPU',
              supported: true,
              unit: 'celsius',
              points: [{time: 1000, value: 52}],
              segments: [{data: [{time: 1000, value: 52}]}],
              bands: [],
              valueDomain: {min: 40, max: 80},
            },
          },
          gathering: {enabled: true},
          sessionConfigured: true,
        } as never),
    },
  });

  if (widgetName === 'tx-rx-chart-widget') {
    await context.context.storage.instance.set('tx-rx-rrd-chart-interface', 'GigabitEthernet1');
  }

  return context;
}

function pageShell(layout: 'desktop' | 'mobile'): {content: HTMLElement; target: HTMLElement; grid?: GridStack} {
  const app = document.getElementById('app');

  if (app === null) {
    throw new Error('Builtin tile app root is missing');
  }

  const shell = document.createElement('div');
  const header = document.createElement('header');
  const shellBody = document.createElement('div');
  const sidebar = document.createElement('nav');
  const content = document.createElement('main');
  const dashboard = document.createElement('section');

  shell.className = 'mndw-app-shell';
  header.className = 'mndw-header';
  header.style.height = '48px';
  header.textContent = 'mndw';
  shellBody.className = 'mndw-app-shell__body';
  sidebar.className = 'mndw-sidebar';
  content.className = 'mndw-app-shell__content';
  dashboard.className = 'mndw-dashboard-page';

  shellBody.append(sidebar, content);
  shell.append(header, shellBody);
  app.replaceChildren(shell);
  content.append(dashboard);

  if (layout === 'mobile') {
    const scroll = document.createElement('div');
    const tiles = document.createElement('div');
    const tile = document.createElement('div');

    scroll.className = 'mndw-mobile-dashboard-scroll';
    tiles.className = 'mndw-mobile-dashboard';
    tile.className = 'mndw-mobile-tile';

    tiles.append(tile);
    scroll.append(tiles);
    dashboard.append(scroll);

    return {content, target: tile};
  }

  const wrapper = document.createElement('div');
  const scroll = document.createElement('div');
  const gridRoot = document.createElement('div');

  wrapper.className = 'mndw-dashboard__grid-wrapper';
  scroll.className = 'mndw-grid-scroll';
  gridRoot.className = 'grid-stack';

  scroll.append(gridRoot);
  wrapper.append(scroll);
  dashboard.append(wrapper);

  const grid = GridStack.init({column: 12, cellHeight: 60, margin: 10, animate: false, float: false}, gridRoot);

  return {content, target: gridRoot, grid};
}

async function nextFrames(count: number): Promise<void> {
  for (let frame = 0; frame < count; frame += 1) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
}

async function mountWidget(): Promise<void> {
  const query = new URLSearchParams(location.search);
  const widgetName = query.get('widget');
  const layout = query.get('layout') === 'mobile' ? 'mobile' : 'desktop';
  const locale = query.get('locale') ?? 'en';
  const highTraffic = query.get('traffic') === 'high';
  const widget = widgets.find((entry) => entry.name === widgetName);

  if (widget === undefined) {
    throw new Error(`Unknown builtin widget: ${widgetName ?? '(missing)'}`);
  }

  const size = {
    w: widget.size.minW ?? widget.size.w,
    h: widget.size.minH ?? widget.size.h,
  };
  const shell = pageShell(layout);
  const frame = document.createElement('div');
  const body = document.createElement('div');
  const mount = document.createElement('div');
  const overlayRuntime = createOverlayRuntime();
  const overlayTarget = document.createElement('div');

  frame.className = 'mndw-grid-tile';
  body.className = 'mndw-grid-tile__body';
  mount.className = 'mndw-grid-tile__mount';

  body.append(mount);
  frame.append(body);
  document.body.append(overlayTarget);
  mountSvelte(OverlayHost, {target: overlayTarget, props: {runtime: overlayRuntime}});

  const header = createTileHeader({
    id: `${widget.name}:1`,
    pluginName: widget.name,
    label: widget.label,
    onRemove: (): void => {},
    hostT: (key): string => key === 'dashboard.more-actions' ? 'More actions' : 'Remove tile',
    overlayRuntime,
  });
  const headerMount = header.createMount();

  header.setTitle(widget.label);
  frame.prepend(header.element);

  if (layout === 'mobile') {
    shell.target.append(frame);
  } else {
    if (shell.grid === undefined) {
      throw new Error('Desktop tile grid was not initialized');
    }

    const gridItem = shell.grid.addWidget({id: `${widget.name}:1`, x: 0, y: 0, w: size.w, h: size.h});

    gridItem.querySelector('.grid-stack-item-content')?.append(frame);
  }

  const catalog = widget.name === 'tx-rx-chart-widget' && locale === 'ru' ? txRxCatalogRu : widget.catalog;
  const sizeSource = createTileSizeSource({mount, layout: layout === 'mobile' ? 'mobile' : 'grid'});

  sizeSource.update({grid: layout === 'mobile' ? null : size});

  const fixture = await createContext(widget.name, catalog, locale, highTraffic);
  const context = Object.create(fixture.context) as PluginContext;

  Object.defineProperties(
    context,
    {
      setTileTitle: {enumerable: true, value: (title: string): void => header.setTitle(title)},
      tile: {
        enumerable: true,
        value: {
          setTitle: (title: string): void => header.setTitle(title),
          setActions: (actions: readonly TileAction[]): void => {
            headerMount.setActions(actions);
          },
          useHeaderSlot: (): HTMLElement => headerMount.useHeaderSlot(),
          fitHeight: (): void => headerMount.fitHeight(),
          get size(): WidgetTileSize {
            return sizeSource.getSize();
          },
          size$: new Observable<WidgetTileSize>((subscriber) => {
            subscriber.next(sizeSource.getSize());

            return sizeSource.subscribe((next) => subscriber.next(next));
          }),
        },
      },
    },
  );

  Object.freeze(context);

  await widget.module.createInstance(mount, context);
  await nextFrames(3);

  const chart = mount.querySelector('mndw-line-chart');
  const chartRect = chart?.getBoundingClientRect();
  const plot = chart?.shadowRoot?.querySelector<SVGRectElement>('rect[style*="crosshair"]');
  const chartLabels = chart?.shadowRoot === null || chart?.shadowRoot === undefined
    ? []
    : [...chart.shadowRoot.querySelectorAll('svg text')].map((label) => {
      const rect = label.getBoundingClientRect();

      return {text: label.textContent?.trim() ?? '', left: rect.left, top: rect.top, width: rect.width,
        height: rect.height};
    });

  window.builtinTileHarness = {
    ready: true,
    name: widget.name,
    layout,
    size,
    chart: chartRect === undefined
      ? null
      : {
        width: chartRect.width,
        height: chartRect.height,
        plotWidth: plot === null || plot === undefined ? null : Number(plot.getAttribute('width')),
        labels: chartLabels,
      },
  };
}

async function mountHostHeader(): Promise<void> {
  const shell = pageShell('desktop');

  if (shell.grid === undefined) {
    throw new Error('Host header fixture grid was not initialized');
  }

  const frame = document.createElement('div');
  const body = document.createElement('div');
  const overlayRuntime = createOverlayRuntime();
  const overlayTarget = document.createElement('div');
  const gridItem = shell.grid.addWidget({id: 'host-header:1', x: 0, y: 0, w: 2, h: 2});

  frame.className = 'mndw-grid-tile';
  body.className = 'mndw-grid-tile__body';

  frame.append(body);
  gridItem.querySelector('.grid-stack-item-content')?.append(frame);
  document.body.append(overlayTarget);
  mountSvelte(OverlayHost, {target: overlayTarget, props: {runtime: overlayRuntime}});

  const header = createTileHeader({
    id: 'host-header:1',
    pluginName: 'host-header',
    label: 'Header',
    onRemove: (): void => {},
    hostT: (key): string => key === 'dashboard.more-actions' ? 'More actions' : 'Remove tile',
    overlayRuntime,
  });
  const headerMount = header.createMount();

  header.setTitle('Header');
  headerMount.setActions([
    {id: 'first', icon: 'settings', label: 'First action', onClick: (): void => {}},
    {id: 'second', icon: 'refresh-cw', label: 'Second action', onClick: (): void => {}},
  ]);
  frame.prepend(header.element);

  await nextFrames(3);

  window.builtinTileHarness = {
    ready: true,
    name: 'host-header',
    layout: 'desktop',
    size: {w: 2, h: 2},
    chart: null,
  };
}

defineMndwUi();

if (new URLSearchParams(location.search).get('hostHeader') === 'true') {
  void mountHostHeader();
} else {
  void mountWidget();
}
