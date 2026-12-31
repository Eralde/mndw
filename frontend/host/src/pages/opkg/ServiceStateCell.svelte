<script lang="ts">
import type {ServiceState} from '../../services/service-client.js';
import {hostT} from '../../services/host-i18n.svelte.js';
import type {ServiceRow} from './service-row.js';

type Props = {row: ServiceRow};

let {row}: Props = $props();

const TONE: Record<ServiceState, string> = {
  running: 'mndw-badge--success',
  stopped: 'mndw-badge--warning',
  unknown: '',
};

const toneClass = $derived.by(() => TONE[row.service.state] ?? '');
const label = $derived.by(() =>
  row.rowError
    ? hostT('services.probe-failed')
    : hostT(`services.state-${row.service.state}`)
);
</script>

<span class="mndw-badge {toneClass}">{label}</span>
{#if row.service.pid !== undefined}
  <small class="pid">{hostT('services.pid', {pid: row.service.pid})}</small>
{/if}

<style>
.pid { display: block; color: var(--mndw-text-subtle); }
</style>
