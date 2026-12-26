/* eslint id-blacklist: 0 */
import '@mndw/sdk/tokens.css';
import '@mndw/ui/styles.css';
import 'gridstack/dist/gridstack.min.css';
import {defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import {GridStack} from 'gridstack';
import {mount as mountSvelte} from 'svelte';
import OverlayHost from '../src/components/overlay/OverlayHost.svelte';
import {createTileHeader} from '../src/dashboard/tile-header.js';
import {createTileFitHandler} from '../src/dashboard/tile-fit.js';
import {createOverlayRuntime} from '../src/services/overlay/overlay-manager.svelte.js';
import '../src/styles/global.css';

interface FixtureGeometry {
  x: number | undefined;
  y: number | undefined;
  w: number | undefined;
  h: number | undefined;
}

interface TileHeaderFixture {
  geometry: () => FixtureGeometry;
  savedHeight: () => number | null;
  setContentHeight: (height: number) => void;
  setActions: (labels: string[]) => void;
}

declare global {
  interface Window {
    tileHeaderFixture: TileHeaderFixture;
  }
}

defineMndwUi({iconSpriteUrl});

const overlayRuntime = createOverlayRuntime();
const overlayTarget = document.createElement('div');

document.body.append(overlayTarget);
mountSvelte(OverlayHost, {target: overlayTarget, props: {runtime: overlayRuntime}});

const gridRoot = document.getElementById('grid');

if (!(gridRoot instanceof HTMLElement)) {
  throw new Error('Tile header fixture grid root is missing');
}

const grid = GridStack.init(
  {
    column: 12,
    cellHeight: 60,
    margin: 10,
    animate: false,
    float: false,
    draggable: {
      handle: '.mndw-grid-tile__header',
      cancel: '.mndw-grid-tile__actions, .mndw-grid-tile__slot',
    },
    resizable: {handles: 'se'},
  },
  gridRoot,
);

const item = grid.addWidget({id: 'fixture:1', x: 0, y: 0, w: 6, h: 3, minW: 4, minH: 2});
const peerId = 'fixture:2';
const peer = grid.addWidget({id: peerId, x: 6, y: 0, w: 6, h: 3});
const peerContent = peer.querySelector<HTMLElement>('.grid-stack-item-content');

if (peerContent !== null) {
  peerContent.textContent = 'Drop target';
}

const frame = document.createElement('div');
const body = document.createElement('div');
const mount = document.createElement('div');
const content = document.createElement('div');

frame.className = 'mndw-grid-tile';
body.className = 'mndw-grid-tile__body';
mount.className = 'mndw-grid-tile__mount';
content.style.height = '480px';
content.textContent = 'Fixture content';

mount.append(content);
body.append(mount);

const header = createTileHeader({
  id: 'fixture:1',
  pluginName: 'tile-fixture',
  label: 'Tile fit fixture',
  onRemove: (): void => {},
  hostT: (key): string => key === 'dashboard.more-actions' ? 'More actions' : 'Remove tile',
  overlayRuntime,
});

frame.append(header.element, body);
item.querySelector('.grid-stack-item-content')?.append(frame);

const controller = {id: 'fixture:1', mount, fitHeightHandler: undefined as (() => void) | undefined};
const fitHeightHandler = createTileFitHandler({
  controller,
  grid,
  item,
  isControllerCurrent: (): boolean => controller.fitHeightHandler !== undefined,
});

controller.fitHeightHandler = fitHeightHandler;

const headerMount = header.createMount((): void => {
  controller.fitHeightHandler?.();
});

headerMount.setActions([
  {
    id: 'fit-height',
    icon: 'settings',
    label: 'Fit height to content',
    onClick: (): void => headerMount.fitHeight(),
  },
  {
    id: 'refresh',
    icon: 'refresh-cw',
    label: 'Second action',
    onClick: (): void => {},
  },
  {
    id: 'details',
    icon: 'settings',
    label: 'Third action',
    onClick: (): void => {},
  },
  {
    id: 'text',
    label: 'Download log',
    onClick: (): void => {},
  },
  {
    id: 'clear',
    label: 'Clear log',
    danger: true,
    onClick: (): void => {},
  },
]);

grid.on(
  'change',
  () => {
    const saved = grid.save(
      false,
      false,
      (node, widget) => {
        widget.x ??= node.x;
        widget.y ??= node.y;
        widget.w ??= node.w;
        widget.h ??= node.h;
      },
    );

    localStorage.setItem('tile-header-fixture-layout', JSON.stringify(saved));
  },
);

window.tileHeaderFixture = {
  geometry: (): FixtureGeometry => {
    const node = item.gridstackNode;

    return {x: node?.x, y: node?.y, w: node?.w, h: node?.h};
  },
  savedHeight: (): number | null => {
    const layout = localStorage.getItem('tile-header-fixture-layout');

    if (layout === null) {
      return null;
    }

    const saved = JSON.parse(layout) as Array<{id?: string; h?: number}>;

    return saved.find((tile) => tile.id === 'fixture:1')?.h ?? null;
  },
  setContentHeight: (height): void => {
    content.style.height = `${height}px`;
  },
  setActions: (labels): void => {
    headerMount.setActions(labels.map((label) => ({id: label, icon: 'settings', label, onClick: (): void => {}})));
  },
};
