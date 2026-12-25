import '@mndw/sdk/tokens.css';
import '@mndw/ui/styles.css';
import {defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import {mount as mountSvelte} from 'svelte';
import MobileOrderOverlay from '../src/dashboard/MobileOrderOverlay.svelte';
import OverlayHost from '../src/components/overlay/OverlayHost.svelte';
import {hostT} from '../src/services/host-i18n.svelte.js';
import {openHostModal} from '../src/services/overlay/host-overlay.js';
import {createOverlayRuntime, createPluginOverlayService} from '../src/services/overlay/overlay-manager.svelte.js';
import '../src/styles/global.css';

interface OrderOverlayFixture {
  /** The orders `Save` reported, in the order it reported them. */
  commits: string[][];
  /** False once the overlay has been closed, by Save, Escape or a click outside. */
  isOpen: () => boolean;
}

interface OrderOverlayProps {
  cards: typeof CARDS;
  onCommit: (order: string[]) => void;
  close: (result: undefined) => void;
}

declare global {
  interface Window {
    orderOverlayFixture: OrderOverlayFixture;
  }
}

const CARDS = [
  {id: 'widget-clock:1', label: 'Clock'},
  {id: 'widget-traffic:1', label: 'Traffic 1'},
  {id: 'widget-traffic:2', label: 'Traffic 2'},
  {id: 'widget-wifi:1', label: 'Wi-Fi'},
];

defineMndwUi({iconSpriteUrl});

document.documentElement.dataset.theme = 'light';

const overlayRuntime = createOverlayRuntime();
const hostOverlay = createPluginOverlayService('@host', '@host', overlayRuntime).service;
const commits: string[][] = [];
let open = true;

window.orderOverlayFixture = {commits, isOpen: () => open};

mountSvelte(OverlayHost, {target: document.body, props: {runtime: overlayRuntime}});

// The same options the dashboard opens it with, so an outside click and Escape behave as they do there.
const session = openHostModal<undefined, OrderOverlayProps>(
  hostOverlay,
  MobileOrderOverlay,
  {
    title: hostT('dashboard.arrange-widgets'),
    props: {cards: CARDS, onCommit: (order) => commits.push(order)},
    closeOnOutsideClick: true,
  },
);

void session.closed.then(() => {
  open = false;
});
