<script lang="ts">
import type {PluginListEntry} from '../../../runtime/plugin-types.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {getPluginListPresentation} from '../../../services/plugin-catalog.service.js';
import {appState} from '../../../state/app.svelte.js';
import CapabilityReview from './CapabilityReview.svelte';
import UpdateChanges from './UpdateChanges.svelte';
import {decisionArgs} from './decision-args.js';
import {formatSize} from './format-size.js';
import type {PluginRowState} from './reconcile.js';

interface Props {
  items: PluginListEntry[];
  confirmingName: string | null;
  rowStateFor: (name: string) => PluginRowState | undefined;
  /** `update` is the digest of the staged update being decided, absent for a first install. */
  onApprove: (name: string, update?: string) => void;
  onDeny: (name: string, update?: string) => void;
  onRequestConfirm: (name: string) => void;
  onCancelConfirm: () => void;
  onRefresh: () => void;
  onKeepNotice: (name: string) => void;
}

let {
  items,
  confirmingName,
  rowStateFor = () => undefined,
  onApprove,
  onDeny,
  onRequestConfirm,
  onCancelConfirm,
  onRefresh = () => {},
  onKeepNotice = () => {},
}: Props = $props();
</script>

<section
  class="mndw-pending"
  aria-labelledby="mndw-pending-title"
>
  <h3 id="mndw-pending-title">
    {hostT('settings.plugin-manager.pending-title')}
  </h3>

  <ul class="mndw-pending__list">
    {#each items as item (item.name)}
      {@const presentation = getPluginListPresentation(item, appState.locale)}
      {@const row = rowStateFor(item.name)}
      {@const rowTone = row?.state === 'error'
        ? 'danger'
        : row?.state === 'notice-rejected'
        ? 'warning'
        : 'info'}
      {@const rowRole = row?.state === 'error' ? 'alert' : 'status'}
      {@const busy = row?.state === 'working' || row?.state === 'reconciling'}
      {@const update = item.pendingUpdate}
      {@const approveKey = update === undefined
        ? 'settings.plugin-manager.approve'
        : update.needsApproval
        ? 'settings.update-approve'
        : 'settings.update-confirm'}
      {@const denyKey = update === undefined ? 'settings.plugin-manager.deny' : 'settings.update-decline'}
      <li class="mndw-pending__item">
        <div class="mndw-pending__identity">
          <strong>{presentation.label}</strong>
          <span>{item.name}</span>
          {#if update !== undefined}
            <span class="mndw-pending__update">
              {
                hostT(
                  'settings.plugin-manager.update-versions',
                  {
                    from: item.version,
                    to: update.version,
                  },
                )
              }
              · {formatSize(update.size, appState.locale)}
            </span>
          {/if}
        </div>

        {#if update !== undefined}
          {#if update.needsApproval}
            <UpdateChanges
              changes={update.changes}
              entry={update.entry}
              headingLevel={4}
            />
          {:else}
            <p class="mndw-pending__no-approval">{hostT('settings.plugin-manager.update-no-approval')}</p>
          {/if}
        {/if}

        {#if update === undefined || update.needsApproval}
          <CapabilityReview
            entry={update?.entry ?? item}
            headingLevel={4}
          />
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
                class="mndw-pending__refresh"
                variant="ghost"
                onclick={onRefresh}
              >
                {hostT('settings.plugin-manager.refresh')}
              </mndw-button>
              <mndw-button
                class="mndw-pending__keep"
                variant="ghost"
                onclick={() => onKeepNotice(item.name)}
              >
                {hostT('settings.plugin-manager.keep-notice')}
              </mndw-button>
            {/if}
          </div>
        {/if}

        {#if confirmingName === item.name}
          <div class="mndw-pending__confirmation">
            <p>
              {
                hostT(
                  update === undefined
                    ? 'settings.plugin-manager.deny-confirmation'
                    : 'settings.plugin-manager.decline-update-confirmation',
                  {label: presentation.label},
                )
              }
            </p>
            <div class="mndw-pending__actions">
              <mndw-button
                class="mndw-pending__cancel"
                variant="secondary"
                onclick={onCancelConfirm}
              >
                {hostT('settings.plugin-manager.cancel')}
              </mndw-button>
              <mndw-button
                class="mndw-pending__confirm"
                variant="danger"
                disabled={busy}
                onclick={() => onDeny(...decisionArgs(item.name, update?.digest))}
              >
                {hostT(update === undefined ? 'settings.plugin-manager.deny-plugin' : denyKey)}
              </mndw-button>
            </div>
          </div>
        {:else}
          <div class="mndw-pending__actions">
            <mndw-button
              class="mndw-pending__deny"
              variant="danger"
              disabled={busy}
              onclick={() => onRequestConfirm(item.name)}
            >
              {hostT(denyKey)}
            </mndw-button>
            <mndw-button
              class="mndw-pending__approve"
              variant="primary"
              disabled={busy}
              onclick={() => onApprove(...decisionArgs(item.name, update?.digest))}
            >
              {hostT(approveKey)}
            </mndw-button>
          </div>
        {/if}
      </li>
    {/each}
  </ul>
</section>

<style>
.mndw-pending {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.mndw-pending h3 {
  margin: 0;
}

.mndw-pending__list {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  margin: 0;
  padding: 0;
  list-style: none;
}

.mndw-pending__item {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  padding: var(--mndw-space-3);
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-sm);
  background: var(--mndw-surface-raised);
}

.mndw-pending__identity {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  overflow-wrap: anywhere;
  gap: var(--mndw-space-1);
}

.mndw-pending__identity strong {
  font: var(--mndw-type-body);
  font-weight: var(--mndw-weight-semibold);
}

.mndw-pending__identity span {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
}

.mndw-pending__no-approval {
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}

.mndw-pending__confirmation {
  display: grid;
  gap: var(--mndw-space-2);
  padding: var(--mndw-space-2);
  border: 1px solid var(--mndw-warning);
  border-radius: var(--mndw-radius-sm);
}

.mndw-pending__confirmation p {
  margin: 0;
  font: var(--mndw-type-body);
}

.mndw-pending__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--mndw-space-2);
}
</style>
