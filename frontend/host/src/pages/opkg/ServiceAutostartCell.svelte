<script lang="ts">
import type {MndwSwitch} from '@mndw/ui';
import {hostT} from '../../services/host-i18n.svelte.js';
import type {ServiceRow} from './service-row.js';

type Props = {row: ServiceRow; onToggle: (enabled: boolean) => void};

let {row, onToggle}: Props = $props();

const disabled = $derived.by(() => row.busy || row.service.protected || row.service.autostartPinned);

const ariaLabel = $derived.by(() =>
  row.service.enabledAtBoot
    ? hostT('services.disable-at-boot')
    : hostT('services.enable-at-boot')
);

// Why the switch cannot be used. A disabled control takes no focus, so that reason sits on a focusable wrapper.
const lockReason = $derived.by(() => {
  if (row.service.protected) {
    return hostT('services.protected');
  }
  if (row.service.autostartPinned) {
    return hostT('services.autostart-pinned');
  }

  return undefined;
});

// A form-associated switch that becomes disabled loses focus in the browser. When the row gets locked under the
// keyboard (a toggle answered with a conflict), the wrapper that carries the reason takes the focus over, so the user
// stays on this cell and hears why.
let wrapper: HTMLSpanElement | undefined = $state();
let focusMovesToWrapper = false;

$effect.pre(() => {
  if (lockReason !== undefined) {
    focusMovesToWrapper = wrapper?.contains(document.activeElement) === true && wrapper.tabIndex < 0;
  }
});

$effect(() => {
  if (lockReason !== undefined && focusMovesToWrapper) {
    focusMovesToWrapper = false;

    wrapper?.focus();
  }
});

const onChange = (event: Event): void => {
  const control = event.currentTarget as MndwSwitch;
  control.checked = row.service.enabledAtBoot;

  onToggle(!row.service.enabledAtBoot);
};
</script>

<!-- One wrapper in both states, so a row that becomes pinned after a toggle keeps the switch node.
     Only the tab stop changes: a locked switch takes no focus, so the wrapper carries the reason. -->
<mndw-tooltip text={lockReason ?? ariaLabel}>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <span
    bind:this={wrapper}
    class="lock-reason"
    class:row={row.compact}
    tabindex={lockReason === undefined ? undefined : 0}
  >
    <!-- In a compact row the visible text names the switch, so it gets no aria-label that would say something else. -->
    <mndw-switch
      checked={row.service.enabledAtBoot}
      {disabled}
      aria-label={row.compact ? undefined : ariaLabel}
      onchange={onChange}
    >{#if row.compact}{hostT('services.autostart')}{/if}</mndw-switch>
  </span>
</mndw-tooltip>

<style>
.lock-reason { display: inline-flex; }
/* The word and its switch stand in the row of the buttons, at its end, and the word comes first in every window. This
   is a row of actions and not of a form: the kit's rule for wide windows (the switch before its text) is made for
   forms, where every row looks the same. A narrow cell moves the pair together to a second line, still at the end.
   The track is a documented part of the switch; its order puts it after the word without a second layout value. */
.lock-reason.row { align-items: center; min-height: var(--mndw-target-min); margin-inline-start: auto; }
/* At a very large text size a long word must wrap inside the cell instead of pushing the switch out of it. */
.lock-reason.row mndw-switch { overflow-wrap: anywhere; }
.lock-reason.row mndw-switch::part(track) { order: 1; }
</style>
