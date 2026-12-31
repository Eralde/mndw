<script lang="ts">
import {hostT} from '../../services/host-i18n.svelte.js';
import type {PackageCellRow} from './package-actions-renderer.svelte.js';
import {watchTruncation} from './truncation.js';

type Props = {row: PackageCellRow; value: string; colId: string};

let {row, value, colId}: Props = $props();

const statusLabel = $derived.by(() =>
  row.status === 'installed'
    ? hostT('packages.status-installed')
    : row.status === 'update_available'
    ? hostT('packages.update-available')
    : hostT('packages.available')
);
const compactMeta = $derived(
  `${row.version}${row.newVersion === undefined ? '' : ` → ${row.newVersion}`} · ${statusLabel}`,
);
// Each line shows its full text in a hint only while it is cut off; a wrapped description never is.
let nameTruncated = $state(false);
let descriptionTruncated = $state(false);
let metaTruncated = $state(false);
</script>

<div class="name-block">
  <mndw-tooltip text={nameTruncated ? value : ''}>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <span
      class="package-name"
      tabindex={nameTruncated ? 0 : undefined}
      {@attach watchTruncation((truncated) => nameTruncated = truncated)}
    >{value}</span></mndw-tooltip>
  {#if row.description !== ''}<mndw-tooltip text={descriptionTruncated ? row.description : ''}>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <span
        class="package-description"
        class:wrap={row.compact}
        tabindex={descriptionTruncated ? 0 : undefined}
        {@attach watchTruncation((truncated) => descriptionTruncated = truncated)}
      >{row.description}</span></mndw-tooltip>{/if}
  {#if row.compact}<mndw-tooltip text={metaTruncated ? compactMeta : ''}>
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <span
        class="package-compact-meta"
        tabindex={metaTruncated ? 0 : undefined}
        {@attach watchTruncation((truncated) => metaTruncated = truncated)}
      ><span>{row.version}</span>{#if row.newVersion}<span class="version-change">&nbsp;→ {
              row.newVersion
            }</span>{/if}<span aria-hidden="true">&nbsp;·&nbsp;</span><span>{
          statusLabel
        }</span></span></mndw-tooltip>{/if}
</div>

<style>
/* The box is as high as the buttons beside it and keeps its text at the top, so the first line stands at one height in
   every row. The check box and the chevron of the row are put at that height in PackagesPanel. */
.name-block {
  box-sizing: border-box;
  min-height: var(--mndw-control-h);
  padding-block-start: max(0px, calc((var(--mndw-target-min) - 1lh) / 2 - var(--mndw-space-2)));
}
.package-name {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: var(--mndw-weight-semibold);
}
.package-description {
  display: block;
  overflow: hidden;
  color: var(--mndw-text-subtle);
  font: var(--mndw-type-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.package-description.wrap {
  overflow: visible;
  text-overflow: clip;
  overflow-wrap: anywhere;
  white-space: normal;
}
.package-compact-meta {
  display: block;
  overflow: hidden;
  color: var(--mndw-text-subtle);
  font: var(--mndw-type-caption);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.package-compact-meta .version-change { color: var(--mndw-warning); }
</style>
