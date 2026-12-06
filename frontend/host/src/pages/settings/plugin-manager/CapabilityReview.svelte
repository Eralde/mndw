<script lang="ts">
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import InstallVersionWarnings from './InstallVersionWarnings.svelte';
import {isExecCapability, summarizeExec} from './exec-summary.js';

interface Props {
  entry: PluginListEntry;
  // 4 under a section heading of the page (Pending approvals), 3 under a dialog title.
  headingLevel?: 3 | 4;
}

let {entry, headingLevel = 3}: Props = $props();

let routes = $derived(Object.entries(entry.backend.routes ?? {}));
let packages = $derived(entry.review?.packages ?? []);
let args = $derived(entry.review?.args ?? []);
let publicRoutes = $derived(entry.review?.publicRoutes ?? []);
// The `exec:` declaration has its own section; the raw string would repeat it.
let capabilities = $derived((entry.capabilities ?? []).filter((capability) => !isExecCapability(capability)));
let hostLines = $derived([
  ...(entry.backend.hostApi === undefined
    ? []
    : [hostT('settings.plugin-manager.host-api', {version: entry.backend.hostApi})]),
  ...Object.entries(entry.backend.hostServices ?? {})
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, version]) => hostT('settings.plugin-manager.host-service', {name, version})),
]);
let exec = $derived(summarizeExec(entry.capabilities ?? []));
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
  <InstallVersionWarnings
    lock={entry.lock}
    {headingLevel}
  />

  {#if entry.review !== undefined}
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

.mndw-cap__kind,
.mndw-cap__runtime {
  margin: 0;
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
  font-weight: 600;
}
</style>
