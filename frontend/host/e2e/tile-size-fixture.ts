/* eslint id-blacklist: 0 */
import type {TileSize} from '@mndw/sdk';
import {createTileSizeSource} from '../src/dashboard/tile-size.js';
import '../src/styles/global.css';

type FixtureLayout = 'grid' | 'mobile';

interface TileSizeFixture {
  /** Sets the plugin container's width, and its height when given (desktop layout only). */
  setBox: (box: {width: number; height?: number}) => void;
  setLayout: (layout: FixtureLayout) => void;
  size: () => TileSize;
  attributes: () => {layout?: string; width?: string; height?: string};
  /** The width class each probe sees through `@container mndw-tile`, in the light DOM and in two shadow roots. */
  probes: () => {
    light: string;
    insideShadowOfMount: string;
    insideShadowOfChild: string;
    hostSelectorOnMount: boolean;
  };
  /** Where a `position: fixed` child of the container lands, and what a point past the container hits. */
  overhang: () => {left: number; top: number; width: number; hitsChild: boolean};
}

declare global {
  interface Window {
    tileSizeFixture: TileSizeFixture;
  }
}

const GRID_SIZE = {w: 4, h: 4};

const stage = document.getElementById('stage');

if (!(stage instanceof HTMLElement)) {
  throw new Error('Tile size fixture stage is missing');
}

const gridShell = document.createElement('div');
const mobileShell = document.createElement('div');
const frame = document.createElement('div');
const body = document.createElement('div');
const mount = document.createElement('div');

gridShell.style.height = '100%';
mobileShell.className = 'mndw-mobile-tile';
frame.className = 'mndw-grid-tile';
body.className = 'mndw-grid-tile__body';
mount.className = 'mndw-grid-tile__mount';

body.append(mount);
frame.append(body);
gridShell.append(frame);
stage.append(gridShell);

const lightProbe = document.createElement('div');
const childHost = document.createElement('div');
const overhang = document.createElement('div');

lightProbe.className = 'probe';
overhang.className = 'overhang';
overhang.style.background = 'rebeccapurple';

mount.append(lightProbe, childHost, overhang);

// An open shadow root on the container itself, and one on a child inside it: a widget may attach either.
const mountShadow = mount.attachShadow({mode: 'open'});
const childShadow = childHost.attachShadow({mode: 'open'});
const shadowStyle = '.probe{--probe:wide}'
  + '@container mndw-tile (width < 37.5rem){.probe{--probe:medium}}'
  + '@container mndw-tile (width < 22.5rem){.probe{--probe:narrow}}';
const hostSelectorStyle = ':host{--host-narrow:no}:host([data-mndw-tile-width="narrow"]){--host-narrow:yes}';

for (const root of [mountShadow, childShadow]) {
  const style = document.createElement('style');
  const probe = document.createElement('div');

  style.textContent = root === mountShadow ? shadowStyle + hostSelectorStyle : shadowStyle;
  probe.className = 'probe';
  probe.id = 'shadow-probe';

  root.append(style, probe);

  if (root === mountShadow) {
    // Without a slot the light children of the container would not render.
    root.append(document.createElement('slot'));
  }
}

// The container keeps its element across layout switches, like the host's.
const source = createTileSizeSource({mount, layout: 'grid'});

source.update({grid: GRID_SIZE});

function probeValue(element: Element | null): string {
  return element === null ? 'missing' : getComputedStyle(element).getPropertyValue('--probe');
}

window.tileSizeFixture = {
  setBox: ({width, height}): void => {
    mount.style.width = `${width}px`;
    mount.style.height = height === undefined ? '' : `${height}px`;
  },
  setLayout: (layout): void => {
    if (layout === 'mobile') {
      mount.style.height = '';

      mobileShell.append(frame);
      gridShell.remove();
      stage.append(mobileShell);
    } else {
      gridShell.append(frame);
      mobileShell.remove();
      stage.append(gridShell);
    }

    source.update({layout, grid: layout === 'mobile' ? null : GRID_SIZE});
  },
  size: (): TileSize => source.getSize(),
  attributes: () => ({
    layout: mount.dataset.mndwTileLayout,
    width: mount.dataset.mndwTileWidth,
    height: mount.dataset.mndwTileHeight,
  }),
  probes: () => ({
    light: probeValue(lightProbe),
    insideShadowOfMount: probeValue(mountShadow.getElementById('shadow-probe')),
    insideShadowOfChild: probeValue(childShadow.getElementById('shadow-probe')),
    hostSelectorOnMount: getComputedStyle(mount).getPropertyValue('--host-narrow') === 'yes',
  }),
  overhang: () => {
    const rect = overhang.getBoundingClientRect();

    return {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      hitsChild: document.elementFromPoint(450, 10) === overhang,
    };
  },
};
