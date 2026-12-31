import type {ApplicationRef} from '@angular/core';
import type {OverlayService, OverlaySession} from '@mndw/sdk';
import {mountComponentInOverlay} from '@mndw/sdk/angular';
import type {TransitionLogFilterState} from './components/transition-log-tab/transition-log-filter-state';
import {TransitionLogFiltersComponent} from './components/transition-log-tab/transition-log-filters.component';

/**
 * Opens the transition log filters in a host-managed modal (a sheet on a phone). The fields edit `state` at once, so
 * the list behind the window is right when it closes. Escape, the close button and an outside click close it.
 */
export function openTransitionLogFilters(
  overlay: OverlayService,
  appRef: ApplicationRef,
  title: string,
  state: TransitionLogFilterState,
  count: () => string,
  announcement: () => string,
): OverlaySession {
  return overlay.open({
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
        component: TransitionLogFiltersComponent,
        setup: (ref) => {
          ref.setInput('state', state);
          ref.setInput('windowed', true);
          ref.setInput('count', count);
          ref.setInput('announcement', announcement);
        },
      });
    },
  });
}
