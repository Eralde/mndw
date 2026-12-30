<script lang="ts">
import {hostT} from '../../../services/host-i18n.svelte.js';
import type {PluginRowState} from './reconcile.js';

interface Props {
  row: PluginRowState | undefined;
  name: string;
  onRefresh: () => void;
  onKeepNotice: (name: string) => void;
}

let {row, name, onRefresh, onKeepNotice}: Props = $props();

const tone = $derived(row?.state === 'error' ? 'danger' : row?.state === 'notice-rejected' ? 'warning' : 'info');
const role = $derived(row?.state === 'error' ? 'alert' : 'status');
</script>

<!-- What happened to the row's own operation, or that its outcome is not known yet; one look in every kind of row. -->
{#if row !== undefined && row.message !== ''}
  <div
    class="mndw-alert mndw-alert--{tone}"
    {role}
  >
    <span>{row.message}</span>
    {#if row.state === 'notice-finishing' || row.state === 'outcome-unknown'}
      <mndw-button
        class="mndw-installed__refresh"
        variant="ghost"
        onclick={onRefresh}
      >
        {hostT('settings.plugin-manager.refresh')}
      </mndw-button>
      <mndw-button
        class="mndw-installed__keep"
        variant="ghost"
        onclick={() => onKeepNotice(name)}
      >
        {hostT('settings.plugin-manager.keep-notice')}
      </mndw-button>
    {/if}
  </div>
{/if}
