<script
  module
  lang="ts"
>
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {hostT} from '../../../services/host-i18n.svelte.js';

// Control and bidi characters could make the display-only author name read as a different line or direction.
const DISPLAY_CONTROLS = /[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;

/** Cleans an author display name for a dialog line; an empty result means no name is shown. */
export function displayAuthorName(name: string | undefined): string | undefined {
  const cleaned = (name ?? '').replace(DISPLAY_CONTROLS, '').trim();

  return cleaned === '' ? undefined : cleaned;
}

/** The origin line for a registry entry, or nothing for an upload or an entry with no stored origin. */
export function pluginOriginText(entry: PluginListEntry): string | undefined {
  if (entry.source !== 'registry' || entry.origin === undefined) {
    return undefined;
  }

  const author = displayAuthorName(entry.origin.authorName);

  return author === undefined
    ? hostT('settings.plugin-manager.plugin-origin')
    : hostT('settings.plugin-manager.plugin-origin-author', {author});
}
</script>

<script lang="ts">
import InstallVersionWarnings from './InstallVersionWarnings.svelte';
import {backendReceivesEvents, eventsLineText, isEventsCapability, summarizeEvents} from './events-summary.js';
import {isExecCapability, summarizeExec} from './exec-summary.js';

interface Props {
  entry: PluginListEntry;
  // 4 under a section heading of the page (Pending approvals), 3 under a dialog title.
  headingLevel?: 3 | 4;
}

let {entry, headingLevel = 3}: Props = $props();

let originText = $derived(pluginOriginText(entry));
let removeScript = $derived(displayAuthorName(entry.review?.removeCommand));
let routes = $derived(Object.entries(entry.backend.routes ?? {}));
let packages = $derived(entry.review?.packages ?? []);
let args = $derived(entry.review?.args ?? []);
let publicRoutes = $derived(entry.review?.publicRoutes ?? []);
let historySeries = $derived(entry.review?.historySeries ?? 0);
let receivesEvents = $derived(backendReceivesEvents(entry));
// The `exec:` declaration and a standalone service's `events:` declaration have their own sections; the raw strings
// would repeat them.
let capabilities = $derived(
  (entry.capabilities ?? []).filter((capability) =>
    !isExecCapability(capability)
    && !(receivesEvents && isEventsCapability(capability))
  ),
);
// `events` is left out: "events, version 1" tells a person nothing. What a plugin may read is shown by its `events:`
// lines, and a notice it sends needs no approval.
let hostLines = $derived([
  ...Object.entries(entry.backend.hostServices ?? {})
    .filter(([name]) => name !== 'events')
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, version]) => hostT('settings.plugin-manager.host-service', {name, version})),
]);
let exec = $derived(summarizeExec(entry.capabilities ?? []));
let events = $derived(receivesEvents ? summarizeEvents(entry.capabilities ?? []) : []);
let eventsLines = $derived(
  events.map((line) => ({
    warn: line.warn,
    text: eventsLineText(line, hostT),
  })),
);
let execLines = $derived(
  exec === undefined ? [] : [
    ...(exec.anyProgram ? [{warn: true, text: hostT('settings.plugin-manager.exec-any')}] : []),
    ...(exec.programs.length > 0
      ? [{warn: false, text: hostT('settings.plugin-manager.exec-runs', {names: exec.programs.join(', ')})}]
      : []),
    ...(exec.ownPrograms.length > 0
      ? [{warn: true, text: hostT('settings.plugin-manager.exec-own', {names: exec.ownPrograms.join(', ')})}]
      : []),
  ],
);
</script>

<div class="mndw-cap">
  {#if originText !== undefined}
    <p class="mndw-cap__origin">{originText}</p>
  {/if}

  <InstallVersionWarnings
    lock={entry.lock}
    {headingLevel}
  />

  <!-- A backend that only runs a removal script handles no request, so "a command per request" would be false. -->
  {#if entry.review !== undefined && !(entry.review.kind === 'exec' && routes.length === 0)}
    <p class="mndw-cap__kind">
      {
        hostT(
          entry.review.kind === 'service'
            ? 'settings.plugin-manager.backend-kind-service'
            : 'settings.plugin-manager.backend-kind-exec',
        )
      }
    </p>
  {/if}

  {#if entry.backend.runtime !== undefined}
    <p class="mndw-cap__runtime">
      {
        hostT(
          entry.backend.runtime === 'native-standalone'
            ? 'settings.plugin-manager.runtime-native-standalone'
            : entry.backend.runtime === 'native-guest'
            ? 'settings.plugin-manager.runtime-native-guest'
            : 'settings.plugin-manager.runtime-embedded-lua',
        )
      }
    </p>
  {/if}

  {#if removeScript !== undefined}
    <p class="mndw-cap__script">{hostT('settings.plugin-manager.remove-script', {name: removeScript})}</p>
  {/if}

  {#if historySeries > 0}
    <p class="mndw-cap__history">{hostT('settings.plugin-manager.history-series', {count: historySeries})}</p>
  {/if}

  {#if hostLines.length > 0}
    <section class="mndw-cap__section mndw-cap__host">
      <svelte:element
        this={`h${headingLevel}`}
        class="mndw-cap__title"
      >
        {hostT('settings.plugin-manager.host-services')}
      </svelte:element>
      <ul>
        {#each hostLines as line (line)}
          <li>{line}</li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if execLines.length > 0}
    <section class="mndw-cap__section mndw-cap__exec">
      <svelte:element
        this={`h${headingLevel}`}
        class="mndw-cap__title"
      >
        {hostT('settings.plugin-manager.exec-title')}
      </svelte:element>
      <ul>
        {#each execLines as line (line.text)}
          <li class:mndw-cap__warning={line.warn}>{line.text}</li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if eventsLines.length > 0}
    <section class="mndw-cap__section mndw-cap__events">
      <svelte:element
        this={`h${headingLevel}`}
        class="mndw-cap__title"
      >
        {hostT('settings.plugin-manager.events-title')}
      </svelte:element>
      <ul>
        {#each eventsLines as line (line.text)}
          <li class:mndw-cap__warning={line.warn}>{line.text}</li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if packages.length > 0}
    <section class="mndw-cap__section">
      <svelte:element
        this={`h${headingLevel}`}
        class="mndw-cap__title"
      >
        {hostT('settings.plugin-manager.packages')}
      </svelte:element>
      <ul>
        {#each packages as packageName (packageName)}
          <li>{packageName}</li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if args.length > 0}
    <section class="mndw-cap__section">
      <svelte:element
        this={`h${headingLevel}`}
        class="mndw-cap__title"
      >
        {hostT('settings.plugin-manager.service-args')}
      </svelte:element>
      <ul>
        {#each args as arg, index (`${index}:${arg}`)}
          <li>{arg}</li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if routes.length > 0}
    <section class="mndw-cap__section">
      <svelte:element
        this={`h${headingLevel}`}
        class="mndw-cap__title"
      >
        {hostT('settings.plugin-manager.routes')}
      </svelte:element>
      <ul>
        {#each routes as [id, route] (id)}
          <li>
            {id}: {
              route.transport === 'http'
              ? `${route.method ?? 'GET'} `
              : ''
            }{route.path}{
              route.protocols?.length
              ? ` (${route.protocols.join(', ')})`
              : ''
            }
          </li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if publicRoutes.length > 0}
    <section class="mndw-cap__section">
      <svelte:element
        this={`h${headingLevel}`}
        class="mndw-cap__title"
      >
        {hostT('settings.plugin-manager.public-routes')}
      </svelte:element>
      <ul>
        {#each publicRoutes as routeId (routeId)}
          <li>{routeId}</li>
        {/each}
      </ul>
    </section>
  {/if}

  {#if capabilities.length > 0}
    <section class="mndw-cap__section">
      <svelte:element
        this={`h${headingLevel}`}
        class="mndw-cap__title"
      >
        {hostT('settings.plugin-manager.capabilities')}
      </svelte:element>
      <ul>
        {#each capabilities as capability (capability)}
          <li>{capability}</li>
        {/each}
      </ul>
    </section>
  {/if}
</div>

<style>
.mndw-cap {
  display: grid;
  gap: var(--mndw-space-3);
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.mndw-cap__section {
  display: grid;
  gap: var(--mndw-space-1);
}

.mndw-cap__origin,
.mndw-cap__kind,
.mndw-cap__runtime,
.mndw-cap__history,
.mndw-cap__script {
  margin: 0;
}

.mndw-cap__origin,
.mndw-cap__script {
  overflow-wrap: anywhere;
}

.mndw-cap__script {
  color: var(--mndw-warning);
  font-weight: var(--mndw-weight-semibold);
}

.mndw-cap__title {
  margin: 0;
}

.mndw-cap ul {
  display: grid;
  gap: var(--mndw-space-1);
  margin: 0;
  padding: 0;
  list-style: none;
  overflow-wrap: anywhere;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
}

.mndw-cap ul .mndw-cap__warning {
  color: var(--mndw-warning);
  font-weight: var(--mndw-weight-semibold);
}
</style>
