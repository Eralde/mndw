<script lang="ts">
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {getPluginListPresentation} from '../../../services/plugin-catalog.service.js';
import {appState} from '../../../state/app.svelte.js';
import CapabilityReview from './CapabilityReview.svelte';

interface Props {
  entry: PluginListEntry;
  close: (result: 'approve' | 'deny') => void;
}

let {entry, close}: Props = $props();
let label = $derived(getPluginListPresentation(entry, appState.locale).label);
</script>

<div class="mndw-approval">
  <p class="mndw-approval__declaration">
    <strong>{label}</strong>
    {hostT('settings.backend-approval-declaration')}
  </p>

  <p class="mndw-approval__id">
    {hostT('settings.plugin-manager.plugin-id')}: <code>{entry.name}</code>
  </p>

  <div
    class="mndw-alert mndw-alert--warning mndw-plugin-risk-warning"
    role="note"
  >
    <p>{hostT('settings.plugin-risk-warning-intro')}</p>
    <p>{hostT('settings.plugin-risk-warning-page')}</p>
    <p>{hostT('settings.plugin-risk-warning-trust')}</p>
  </div>

  <CapabilityReview
    {entry}
    headingLevel={3}
  />

  <div class="mndw-approval__actions">
    <mndw-button
      class="mndw-approval__deny"
      variant="danger"
      onclick={() => close('deny')}
    >
      {hostT('settings.backend-approval-deny')}
    </mndw-button>
    <mndw-button
      class="mndw-approval__approve"
      variant="primary"
      onclick={() => close('approve')}
    >
      {hostT('settings.backend-approval-approve')}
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

.mndw-approval__declaration {
  margin: 0;
  font: var(--mndw-type-body);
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

.mndw-plugin-risk-warning > p {
  margin: 0;
}

.mndw-plugin-risk-warning > p + p {
  margin-top: var(--mndw-space-2);
}

.mndw-approval__actions {
  display: flex;
  justify-content: flex-end;
  gap: var(--mndw-space-2);
}
</style>
