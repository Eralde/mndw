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

<!-- The badge, the PID and the reason the service is protected all use the caption line, so the line has the height of
     one caption line in every state and a service that starts or stops moves nothing below it. -->
<div class="state-line">
  <span class="mndw-badge {toneClass}">{label}</span>
  {#if row.service.pid !== undefined}
    <span class="pid">{hostT('services.pid', {pid: row.service.pid})}</span>
  {/if}
  {#if row.service.protected}
    <mndw-tooltip text={hostT('services.protected')}>
      <!-- A disabled control takes no focus, so the reason for the dimmed ones is a stop of its own. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <span
        class="protected-label"
        class:own-line={!row.compact}
        tabindex="0"
      ><span aria-hidden="true">{hostT('services.protected-label')}</span><span class="mndw-visually-hidden">{
          hostT('services.protected')
        }</span></span>
    </mndw-tooltip>
  {/if}
</div>

<style>
.state-line { display: flex; min-width: 0; flex-wrap: wrap; align-items: center; gap: 0.25rem var(--mndw-space-2); font: var(--mndw-type-caption); }
.pid, .protected-label { color: var(--mndw-text-subtle); font: var(--mndw-type-caption); }
/* The wide column fits the state and the PID. Protected is a fact of the service and not of its state, so there it always
   takes a line of its own and the line of a service does not change when the service starts or stops. */
.protected-label.own-line { flex-basis: 100%; }
</style>
