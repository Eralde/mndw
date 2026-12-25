<script lang="ts">
import {hostT} from '../../../services/host-i18n.svelte.js';
</script>

<div
  class="mndw-alert mndw-alert--warning mndw-plugin-risk-warning"
  role="note"
>
  <p>{hostT('settings.plugin-risk-warning-intro')}</p>
  <p>{hostT('settings.plugin-risk-warning-page')}</p>
  <p>{hostT('settings.plugin-risk-warning-trust')}</p>
</div>

<style>
/* The warning sits in grids and narrow modals: it wraps long words instead of widening its parent. */
.mndw-plugin-risk-warning {
  min-width: 0;
  overflow-wrap: anywhere;
}

.mndw-plugin-risk-warning > p {
  margin: 0;
}

.mndw-plugin-risk-warning > p + p {
  margin-top: var(--mndw-space-2);
}
</style>
