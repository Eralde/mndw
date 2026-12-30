<script lang="ts">
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {getPluginListPresentation} from '../../../services/plugin-catalog.service.js';
import {appState} from '../../../state/app.svelte.js';
import type {CatalogDetails} from './catalog-model.js';
import CapabilityReview, {pluginOriginText} from './CapabilityReview.svelte';
import {formatSize} from './format-size.js';
import PluginRiskWarning from './PluginRiskWarning.svelte';
import {pluginHasBackend} from './plugin-backend.js';
import UpdateChanges from './UpdateChanges.svelte';
import {compareVersions} from './version-compare.js';

interface Props {
  entry: PluginListEntry;
  /** What the catalog says about the version being installed from it; an upload has none. */
  details?: CatalogDetails | undefined;
  close: (result: 'approve' | 'deny') => void;
}

let {entry, details = undefined, close}: Props = $props();
let label = $derived(getPluginListPresentation(entry, appState.locale).label);
// An installed plugin's staged update; the installed version keeps running until the operator decides.
let update = $derived(entry.pendingUpdate);
let direction = $derived(update === undefined ? undefined : compareVersions(entry.version, update.version));
let approveText = $derived(
  update === undefined
    ? hostT('settings.backend-approval-approve')
    : hostT(update.needsApproval ? 'settings.update-approve' : 'settings.update-confirm'),
);
let denyText = $derived(
  update === undefined
    ? hostT('settings.backend-approval-deny')
    : hostT('settings.update-decline'),
);
// The declaration names the plugin in bold, and its position in the sentence differs by language.
const LABEL_MARK = '\uE000';
let declaration = $derived.by(() => {
  if (update === undefined) {
    return undefined;
  }

  const [before = '', after = ''] = hostT(
    update.needsApproval ? 'settings.update-approval-declaration' : 'settings.update-confirm-declaration',
    {label: LABEL_MARK},
  ).split(LABEL_MARK);

  return {before, after};
});
// Plain confirm skips CapabilityReview, so the dialog shows the origin line itself.
let originText = $derived(pluginOriginText(update?.entry ?? entry));
</script>

<div class="mndw-approval">
  {#if update === undefined}
    <p class="mndw-approval__declaration">
      <strong>{label}</strong>
      {
        hostT(
          pluginHasBackend(entry)
            ? 'settings.backend-approval-declaration'
            : 'settings.plugin-approval-declaration',
        )
      }
    </p>
  {:else if declaration !== undefined}
    <p class="mndw-approval__declaration">
      {declaration.before}<strong>{label}</strong>{declaration.after}
    </p>
  {/if}

  {#if update !== undefined && !update.needsApproval && originText !== undefined}
    <p class="mndw-approval__origin">{originText}</p>
  {/if}

  <p class="mndw-approval__id">
    {hostT('settings.plugin-manager.plugin-id')}: <code>{entry.name}</code>
  </p>

  {#if details !== undefined}
    <p class="mndw-approval__details">
      <span>{hostT('settings.plugin-manager.catalog.version', {version: details.version})}</span>
      {#if details.size !== undefined}
        <span>{formatSize(details.size, appState.locale)}</span>
      {/if}
      <span>{hostT('settings.plugin-manager.catalog.license', {license: details.license})}</span>
      {#if details.sourceHref !== undefined}
        <a
          class="mndw-link"
          href={details.sourceHref}
          target="_blank"
          rel="noopener noreferrer"
        >{hostT('settings.plugin-manager.catalog.source')}</a>
      {/if}
    </p>
  {/if}

  {#if direction === 'older'}
    <p
      class="mndw-approval__downgrade mndw-alert mndw-alert--warning"
      role="note"
    >
      {hostT('settings.update-downgrade-warning')}
    </p>
  {/if}

  {#if update === undefined || update.needsApproval}
    <PluginRiskWarning />
  {/if}

  {#if update !== undefined}
    <UpdateChanges
      changes={update.changes}
      entry={update.entry}
      headingLevel={3}
    />
  {/if}

  {#if update === undefined || update.needsApproval}
    <CapabilityReview
      entry={update?.entry ?? entry}
      headingLevel={3}
    />
  {/if}

  <div class="mndw-approval__actions">
    <mndw-button
      class="mndw-approval__deny"
      variant="danger"
      onclick={() => close('deny')}
    >
      {denyText}
    </mndw-button>
    <mndw-button
      class="mndw-approval__approve"
      variant="primary"
      onclick={() => close('approve')}
    >
      {approveText}
    </mndw-button>
  </div>
</div>

<style>
.mndw-approval {
  display: grid;
  min-width: min(420px, calc(100vw - var(--mndw-space-6)));
  gap: var(--mndw-space-4);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.mndw-approval__origin,
.mndw-approval__declaration {
  margin: 0;
  font: var(--mndw-type-body);
}

.mndw-approval__origin {
  overflow-wrap: anywhere;
}

.mndw-approval__id {
  margin: calc(var(--mndw-space-2) * -1) 0 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-approval__id code {
  font-family: var(--mndw-font-mono);
  overflow-wrap: anywhere;
}

/* The facts about the plugin read as one group with its ID. */
.mndw-approval__details {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-1) var(--mndw-space-3);
  margin: calc(var(--mndw-space-1) - var(--mndw-space-4)) 0 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  overflow-wrap: anywhere;
}

.mndw-approval__downgrade {
  margin: 0;
}

.mndw-approval__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--mndw-space-2);
}
</style>
