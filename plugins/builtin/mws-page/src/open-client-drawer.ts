import type {ApplicationRef} from '@angular/core';
import type {PluginContext} from '@mndw/sdk';
import {mountComponentInOverlay} from '@mndw/sdk/angular';
import {ClientDrawerComponent} from './components/client-drawer/client-drawer.component';
import type {ClientDetailsSource} from './client-details-source';

/** The width of the node drawer (`open-node-drawer.ts`): both drawers open at the same size. */
export const CLIENT_DRAWER_WIDTH = 960;

/**
 * The window of a client that changed group closes onto a card or a row that is another element, so the browser has
 * nowhere to put the focus back. The client's own card or button gets it, when the focus is on the page.
 */
function focusClient(mac: string): void {
  if (document.activeElement !== null && document.activeElement !== document.body) {
    return;
  }

  const id = CSS.escape(mac);

  document.querySelector<HTMLElement>(`[data-entry-id="${id}"], [data-client-mac="${id}"]`)?.focus();
}

export function openClientDrawer(
  ctx: PluginContext,
  appRef: ApplicationRef,
  source: ClientDetailsSource,
  clientMac: string,
  title: string,
): void {
  const session = ctx.overlay.open({
    kind: 'drawer',
    title,
    width: CLIENT_DRAWER_WIDTH,
    closeOnOutsideClick: true,
    mount(target, layer) {
      mountComponentInOverlay({
        appRef,
        target,
        layer,
        component: ClientDrawerComponent,
        setup: (ref) => {
          const subscription = source.open(clientMac, layer.signal).subscribe((details) => {
            ref.setInput('details', details);
          });

          return () => subscription.unsubscribe();
        },
      });
    },
  });

  // After the layer's own focus has gone with its markup.
  session.onClose(() => void setTimeout(() => focusClient(clientMac), 0));
}
