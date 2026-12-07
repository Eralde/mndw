<script lang="ts">
import {getHostServices} from '../host-services-context.js';
import {HOST_PATHS} from '../router/host-routes.js';
import {readNotFoundReason} from '../router/not-found-state.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {appState} from '../state/app.svelte.js';

const routerService = getHostServices().router;

// The router path is raw, so a mistyped non-Latin address would show as %D1%82…; a malformed
// sequence throws in decodeURI and is shown as typed.
function readablePath(raw: string): string {
  try {
    return decodeURI(raw);
  } catch {
    return raw;
  }
}

const pathname = $derived(readablePath(routerService.current?.route.pathname ?? globalThis.location.pathname));
const reason = $derived.by(() => {
  const found = readNotFoundReason(routerService.current?.route.state);

  void appState.locale;

  return found === undefined ? undefined : hostT(found.key, found.values);
});
</script>

<section
  class="mndw-not-found"
  data-locale={appState.locale}
>
  <h2 class="mndw-not-found__title">{hostT('not-found.title')}</h2>
  <p class="mndw-not-found__text">{hostT('not-found.text', {path: pathname})}</p>
  {#if reason !== undefined}
    <p class="mndw-not-found__reason">{reason}</p>
  {/if}
  <a
    class="mndw-link"
    href={HOST_PATHS.dashboard}
  >{hostT('not-found.back')}</a>
</section>

<style>
.mndw-not-found {
  display: flex;
  flex-direction: column;
  gap: 0.625rem;
  align-items: center;
  padding: 3rem 1.5rem;
  text-align: center;
}

.mndw-not-found__title {
  margin: 0;
  color: var(--mndw-text);
  font: var(--mndw-type-heading-2);
}

.mndw-not-found__text,
.mndw-not-found__reason {
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
  overflow-wrap: anywhere; /* a long mistyped path must not widen the page */
}
</style>
