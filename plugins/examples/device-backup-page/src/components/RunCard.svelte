<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {Status} from '../model/api';
import {formatInstant, formatSeconds, formatSize, formatWallClock} from '../model/format';
import {type Blocker, describeLastRun} from '../model/run-text';

interface Props {
  status: Status;
  /** Why "Back up now" is off; null when it can start. */
  blocker: Blocker | null;
  runProblem: string | null;
  /** The form holds changes that are not saved; a run uses the saved settings. */
  unsaved: boolean;
  i18n: Translator;
  onRun: () => void;
  /** Selects the Settings tab, where every blocker but an unsupported firmware is fixed. */
  onOpenSettings: () => void;
}

let {status, blocker, runProblem, unsaved, i18n, onRun, onOpenSettings}: Props = $props();

const last = $derived.by(() => status.last === null ? null : describeLastRun(status.last, i18n));
</script>

<section
  class="mndw-card run"
  aria-labelledby="run-title"
  data-testid="run-card"
>
  <h2
    id="run-title"
    class="mndw-type-heading-3"
  >
    {i18n.t('run.title')}
  </h2>

  {#if status.run.running}
    <div
      role="status"
      class="running"
      data-testid="running"
      data-phase={status.run.phase ?? 'preparing'}
    >
      <mndw-progress label={i18n.t('run.running')}></mndw-progress>
      <p>
        {i18n.t(`run.phase.${status.run.phase ?? 'preparing'}`)}
        ·
        {i18n.t('run.elapsed', {time: i18n.formatDuration(status.run.elapsedSec, {style: 'short'})})}
      </p>
    </div>
  {:else}
    <mndw-button
      variant="primary"
      data-testid="run-now"
      disabled={blocker !== null}
      onclick={onRun}
    >{i18n.t('run.now')}</mndw-button>
    {#if blocker !== null}
      <mndw-status-notice
        tone="warning"
        data-testid="blocked"
        data-reason={blocker}
      >
        {i18n.t(`run.blocked.${blocker}`)}
        {#if blocker !== 'unsupported'}
          <mndw-button
            slot="actions"
            size="sm"
            data-testid="open-settings"
            onclick={onOpenSettings}
          >{i18n.t('run.open-settings')}</mndw-button>
        {/if}
      </mndw-status-notice>
    {:else if unsaved}
      <p class="hint">{i18n.t('run.unsaved')}</p>
    {/if}
  {/if}

  {#if runProblem !== null}
    <p
      class="problem"
      role="alert"
      data-testid="run-problem"
    >
      {runProblem}
    </p>
  {/if}

  <dl>
    <dt>{i18n.t('run.last')}</dt>
    <dd data-testid="last-run">
      {#if status.last === null || last === null}
        {i18n.t('run.never')}
      {:else}
        <span
          class={['stamp', `stamp--${last.tone}`]}
          data-testid="last-time"
          data-tone={last.tone}
        >{formatInstant(status.last.finishedAt, status.zone, i18n)}</span>
        <span class="hint">
          · {i18n.t('run.duration', {time: formatSeconds(status.last.durationMs, i18n)})}
          {#if status.last.size !== null}
            · {formatSize(status.last.size, i18n)}
          {/if}
        </span>
        {#if last.tone !== 'success'}
          <p
            class={['outcome', `outcome--${last.tone}`]}
            data-testid="last-result"
            data-tone={last.tone}
          >
            {last.text}
          </p>
        {/if}
      {/if}
    </dd>

    <dt>{i18n.t('run.next')}</dt>
    <dd data-testid="next-run">
      {#if status.settings.enabled && status.next !== null}
        {formatWallClock(status.next, i18n)}
      {:else}
        {i18n.t('run.schedule-off')}
      {/if}
      {#if status.run.retryAt !== null}
        <span class="hint">{i18n.t('run.retry', {time: formatWallClock(status.run.retryAt, i18n)})}</span>
      {/if}
    </dd>
  </dl>

  {#if status.missed !== null}
    <mndw-status-notice
      tone="warning"
      data-testid="missed"
    >{i18n.t('run.missed', {time: formatWallClock(status.missed, i18n)})}</mndw-status-notice>
  {/if}
</section>

<style>
.run {
  display: grid;
  gap: var(--mndw-space-3);
  justify-items: start;
}

.running,
dl {
  display: grid;
  gap: var(--mndw-space-2);
  width: 100%;
}

dl {
  grid-template-columns: max-content 1fr;
  gap: var(--mndw-space-1) var(--mndw-space-3);
  margin: 0;
}

.stamp {
  font-weight: var(--mndw-weight-semibold);
}

.stamp--success {
  color: var(--mndw-success);
}

.stamp--warning,
.outcome--warning {
  color: var(--mndw-warning);
}

.stamp--error,
.outcome--error {
  color: var(--mndw-danger);
}

.outcome {
  margin: var(--mndw-space-1) 0 0;
}

dt {
  color: var(--mndw-text-muted);
}

dd {
  margin: 0;
}

h2,
p {
  margin: 0;
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}
</style>
