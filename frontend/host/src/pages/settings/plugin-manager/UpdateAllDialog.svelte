<script lang="ts">
import {onDestroy, tick} from 'svelte';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {type UpdateAllPlan, type UpdateAllRow, type UpdateAllSummary, summaryMessages} from './update-all.js';

interface Props {
  plan: UpdateAllPlan;
  /** Starts the run; called once, by the confirm click. Closing the dialog meanwhile is the opener's to handle. */
  start: (onProgress: (row: UpdateAllRow) => void) => Promise<UpdateAllSummary>;
  /** Told when this dialog is still open as the run ends, so the opener does not announce the summary again. */
  onSummaryShown: () => void;
  close: (result: 'close') => void;
}

type Phase = 'confirm' | 'running' | 'done';

let {plan, start, onSummaryShown, close}: Props = $props();
let phase = $state<Phase>('confirm');
let working = $state<UpdateAllRow | undefined>();
let summary = $state<UpdateAllSummary | undefined>();
let statusElement: HTMLElement | undefined = $state();
let closeButton: HTMLElement | undefined = $state();
let destroyed = false;
const messages = $derived(summary === undefined ? undefined : summaryMessages(summary, hostT));

onDestroy(() => {
  destroyed = true;
});

async function confirm(): Promise<void> {
  phase = 'running';

  // The confirm button is gone now; the progress takes the focus so it does not fall to the page.
  void tick().then(() => statusElement?.focus());

  const result = await start((row) => {
    working = row;
  });

  if (destroyed) {
    return;
  }

  summary = result;
  phase = 'done';

  onSummaryShown();

  await tick();

  closeButton?.focus();
}
</script>

<div class="mndw-update-all">
  {#if phase === 'confirm'}
    <!-- The first focus is the start of the text, not the buttons below a long list: Enter does not confirm by accident. -->
    <p
      class="mndw-update-all__intro"
      tabindex="-1"
      data-overlay-initial-focus
    >
      {hostT('settings.plugin-manager.update-all-first-group')}
    </p>
    <ul class="mndw-update-all__rows mndw-update-all__rows--plain">
      {#each plan.plain as row (row.name)}
        <li>{hostT('settings.plugin-manager.update-all-row', {label: row.label, from: row.from, to: row.to})}</li>
      {/each}
    </ul>

    {#if plan.review.length > 0}
      <p class="mndw-update-all__intro">{hostT('settings.plugin-manager.update-all-second-group')}</p>
      <ul class="mndw-update-all__rows mndw-update-all__rows--review">
        {#each plan.review as row (row.name)}
          <li>{hostT('settings.plugin-manager.update-all-row', {label: row.label, from: row.from, to: row.to})}</li>
        {/each}
      </ul>
    {/if}

    <div class="mndw-update-all__actions">
      <mndw-button
        class="mndw-update-all__cancel"
        variant="secondary"
        onclick={() => close('close')}
      >
        {hostT('common.cancel')}
      </mndw-button>
      <mndw-button
        class="mndw-update-all__confirm"
        variant="primary"
        onclick={() => void confirm()}
      >
        {hostT('settings.plugin-manager.update-all-confirm', {count: plan.plain.length})}
      </mndw-button>
    </div>
  {:else}
    <!-- One live region from the first progress to the summary, so a screen reader hears both. -->
    <div
      class="mndw-update-all__status"
      role="status"
      tabindex="-1"
      bind:this={statusElement}
    >
      {#if phase === 'running' && working !== undefined}
        <mndw-spinner label={hostT('settings.plugin-manager.update-all-progress', {label: working.label})}>
        </mndw-spinner>
      {:else if messages !== undefined}
        <p class="mndw-update-all__headline">{messages.headline}</p>
        {#if messages.review.length > 0}
          <ul class="mndw-update-all__lines mndw-update-all__lines--review">
            {#each messages.review as line, index (index)}
              <li>{line}</li>
            {/each}
          </ul>
        {/if}
      {/if}
    </div>

    {#if messages !== undefined && (messages.failures.length > 0 || messages.notStarted !== undefined)}
      <div
        class="mndw-alert mndw-alert--danger mndw-update-all__failures"
        role="alert"
      >
        <ul class="mndw-update-all__lines mndw-update-all__lines--failed">
          {#each messages.failures as line, index (index)}
            <li>{line}</li>
          {/each}
          {#if messages.notStarted !== undefined}
            <li>{messages.notStarted}</li>
          {/if}
        </ul>
      </div>
    {/if}

    {#if phase === 'done'}
      <div class="mndw-update-all__actions">
        <mndw-button
          class="mndw-update-all__close"
          variant="primary"
          bind:this={closeButton}
          onclick={() => close('close')}
        >
          {hostT('common.close')}
        </mndw-button>
      </div>
    {/if}
  {/if}
</div>

<style>
.mndw-update-all {
  display: grid;
  min-width: min(420px, calc(100vw - var(--mndw-space-6)));
  gap: var(--mndw-space-3);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.mndw-update-all p,
.mndw-update-all ul {
  margin: 0;
}

.mndw-update-all__intro,
.mndw-update-all__headline {
  font: var(--mndw-type-body);
}

.mndw-update-all__rows,
.mndw-update-all__lines {
  display: grid;
  gap: var(--mndw-space-1);
  padding-inline-start: var(--mndw-space-5);
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

.mndw-update-all__status {
  display: grid;
  gap: var(--mndw-space-2);
  overflow-wrap: anywhere;
}

.mndw-update-all__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--mndw-space-2);
}
</style>
