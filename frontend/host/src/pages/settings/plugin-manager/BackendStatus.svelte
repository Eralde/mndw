<script lang="ts">
import {onMount} from 'svelte';

import {appState} from '../../../state/app.svelte.js';
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {type MgmtClient, type RuntimeLimits, messageForError} from '../../../services/mgmt-client.js';
import {getPluginListPresentation} from '../../../services/plugin-catalog.service.js';
import {getUploadLimitLabel} from '../../../services/upload-limit.js';
import {backendStatusStateLabel} from './runtime-state-label.js';

interface Props {
  client: Pick<MgmtClient, 'getRuntime' | 'listPlugins'>;
}

let {client}: Props = $props();
let runtimeLimits = $state<RuntimeLimits | null>(null);
let runtimeError = $state('');
let plugins = $state<PluginListEntry[]>([]);
let destroyed = false;

const installed = $derived.by(() => {
  return plugins.filter((plugin) => plugin.approval === 'approved');
});

interface BackendRow {
  name: string;
  label: string;
  lines: string[];
}

// One row per installed plugin that reports a runtime: its label, then only the facts it has.
function backendLines(item: PluginListEntry): string[] {
  const runtime = item.runtime;

  if (runtime === undefined) {
    return [];
  }

  const lines: string[] = [];

  if (runtime.compatible === false) {
    const details = (runtime.missing ?? []).map((gap) =>
      hostT(
        gap.supported === 0
          ? 'settings.plugin-manager.missing-service-none'
          : 'settings.plugin-manager.missing-service',
        {name: gap.name, required: gap.required, supported: gap.supported},
      )
    );

    if (details.length === 0 && runtime.supportedProtocols !== undefined) {
      const supported = runtime.supportedProtocols.join(', ');

      details.push(
        runtime.requiredProtocol === undefined
          ? hostT('settings.plugin-manager.supported-protocols', {supported})
          : hostT('settings.plugin-manager.needs-protocol', {required: runtime.requiredProtocol, supported}),
      );
    }

    lines.push([backendStatusStateLabel('incompatible'), details.join('; ')].filter(Boolean).join(': '));
  } else {
    const status = [backendStatusStateLabel(runtime.state, runtime.reason)];

    if (runtime.requiredProtocol !== undefined) {
      status.push(hostT('settings.plugin-manager.protocol', {version: runtime.requiredProtocol}));
    }

    lines.push(status.join(' · '));
  }

  if (runtime.lastExit) {
    lines.push(hostT('settings.plugin-manager.backend-last-exit', {exit: runtime.lastExit}));
  }

  if (runtime.lastError) {
    lines.push(`${hostT('settings.plugin-manager.last-error')}: ${runtime.lastError}`);
  }

  return lines;
}

const backendRows = $derived.by((): BackendRow[] => {
  return installed
    .filter((item) => item.runtime !== undefined)
    .map((item) => ({
      name: item.name,
      label: getPluginListPresentation(item, appState.locale).label,
      lines: backendLines(item),
    }));
});
function formatError(error: unknown): string {
  return messageForError(error, hostT, () => getUploadLimitLabel(hostT));
}

async function load(): Promise<void> {
  const [limits, listed] = await Promise.allSettled([client.getRuntime(), client.listPlugins()]);

  if (destroyed) {
    return;
  }

  if (limits.status === 'fulfilled') {
    runtimeLimits = limits.value;
  }

  if (listed.status === 'fulfilled') {
    plugins = listed.value;
  }

  // A read that failed is told, also when the other one worked: the limits alone would look like "no backend exists".
  const failure = [limits, listed].find((read): read is PromiseRejectedResult => read.status === 'rejected');

  runtimeError = failure === undefined ? '' : formatError(failure.reason);
}

// Read when the tab opens, and again each time it is opened: the page that shows this is mounted only while it is on screen.
onMount(() => {
  void load();

  return () => {
    destroyed = true;
  };
});
</script>

<mndw-accordion class="mndw-plugin-diagnostics">
  <mndw-accordion-item heading-level={3}>
    <span slot="title">{hostT('settings.plugin-manager.backend-status')}</span>
    <div class="mndw-plugin-diagnostics__panel">
      {#if runtimeLimits || backendRows.length > 0}
        <dl class="mndw-backend-status">
          {#if runtimeLimits}
            <dt>{hostT('settings.plugin-manager.one-off-runs')}</dt>
            <dd>
              {
                hostT(
                  'settings.plugin-manager.one-off-runs-value',
                  {
                    current: runtimeLimits.currentExec,
                    total: runtimeLimits.maxConcurrentExecTotal,
                    perPlugin: runtimeLimits.maxConcurrentExecPerPlugin,
                  },
                )
              }
            </dd>
            <dt>{hostT('settings.plugin-manager.long-running')}</dt>
            <dd>
              {
                hostT(
                  'settings.plugin-manager.long-running-value',
                  {
                    current: runtimeLimits.reservedServices,
                    total: runtimeLimits.maxSupervisedServices,
                  },
                )
              }
            </dd>
            <dt>{hostT('settings.plugin-manager.protocol-versions')}</dt>
            <dd>{runtimeLimits.supportedServiceProtocols.join(', ')}</dd>
          {/if}
          {#each backendRows as row, index (row.name)}
            <dt class:mndw-backend-status__group-start={index === 0 && runtimeLimits !== null}>{row.label}</dt>
            <dd class:mndw-backend-status__group-start={index === 0 && runtimeLimits !== null}>
              {#each row.lines as line, lineIndex (lineIndex)}
                <span class="mndw-backend-status__line">{line}</span>
              {/each}
            </dd>
          {/each}
        </dl>
      {/if}
      {#if runtimeError}
        <p>
          {
            hostT(
              'settings.plugin-manager.runtime-status-unavailable',
              {
                error: runtimeError,
              },
            )
          }
        </p>
      {/if}
    </div>
  </mndw-accordion-item>
</mndw-accordion>

<style>
.mndw-plugin-diagnostics {
  margin-block: var(--mndw-space-2);
}

.mndw-plugin-diagnostics__panel {
  overflow-wrap: anywhere;
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.mndw-plugin-diagnostics__panel p {
  margin: 0;
  color: var(--mndw-text-muted);
}

/* One name/value grid for the host limits and the plugins, so the values share a column and every row has the
   same inset. */
.mndw-backend-status {
  display: grid;
  grid-template-columns: minmax(8rem, max-content) minmax(0, 1fr);
  gap: var(--mndw-space-2) var(--mndw-space-4);
  margin: 0;
  padding-inline-start: var(--mndw-space-3);
}

.mndw-backend-status dt {
  color: var(--mndw-text-muted);
}

.mndw-backend-status dd {
  display: grid;
  min-width: 0;
  margin: 0;
  gap: var(--mndw-space-1);
}

/* A gap between the host limits and the plugin list. */
.mndw-backend-status__group-start {
  margin-block-start: var(--mndw-space-3);
}

@media (max-width: 40rem) {
  .mndw-backend-status {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
  }

  .mndw-backend-status dd {
    margin-block-end: var(--mndw-space-2);
  }
}
</style>
