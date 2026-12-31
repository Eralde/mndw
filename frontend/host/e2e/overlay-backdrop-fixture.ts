import '@mndw/sdk/tokens.css';
import '@mndw/ui/styles.css';
import type {OverlayLayerOptions} from '@mndw/sdk';
import {defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import {mount as mountSvelte} from 'svelte';
import OverlayHost from '../src/components/overlay/OverlayHost.svelte';
import {createOverlayRuntime, createPluginOverlayService} from '../src/services/overlay/overlay-manager.svelte.js';
import '../src/styles/global.css';

type Kind = 'dialog' | 'drawer' | 'sheet' | 'popover';

interface OverlayBackdropFixture {
  /** What the page behind the windows received: `click:theme`, `focus:theme`, `pointerdown:logout`, ... */
  page: string[];
  /** What the windows' own controls received: `inner:click`, `field:input`, ... */
  inside: string[];
  /** One entry per closed window: its name and the reason. */
  closed: string[];
  /** `anchorId` is the element a popover hangs on; the page's `theme` button by default. */
  open: (name: string, kind: Kind, options?: Partial<OverlayLayerOptions>, anchorId?: string) => void;
}

declare global {
  interface Window {
    overlayBackdropFixture: OverlayBackdropFixture;
  }
}

defineMndwUi({iconSpriteUrl});

document.documentElement.dataset.theme = 'light';

const runtime = createOverlayRuntime();
const service = createPluginOverlayService('demo', 'demo:1', runtime).service;

mountSvelte(OverlayHost, {target: document.body, props: {runtime}});

const page: string[] = [];
const inside: string[] = [];
const closed: string[] = [];
const pageElement = document.getElementById('page');

// One listener per event on the window, so a handler that stops propagation on the way up is still seen.
for (const type of ['pointerdown', 'mousedown', 'touchstart', 'click', 'focusin']) {
  window.addEventListener(
    type,
    (event) => {
      const target = event.target;

      if (target instanceof HTMLElement && pageElement?.contains(target)) {
        page.push(`${type === 'focusin' ? 'focus' : type}:${target.id}`);
      }
    },
    true,
  );
}

const mountContent = (target: HTMLElement): void => {
  target.innerHTML = `
    <div style="padding:12px;display:flex;flex-direction:column;gap:12px">
      <p id="text">Some text that can be selected by a long drag.</p>
      <button id="inner" type="button" style="min-height:44px">Inner</button>
      <input id="slider" type="range" min="0" max="100" value="50" />
      <input id="field" type="text" />
    </div>`;

  for (const type of ['click', 'input', 'focusin']) {
    target.addEventListener(
      type,
      (event) => {
        const element = event.target;

        if (element instanceof HTMLElement && element.id !== '') {
          inside.push(`${element.id}:${type === 'focusin' ? 'focus' : type}`);
        }
      },
    );
  }
};

const open = (
  name: string,
  kind: Kind,
  options: Partial<OverlayLayerOptions> = {},
  anchorId = 'theme',
): void => {
  const base: Partial<OverlayLayerOptions> = {
    dialog: {kind: 'modal', closeOnOutsideClick: true},
    drawer: {kind: 'drawer', width: 320},
    sheet: {kind: 'drawer', placement: 'bottom', width: '100%', height: 'auto'},
    popover: {kind: 'popover', anchor: {element: document.getElementById(anchorId) as HTMLElement}},
  }[kind] as Partial<OverlayLayerOptions>;
  const layer = service.open({title: name, ...base, ...options, mount: mountContent} as OverlayLayerOptions);

  void layer.closed.then((event) => closed.push(`${name}:${event.reason}`));
};

window.overlayBackdropFixture = {page, inside, closed, open};
