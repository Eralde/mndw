<script lang="ts">
import type {PackageEntry} from '../../services/opkg-client.js';
import {watchTruncation} from './truncation.js';

type Props = {row: PackageEntry; value: string; colId: string};

let {row, value, colId}: Props = $props();
let truncated = $state(false);
</script>

<mndw-tooltip text={truncated ? value : ''}>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <span
    class="ver-value"
    data-col={colId}
    tabindex={truncated ? 0 : undefined}
    {@attach watchTruncation((isTruncated) => truncated = isTruncated)}
  >{value}</span></mndw-tooltip>{#if row.newVersion}<span class="new-version">&rarr; {row.newVersion}</span>{/if}

<style>
.ver-value { display: inline-block; max-width: 16ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; vertical-align: bottom; }
.new-version { color: var(--mndw-warning); margin-left: 0.125rem; }
</style>
