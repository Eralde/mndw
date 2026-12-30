import type {ApplicationRef} from '@angular/core';
import type {PluginContext} from '@mndw/sdk';
import {mountComponentInOverlay} from '@mndw/sdk/angular';
import {ClientDrawerComponent} from './components/client-drawer/client-drawer.component';
import type {ClientDetailsSource} from './client-details-source';

/** The width of the node drawer (`open-node-drawer.ts`): both drawers open at the same size. */
export const CLIENT_DRAWER_WIDTH = 960;

export function openClientDrawer(
  ctx: PluginContext,
  appRef: ApplicationRef,
  source: ClientDetailsSource,
  clientMac: string,
  title: string,
): void {
  ctx.overlay.open({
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
}
