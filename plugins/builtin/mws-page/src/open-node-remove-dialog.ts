import type {ApplicationRef} from '@angular/core';
import type {OverlayService} from '@mndw/sdk';
import {mountComponentInOverlay} from '@mndw/sdk/angular';
import {
  NodeRemoveDialogComponent,
  type NodeRemoveTarget,
  type RemoveDecision,
} from './components/node-remove-dialog/node-remove-dialog.component';
import type {NodeImpact} from './domain/mws/node-impact';

export interface NodeRemoveDialogInput {
  readonly node: NodeRemoveTarget;
  readonly impact: NodeImpact;
  readonly hasFixedIp: boolean;
}

/**
 * Opens the remove-extender form in a host-managed modal. The answer is what the user chose, or `null` when the
 * modal closed any other way (Cancel, Escape, the close button, an outside click). The host restores focus to the
 * button that opened it.
 */
export async function openNodeRemoveDialog(
  overlay: OverlayService,
  appRef: ApplicationRef,
  title: string,
  input: NodeRemoveDialogInput,
): Promise<RemoveDecision | null> {
  const session = overlay.open<RemoveDecision | null>({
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
        component: NodeRemoveDialogComponent,
        setup: (ref) => {
          ref.setInput('node', input.node);
          ref.setInput('impact', input.impact);
          ref.setInput('hasFixedIp', input.hasFixedIp);

          const subscription = ref.instance.decided.subscribe((decision) => layer.close(decision, 'action'));

          return () => subscription.unsubscribe();
        },
      });
    },
  });
  const closed = await session.closed;

  return closed.result ?? null;
}
