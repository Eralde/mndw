import {untrack} from 'svelte';
import {appState} from '../state/app.svelte.js';

let stopActive: (() => void) | undefined;

/**
 * Calls `apply` with the current signature whenever it changes while the shell is ready and no sign-in run is
 * loading, so the route table follows the same source as the menu without anyone having to ask for a refresh. The
 * router library keeps one global route tree, so only the watcher of the router created last stays alive.
 */
export function watchPageRoutes(signature: () => string, apply: (signature: string) => void): void {
  stopActive?.();

  stopActive = $effect.root(() => {
    const current = $derived.by(signature);

    $effect(() => {
      const next = current;

      // A login screen has no router on screen, and a run that loads the plugins builds its own router at the end;
      // the table catches up when the shell is ready and the run is over.
      if (!appState.ready || appState.authInitInFlight) {
        return;
      }

      untrack(() => apply(next));
    });
  });
}
