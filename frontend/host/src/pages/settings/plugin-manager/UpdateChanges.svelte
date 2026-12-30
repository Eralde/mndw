<script lang="ts">
import type {PluginStagedEntry, PluginUpdateChanges} from '../../../runtime/plugin-types.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {backendReceivesEvents, compareEvents, eventsLineText, isEventsCapability} from './events-summary.js';
import {isExecCapability, summarizeExec} from './exec-summary.js';

interface Props {
  changes: PluginUpdateChanges;
  entry: PluginStagedEntry;
  // 4 under a section heading of the page (Pending approvals), 3 under a dialog title.
  headingLevel?: 3 | 4;
}

interface Line {
  warn: boolean;
  text: string;
}

let {changes, entry, headingLevel = 3}: Props = $props();

// The daemon names each backend setting that differs; a name this host does not know is shown as sent.
const SETTING_KEYS: Readonly<Record<string, string>> = {
  kind: 'settings.plugin-manager.update-setting-kind',
  runtime: 'settings.plugin-manager.update-setting-runtime',
  protocolVersion: 'settings.plugin-manager.update-setting-protocol-version',
  command: 'settings.plugin-manager.update-setting-command',
  args: 'settings.plugin-manager.update-setting-args',
  packages: 'settings.plugin-manager.update-setting-packages',
  hostServices: 'settings.plugin-manager.update-setting-host-services',
  routes: 'settings.plugin-manager.update-setting-routes',
};

// `exec:` entries read like the approval dialog's own list; every other capability is shown as declared.
function capabilityLines(capabilities: readonly string[], receivesEvents: boolean): Line[] {
  const exec = summarizeExec(capabilities);
  const lines: Line[] = [];

  if (exec?.anyProgram === true) {
    lines.push({warn: true, text: hostT('settings.plugin-manager.exec-any')});
  }

  if (exec !== undefined && exec.programs.length > 0) {
    lines.push({warn: false, text: hostT('settings.plugin-manager.exec-runs', {names: exec.programs.join(', ')})});
  }

  if (exec !== undefined && exec.ownPrograms.length > 0) {
    lines.push({warn: true, text: hostT('settings.plugin-manager.exec-own', {names: exec.ownPrograms.join(', ')})});
  }

  for (const capability of capabilities) {
    if (!isExecCapability(capability) && !(receivesEvents && isEventsCapability(capability))) {
      lines.push({warn: false, text: capability});
    }
  }

  return lines;
}

// The script gets a warning line of its own instead of a name in the settings list; the review under the changes gives the file.
const REMOVE_SCRIPT_SETTING = 'removeCommand';

let settings = $derived(
  (changes.backendSettings ?? []).filter((name) => name !== REMOVE_SCRIPT_SETTING).map((name) => {
    const key = SETTING_KEYS[name];

    return key === undefined ? name : hostT(key);
  }),
);
let scriptChanged = $derived(changes.backendSettings?.includes(REMOVE_SCRIPT_SETTING) === true);
let receivesEvents = $derived(backendReceivesEvents(entry));
let events = $derived.by(() => {
  if (!receivesEvents) {
    return {added: [], removed: []};
  }

  const after = entry.capabilities ?? [];
  const kept = after.filter((capability) => !changes.addedCapabilities?.includes(capability));

  return compareEvents([...kept, ...(changes.removedCapabilities ?? [])], after);
});
let added = $derived(capabilityLines(changes.addedCapabilities ?? [], receivesEvents));
let removed = $derived(capabilityLines(changes.removedCapabilities ?? [], receivesEvents));
let hasFileOrSettingChanges = $derived(
  changes.backendFiles || changes.otherFiles || changes.authorChanged === true || changes.sourceChanged === true
    || changes.historyChanged === true || changes.historyReset === true || (changes.backendSettings ?? []).length > 0,
);
let hasChanges = $derived(
  hasFileOrSettingChanges || added.length > 0 || removed.length > 0 || events.added.length > 0
    || events.removed.length > 0,
);
</script>

{#if hasChanges}
  <section class="mndw-update-changes">
    <svelte:element
      this={`h${headingLevel}`}
      class="mndw-update-changes__title"
    >
      {hostT('settings.plugin-manager.update-changes-title')}
    </svelte:element>
    {#if hasFileOrSettingChanges}
      <ul class="mndw-update-changes__list">
        {#if changes.authorChanged === true}
          <li class="mndw-update-changes__author-changed mndw-update-changes__warning">
            {hostT('settings.plugin-manager.update-author-changed')}
          </li>
        {/if}
        {#if changes.sourceChanged === true}
          <li class="mndw-update-changes__source-changed mndw-update-changes__warning">
            {hostT('settings.plugin-manager.update-source-changed')}
          </li>
        {/if}
        {#if changes.backendFiles}
          <li class="mndw-update-changes__backend-files">{hostT('settings.plugin-manager.update-backend-files')}</li>
        {/if}
        {#if changes.otherFiles}
          <li class="mndw-update-changes__other-files">{hostT('settings.plugin-manager.update-other-files')}</li>
        {/if}
        {#if settings.length > 0}
          <li class="mndw-update-changes__settings">
            {hostT('settings.plugin-manager.update-backend-settings', {names: settings.join(', ')})}
          </li>
        {/if}
        {#if changes.historyChanged === true}
          <li class="mndw-update-changes__history">{hostT('settings.plugin-manager.update-history-changed')}</li>
        {/if}
        {#if changes.historyReset === true}
          <li class="mndw-update-changes__history-reset mndw-update-changes__warning">
            {hostT('settings.plugin-manager.update-history-reset')}
          </li>
        {/if}
        {#if scriptChanged}
          <li class="mndw-update-changes__remove-script mndw-update-changes__warning">
            {hostT('settings.plugin-manager.update-remove-script')}
          </li>
        {/if}
      </ul>
    {/if}

    {#if added.length > 0 || events.added.length > 0}
      <div class="mndw-update-changes__part">
        <p class="mndw-update-changes__label">{hostT('settings.plugin-manager.update-capabilities-added')}</p>
        {#if added.length > 0}
          <ul class="mndw-update-changes__added">
            {#each added as line (line.text)}
              <li class:mndw-update-changes__warning={line.warn}>{line.text}</li>
            {/each}
          </ul>
        {/if}
        {#if events.added.length > 0}
          <div class="mndw-update-changes__events">
            <p class="mndw-update-changes__events-title">{hostT('settings.plugin-manager.events-title')}</p>
            <ul class="mndw-update-changes__events-added">
              {#each events.added as line (line.key ?? line.topic)}
                <li class:mndw-update-changes__warning={line.warn}>{eventsLineText(line, hostT)}</li>
              {/each}
            </ul>
          </div>
        {/if}
      </div>
    {/if}

    {#if removed.length > 0 || events.removed.length > 0}
      <div class="mndw-update-changes__part">
        <p class="mndw-update-changes__label">{hostT('settings.plugin-manager.update-capabilities-removed')}</p>
        {#if removed.length > 0}
          <ul class="mndw-update-changes__removed">
            {#each removed as line (line.text)}
              <li>{line.text}</li>
            {/each}
          </ul>
        {/if}
        {#if events.removed.length > 0}
          <div class="mndw-update-changes__events">
            <p class="mndw-update-changes__events-title">{hostT('settings.plugin-manager.events-title')}</p>
            <ul class="mndw-update-changes__events-removed">
              {#each events.removed as line (line.key ?? line.topic)}
                <li>{eventsLineText(line, hostT)}</li>
              {/each}
            </ul>
          </div>
        {/if}
      </div>
    {/if}
  </section>
{/if}

<style>
.mndw-update-changes {
  display: grid;
  gap: var(--mndw-space-1);
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.mndw-update-changes__part,
.mndw-update-changes__events {
  display: grid;
  gap: var(--mndw-space-1);
}

.mndw-update-changes__events {
  margin-left: var(--mndw-space-3);
  padding-left: var(--mndw-space-2);
  border-left: 1px solid var(--mndw-border);
}

.mndw-update-changes__title,
.mndw-update-changes__label,
.mndw-update-changes__events-title {
  margin: 0;
}

.mndw-update-changes__label,
.mndw-update-changes__events-title {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-update-changes ul {
  display: grid;
  gap: var(--mndw-space-1);
  margin: 0;
  padding: 0;
  list-style: none;
  overflow-wrap: anywhere;
}

.mndw-update-changes__added,
.mndw-update-changes__removed,
.mndw-update-changes__events-added,
.mndw-update-changes__events-removed {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
}

.mndw-update-changes ul .mndw-update-changes__warning {
  color: var(--mndw-warning);
  font-weight: var(--mndw-weight-semibold);
}
</style>
