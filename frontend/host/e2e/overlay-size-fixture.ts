import '@mndw/sdk/tokens.css';
import '@mndw/ui/styles.css';
import type {OverlayLayer, OverlayLayerOptions} from '@mndw/sdk';
import {defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import {mount as mountSvelte} from 'svelte';
import OverlayHost from '../src/components/overlay/OverlayHost.svelte';
import {createOverlayRuntime, createPluginOverlayService} from '../src/services/overlay/overlay-manager.svelte.js';
import '../src/styles/global.css';

declare global {
  interface Window {
    overlaySizeFixture: {
      open: (options: Partial<OverlayLayerOptions>) => void;
      update: (options: Partial<OverlayLayerOptions>) => void;
      close: () => void;
    };
  }
}

defineMndwUi({iconSpriteUrl});

document.documentElement.dataset.theme = 'light';

const runtime = createOverlayRuntime();
const service = createPluginOverlayService('demo', 'demo:1', runtime).service;

mountSvelte(OverlayHost, {target: document.body, props: {runtime}});

// Content that is wider and higher than any screen of the test: a table of fixed-width columns and a tall block.
const mountContent = (target: HTMLElement): void => {
  const table = document.createElement('table');

  table.style.width = '1500px';
  table.innerHTML = '<tr><td>wide</td><td>table</td></tr>';

  const tall = document.createElement('div');

  tall.style.height = '3000px';
  tall.textContent = 'tall';

  target.append(table, tall);
};

let layer: OverlayLayer | null = null;

window.overlaySizeFixture = {
  open: (options) => {
    layer?.close();

    layer = service.open({title: 'Overlay size', ...options, mount: mountContent});
  },
  update: (options) => layer?.update(options),
  close: () => layer?.close(),
};
