<script lang="ts">
import type {MndwCheckbox} from '@mndw/ui';

import type {RefusedPlugin} from '../../../runtime/mgmt-list-schema.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import type {PluginRowState} from './reconcile.js';

interface Props {
  items: RefusedPlugin[];
  confirmingName: string | null;
  rowStateFor: (name: string) => PluginRowState | undefined;
  onDelete: (name: string, deleteData: boolean) => void;
  onRequestConfirm: (name: string) => void;
  onCancelConfirm: () => void;
  onRefresh: () => void;
  onKeepNotice: (name: string) => void;
}

let {
  items,
  confirmingName,
  rowStateFor = () => undefined,
  onDelete,
  onRequestConfirm,
  onCancelConfirm,
  onRefresh = () => {},
  onKeepNotice = () => {},
}: Props = $props();

// Starts checked on every confirmation, as in an installed plugin's own delete.
let deleteData = $state(true);

function requestConfirm(name: string): void {
  deleteData = true;

  onRequestConfirm(name);
}
</script>

<section
  class="mndw-refused"
  aria-labelledby="mndw-refused-title"
>
  <h3 id="mndw-refused-title">{hostT('settings.plugin-manager.refused-title')}</h3>
  <p class="mndw-refused__intro">{hostT('settings.plugin-manager.refused-intro')}</p>

  <ul class="mndw-refused__list">
    {#each items as item (item.name)}
      {@const label = item.label ?? item.name}
      {@const row = rowStateFor(item.name)}
      {@const rowTone = row?.state === 'error'
        ? 'danger'
        : row?.state === 'notice-rejected'
        ? 'warning'
        : 'info'}
      {@const rowRole = row?.state === 'error' ? 'alert' : 'status'}
      {@const busy = row?.state === 'working' || row?.state === 'reconciling'}
      <li class="mndw-refused__item">
        <div class="mndw-refused__identity">
          <strong>{label}</strong>
          <span>{item.version === undefined ? item.name : `${item.name} · ${item.version}`}</span>
        </div>

        <p class="mndw-refused__reason">
          {
            hostT(
              item.reason.code === 'unsupported-version'
                ? 'settings.plugin-manager.refused-reason-unsupported-version'
                : 'settings.plugin-manager.refused-reason-invalid',
            )
          }
        </p>
        {#if item.reason.detail !== undefined && item.reason.detail !== ''}
          <p class="mndw-refused__detail">{item.reason.detail}</p>
        {/if}

        {#if row !== undefined && row.message !== ''}
          <div
            class="mndw-alert mndw-alert--{rowTone}"
            role={rowRole}
          >
            <span>{row.message}</span>
            {#if row.state === 'notice-finishing'
            || row.state === 'outcome-unknown'}
              <mndw-button
                class="mndw-refused__refresh"
                variant="ghost"
                onclick={onRefresh}
              >
                {hostT('settings.plugin-manager.refresh')}
              </mndw-button>
              <mndw-button
                class="mndw-refused__keep"
                variant="ghost"
                onclick={() => onKeepNotice(item.name)}
              >
                {hostT('settings.plugin-manager.keep-notice')}
              </mndw-button>
            {/if}
          </div>
        {/if}

        {#if confirmingName === item.name}
          <div
            class="mndw-refused__confirmation"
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
              class="mndw-refused__delete-data"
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
            <div class="mndw-refused__actions">
              <mndw-button
                class="mndw-refused__cancel"
                variant="secondary"
                disabled={busy}
                onclick={onCancelConfirm}
              >
                {hostT('settings.plugin-manager.cancel')}
              </mndw-button>
              <mndw-button
                class="mndw-refused__confirm"
                variant="danger"
                disabled={busy}
                onclick={() => onDelete(item.name, deleteData)}
              >
                {hostT('settings.plugin-manager.delete-plugin')}
              </mndw-button>
            </div>
          </div>
        {:else}
          <div class="mndw-refused__actions">
            <mndw-button
              class="mndw-refused__delete"
              variant="danger"
              disabled={busy}
              onclick={() => requestConfirm(item.name)}
            >
              {hostT('settings.plugin-manager.delete')}
            </mndw-button>
          </div>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
.mndw-refused {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.mndw-refused h3,
.mndw-refused p {
  margin: 0;
}

.mndw-refused__intro,
.mndw-refused__reason {
  font: var(--mndw-type-body);
}

.mndw-refused__list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  margin: 0;
  padding: 0;
  list-style: none;
}

.mndw-refused__item {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  padding: var(--mndw-space-3);
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-sm);
  background: var(--mndw-surface-raised);
}

.mndw-refused__identity {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  overflow-wrap: anywhere;
  gap: var(--mndw-space-1);
}

.mndw-refused__identity strong {
  font: var(--mndw-type-body);
  font-weight: var(--mndw-weight-semibold);
}

.mndw-refused__identity span {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
}

/* The validator's sentence is English and quotes the manifest: shown as a plain technical line, never as markup. */
.mndw-refused__detail {
  overflow-wrap: anywhere;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
}

.mndw-refused__confirmation {
  display: grid;
  gap: var(--mndw-space-2);
  padding: var(--mndw-space-2);
  border: 1px solid var(--mndw-warning);
  border-radius: var(--mndw-radius-sm);
  overflow-wrap: anywhere;
  font: var(--mndw-type-body);
}

.mndw-refused__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--mndw-space-2);
}
</style>
