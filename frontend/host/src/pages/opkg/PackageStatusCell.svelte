<script lang="ts">
import type {PackageEntry} from '../../services/opkg-client.js';
import {hostT} from '../../services/host-i18n.svelte.js';

type Props = {row: PackageEntry; value: PackageEntry['status']; colId: string};

let {row, value, colId}: Props = $props();

const label = $derived.by(() =>
  value === 'installed'
    ? hostT('packages.status-installed')
    : value === 'update_available'
    ? hostT('packages.update-available')
    : value === 'available'
    ? hostT('packages.available')
    : value
);
const toneClass = $derived.by(() =>
  value === 'installed' ? 'mndw-badge--success' : value === 'update_available' ? 'mndw-badge--warning' : ''
);
</script>

<span
  class="mndw-badge {toneClass}"
  data-col={colId}
>{label}</span>
