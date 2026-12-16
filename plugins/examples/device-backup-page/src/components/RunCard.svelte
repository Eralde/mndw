<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {Status} from '../model/api';
import type {SendBlocker} from '../model/cloud-form';
import {describeCloudLine} from '../model/cloud-text';
import {formatInstant, formatSeconds, formatSize, formatWallClock} from '../model/format';
import {type Blocker, describeLastRun} from '../model/run-text';

interface Props {
  status: Status;
  /** Why "Back up now" is off; null when it can start. */
  blocker: Blocker | null;
  runProblem: string | null;
  /** Why "Send now" is off; null when it can start. */
  sendBlocker: SendBlocker | null;
  /** What the backend said to a refused "Send now", worded; null when nothing was refused. */
  sendProblem: string | null;
  i18n: Translator;
  onRun: () => void;
  onSend: () => void;
  /** Selects the Settings tab, where every blocker but an unsupported firmware is fixed. */
  onOpenSettings: () => void;
}

let {status, blocker, runProblem, sendBlocker, sendProblem, i18n, onRun, onSend, onOpenSettings}: Props = $props();

const last = $derived.by(() => status.last === null ? null : describeLastRun(status.last, i18n));
const cloud = $derived(describeCloudLine(status.cloud, status.zone, i18n));
// With the cloud on, say when a copy goes there: a copy is sent after each backup, so without a disk or a schedule
// only "Back up now" makes one.
const when = $derived.by((): 'no-disk' | 'schedule-off' | null => {
  if (!status.cloud.settings.enabled) {
    return null;
  }

  if (status.settings.disk === '') {
    return 'no-disk';
  }

  return status.settings.enabled ? null : 'schedule-off';
});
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

    {#if cloud !== null}
      <dt>{i18n.t('cloud.run.title')}</dt>
      <dd data-testid="cloud-line">
        <span data-testid="cloud-summary">{cloud.summary}</span>
        {#if when !== null}
          <p
            class="hint"
            data-testid="cloud-when"
            data-reason={when}
          >
            {i18n.t(`cloud.note.${when}`)}
          </p>
        {/if}
        {#if cloud.outcome !== null}
          <p
            class={['outcome', `outcome--${cloud.outcome.tone}`]}
            data-testid="cloud-outcome"
            data-tone={cloud.outcome.tone}
          >
            {cloud.outcome.text}
            {cloud.outcome.reason}
            {#if cloud.outcome.detail !== ''}
              <span class="detail">{cloud.outcome.detail}</span>
            {/if}
          </p>
        {/if}
        {#if cloud.warning !== null}
          <p
            class="outcome outcome--warning"
            data-testid="cloud-warning"
          >
            {cloud.warning}
          </p>
        {/if}
        <div class="send">
          <mndw-button
            variant="secondary"
            size="sm"
            data-testid="send-now"
            disabled={sendBlocker !== null}
            onclick={onSend}
          >{i18n.t('cloud.send')}</mndw-button>
          {#if sendBlocker === 'cloud-sending'}
            <span
              class="sending"
              data-testid="send-blocked"
              data-reason={sendBlocker}
            >
              <!-- The counter stays outside the live region: it changes every 2 s and would be read each time. -->
              <span
                class="sending"
                role="status"
              >
                <span
                  class="mndw-spinner"
                  aria-hidden="true"
                ></span>
                {i18n.t('cloud.code.cloud-sending')}
              </span>
              {#if cloud.progress !== null}
                <span
                  class="hint"
                  data-testid="send-progress"
                >{cloud.progress}</span>
              {/if}
            </span>
          {:else if sendBlocker !== null}
            <span
              class="hint"
              data-testid="send-blocked"
              data-reason={sendBlocker}
            >{i18n.t(`cloud.code.${sendBlocker}`)}</span>
          {/if}
        </div>
        {#if sendProblem !== null && sendBlocker !== 'cloud-sent'}
          <p
            class="problem"
            role="alert"
            data-testid="send-problem"
          >
            {sendProblem}
          </p>
        {/if}
      </dd>
    {/if}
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

.send {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  align-items: center;
  margin-top: var(--mndw-space-2);
}

.sending {
  display: inline-flex;
  gap: var(--mndw-space-2);
  align-items: center;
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

/* The failure text above it is body size; the details differ in color only, so the block reads as one text. */
.detail {
  display: block;
  color: var(--mndw-text-muted);
}

.problem {
  color: var(--mndw-danger);
}
</style>
