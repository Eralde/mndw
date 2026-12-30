<script lang="ts">
import type {MndwAccordionItem, MndwAccordionToggleDetail, MndwCheckbox} from '@mndw/ui';
import {tick} from 'svelte';

import type {RefusedPlugin} from '../../../runtime/mgmt-list-schema.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import RowNotice from './RowNotice.svelte';
import type {PluginRowState} from './reconcile.js';

interface Props {
  item: RefusedPlugin;
  label: string;
  expanded: boolean;
  confirming: boolean;
  row: PluginRowState | undefined;
  onExpandedChange: (open: boolean) => void;
  onDelete: (name: string, deleteData: boolean) => void;
  onRequestConfirm: (name: string) => void;
  onCancelConfirm: () => void;
  onRefresh: () => void;
  onKeepNotice: (name: string) => void;
}

let {
  item,
  label,
  expanded,
  confirming,
  row,
  onExpandedChange,
  onDelete,
  onRequestConfirm,
  onCancelConfirm,
  onRefresh,
  onKeepNotice,
}: Props = $props();

type Focusable = HTMLElement & {updateComplete?: Promise<unknown>};

let rowElement: MndwAccordionItem | undefined = $state();
let cancelButton: Focusable | undefined = $state();
let deleteButton: Focusable | undefined = $state();
// Set by this row's own Delete or Cancel, so a confirmation opened or closed elsewhere never moves focus.
let confirmClicked = false;
// Starts checked on every confirmation, as in an installed plugin's own delete.
let deleteData = $state(true);

const busy = $derived(row?.state === 'working' || row?.state === 'reconciling');
const reason = $derived(
  hostT(
    item.reason.code === 'unsupported-version'
      ? 'settings.plugin-manager.refused-reason-unsupported-version'
      : 'settings.plugin-manager.refused-reason-invalid',
  ),
);

function requestConfirm(): void {
  confirmClicked = true;
  deleteData = true;

  onRequestConfirm(item.name);
}

function cancelConfirm(): void {
  confirmClicked = true;

  onCancelConfirm();
}

/** A freshly rendered custom element becomes focusable (tabindex) only after its first update. */
function focusAfterUpdate(target: Focusable | undefined): void {
  void (target?.updateComplete ?? Promise.resolve()).then(() => target?.focus({preventScroll: true}));
}

// The confirmation replaces Delete, so focus follows it: to Cancel when it opens, back to Delete when it closes. A
// delete that succeeds removes the row, and this effect with it.
$effect(() => {
  const open = confirming;

  if (!confirmClicked) {
    return;
  }

  confirmClicked = false;
  void tick().then(() => focusAfterUpdate(open ? cancelButton : deleteButton ?? rowElement));
});

function onItemToggle(event: Event): void {
  if (event.target === event.currentTarget) {
    onExpandedChange((event as CustomEvent<MndwAccordionToggleDetail>).detail.open);
  }
}
</script>

<mndw-accordion-item
  bind:this={rowElement}
  class="mndw-installed__item"
  role="listitem"
  data-plugin={item.name}
  heading-level={4}
  open={expanded}
  onmndwaccordiontoggle={onItemToggle}
>
  <span
    slot="title"
    class="mndw-installed__lead"
  >
    <strong class="mndw-installed__identity">{label}</strong>
  </span>

  <div
    slot="status"
    class="mndw-installed__notes"
  >
    <!-- A plugin this mndw cannot run is a failure: it is said in the closed row, in the failure tone. -->
    <p class="mndw-installed__status mndw-installed__status--failed">{reason}</p>

    <RowNotice
      {row}
      name={item.name}
      {onRefresh}
      {onKeepNotice}
    />

    <!-- Always visible: a pending delete stays on screen when the operator collapses the row. -->
    {#if confirming}
      <div
        class="mndw-installed__confirmation"
        role="group"
        aria-labelledby={`mndw-refused-question-${item.name}`}
      >
        <p id={`mndw-refused-question-${item.name}`}>
          {hostT('settings.plugin-manager.delete-confirmation', {label})}
        </p>
        {#if item.approval === 'approved'}
          <!-- A plugin that was never approved never ran, so it has no device settings to undo. -->
          <p>{hostT('settings.plugin-manager.delete-keeps-device-settings')}</p>
        {/if}
        <mndw-checkbox
          class="mndw-installed__delete-data"
          checked={deleteData}
          disabled={busy}
          onchange={(event: Event) => {
            const checkbox = event.currentTarget as MndwCheckbox | null;

            if (checkbox !== null) {
              deleteData = checkbox.checked;
            }
          }}
        >
          {hostT('settings.plugin-manager.delete-data')}
        </mndw-checkbox>
        <div class="mndw-installed__confirmation-actions">
          <mndw-button
            bind:this={cancelButton}
            class="mndw-installed__cancel"
            variant="secondary"
            disabled={busy}
            onclick={cancelConfirm}
          >
            {hostT('settings.plugin-manager.cancel')}
          </mndw-button>
          <mndw-button
            class="mndw-installed__confirm"
            variant="danger"
            disabled={busy}
            onclick={() => {
              confirmClicked = true;

              onDelete(item.name, deleteData);
            }}
          >
            {hostT('settings.plugin-manager.delete-plugin')}
          </mndw-button>
        </div>
      </div>
    {/if}
  </div>

  {#if expanded}
    <div class="mndw-installed__details">
      <p class="mndw-installed__id">{item.version === undefined ? item.name : `${item.name} · ${item.version}`}</p>
      <p>{hostT('settings.plugin-manager.refused-intro')}</p>
      <!-- The validator's sentence is English and quotes the manifest: a plain technical line, never markup. -->
      {#if item.reason.detail !== undefined && item.reason.detail !== ''}
        <p class="mndw-installed__detail">{item.reason.detail}</p>
      {/if}
      {#if !confirming}
        <div class="mndw-installed__actions">
          <mndw-button
            bind:this={deleteButton}
            class="mndw-installed__delete"
            variant="danger"
            disabled={busy}
            onclick={requestConfirm}
          >
            {hostT('settings.plugin-manager.delete')}
          </mndw-button>
        </div>
      {/if}
    </div>
  {/if}
</mndw-accordion-item>

<style>
.mndw-installed__item p {
  margin: 0;
}

.mndw-installed__lead {
  display: block;
  min-width: 0;
  padding-block: var(--mndw-space-1);
}

.mndw-installed__identity {
  display: block;
  font: var(--mndw-type-body);
  font-weight: var(--mndw-weight-semibold);
  overflow-wrap: anywhere;
  text-box: trim-both ex alphabetic;
}

.mndw-installed__notes {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-2);
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.mndw-installed__status {
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

.mndw-installed__status--failed {
  color: var(--mndw-danger);
}

.mndw-installed__details {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-2);
  font: var(--mndw-type-body);
}

.mndw-installed__id,
.mndw-installed__detail {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
  overflow-wrap: anywhere;
}

.mndw-installed__confirmation {
  display: grid;
  gap: var(--mndw-space-2);
  padding: var(--mndw-space-2);
  border: 1px solid var(--mndw-warning);
  border-radius: var(--mndw-radius-sm);
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

.mndw-installed__actions,
.mndw-installed__confirmation-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  justify-content: flex-end;
}
</style>
