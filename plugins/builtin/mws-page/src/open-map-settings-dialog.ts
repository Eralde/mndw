import type {ApplicationRef} from '@angular/core';
import type {OverlayService} from '@mndw/sdk';
import {mountComponentInOverlay} from '@mndw/sdk/angular';
import {MapSettingsDialogComponent} from './components/map-settings-dialog/map-settings-dialog.component';

/**
 * Opens the map settings in a host-managed modal. Escape, the close button and
 * outside clicks all close it; the host restores focus to the gear that opened it.
 */
export function openMapSettingsDialog(overlay: OverlayService, appRef: ApplicationRef, title: string): void {
  overlay.open({
    kind: 'modal',
    title,
    closeOnEscape: true,
    closeOnOutsideClick: true,
    restoreFocus: true,
    showCloseButton: true,
    mount(target, layer) {
      mountComponentInOverlay({
        appRef,
        target,
        layer,
        component: MapSettingsDialogComponent,
        setup: (ref) => {
          const subscription = ref.instance.closeDialogEvent.subscribe(() => layer.close(undefined, 'action'));

          return () => subscription.unsubscribe();
        },
      });
    },
  });
}
