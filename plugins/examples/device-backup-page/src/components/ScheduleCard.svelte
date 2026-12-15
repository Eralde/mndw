<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {MndwInput, MndwSegmented, MndwSelect, MndwSwitch} from '@mndw/ui';
import type {Preview} from '../model/api';
import {MAX_MONTHLY_DAY, type QuickChoice, type QuickParts, WEEKDAY_ORDER, formatTime} from '../model/quick-choice';
import {describeCron, describeNote, describeScheduleError} from '../model/schedule-text';
import {formatWallClock} from '../model/format';

interface Props {
  enabled: boolean;
  /** The switch stays off until a disk is chosen. */
  canEnable: boolean;
  choice: QuickChoice;
  parts: Omit<QuickParts, 'choice'>;
  cron: string;
  /** The parser's answer for the text in the field; null until the first one arrives. */
  preview: Preview | null;
  /** The backend could not check the text (the request failed, not the text). */
  previewFailed: boolean;
  /** The text in the field changed after the preview was asked for. */
  pending: boolean;
  timeInvalid: boolean;
  /** The time as typed while the user is on the field; null shows the time the schedule holds. */
  timeDraft: string | null;
  cronProblem: string | null;
  i18n: Translator;
  onEnabled: (enabled: boolean) => void;
  onChoice: (choice: QuickChoice) => void;
  onTime: (text: string, commit: boolean) => void;
  onWeekday: (weekday: number) => void;
  onDay: (day: number) => void;
  onCron: (text: string) => void;
}

let {
  enabled,
  canEnable,
  choice,
  parts,
  cron,
  preview,
  previewFailed,
  pending,
  timeInvalid,
  timeDraft,
  cronProblem,
  i18n,
  onEnabled,
  onChoice,
  onTime,
  onWeekday,
  onDay,
  onCron,
}: Props = $props();

const MONTH_DAYS = Array.from({length: MAX_MONTHLY_DAY}, (_, index) => index + 1);

const reading = $derived.by((): string | null => (preview?.ok === true ? describeCron(preview.fields, i18n) : null));
const errorText = $derived.by((): string | null => {
  if (previewFailed) {
    return i18n.t('schedule.preview-failed');
  }

  return preview?.ok === false ? describeScheduleError(preview.error, i18n) : null;
});
const notes = $derived.by((): string[] => {
  return preview?.ok === true
    ? preview.notes.map((note) => describeNote(note, i18n)).filter((line) => line !== null)
    : [];
});
</script>

<section
  class={['mndw-card', 'schedule', !canEnable && 'inactive']}
  aria-labelledby="schedule-title"
  data-testid="schedule-card"
>
  <h2
    id="schedule-title"
    class="mndw-type-heading-3"
  >
    {i18n.t('schedule.title')}
  </h2>

  <mndw-switch
    data-testid="schedule-switch"
    checked={enabled}
    disabled={!canEnable}
    onchange={(event: Event) => onEnabled((event.currentTarget as MndwSwitch).checked)}
  >{i18n.t('schedule.switch')}</mndw-switch>

  <mndw-segmented
    class="choices"
    data-testid="quick-choice"
    label={i18n.t('schedule.quick')}
    value={choice}
    onchange={(event: Event) => onChoice((event.currentTarget as MndwSegmented).value as QuickChoice)}
  >
    <mndw-segment value="daily">{i18n.t('schedule.daily')}</mndw-segment>
    <mndw-segment value="weekly">{i18n.t('schedule.weekly')}</mndw-segment>
    <mndw-segment value="monthly">{i18n.t('schedule.monthly')}</mndw-segment>
    <mndw-segment value="custom">{i18n.t('schedule.custom')}</mndw-segment>
  </mndw-segmented>

  {#if choice !== 'custom'}
    <div class="quick">
      <mndw-field
        label={i18n.t('schedule.time')}
        error={timeInvalid ? i18n.t('schedule.time-invalid') : ''}
      >
        <mndw-input
          data-testid="quick-time"
          value={timeDraft ?? formatTime(parts.hour, parts.minute)}
          placeholder="HH:MM"
          oninput={(event: Event) => onTime((event.currentTarget as MndwInput).value, false)}
          onchange={(event: Event) => onTime((event.currentTarget as MndwInput).value, true)}
        ></mndw-input>
      </mndw-field>

      {#if choice === 'weekly'}
        <mndw-segmented
          class="choices"
          data-testid="quick-weekday"
          label={i18n.t('schedule.weekday')}
          size="sm"
          value={String(parts.weekday)}
          onchange={(event: Event) => onWeekday(Number((event.currentTarget as MndwSegmented).value))}
        >
          {#each WEEKDAY_ORDER as day (day)}
            <mndw-segment value={String(day)}>{i18n.t(`weekday.${day}.short`)}</mndw-segment>
          {/each}
        </mndw-segmented>
      {:else if choice === 'monthly'}
        <mndw-field label={i18n.t('schedule.day')}>
          <mndw-select
            data-testid="quick-day"
            value={String(parts.day)}
            onchange={(event: Event) => onDay(Number((event.currentTarget as MndwSelect).value))}
          >
            {#each MONTH_DAYS as day (day)}
              <mndw-option value={String(day)}>{day}</mndw-option>
            {/each}
          </mndw-select>
        </mndw-field>
      {/if}
    </div>
  {/if}

  <!-- A refusal of the text belongs at its field, so the field also shows then. -->
  {#if choice === 'custom' || cronProblem !== null}
    <mndw-field
      class="field"
      label={i18n.t('schedule.cron')}
      hint={i18n.t('schedule.cron-help')}
      error={cronProblem ?? ''}
    >
      <mndw-input
        class="cron"
        data-testid="cron"
        value={cron}
        spellcheck="false"
        oninput={(event: Event) => onCron((event.currentTarget as MndwInput).value)}
      ></mndw-input>
    </mndw-field>
  {/if}

  <div
    class="preview"
    class:pending
    aria-live="polite"
    aria-busy={pending}
    data-testid="preview"
  >
    {#if errorText !== null}
      <p
        class="problem"
        data-testid="preview-error"
      >
        {errorText}
      </p>
    {:else if preview?.ok === true}
      <p data-testid="reading">{reading}</p>
      {#each notes as line (line)}
        <p class="hint">{line}</p>
      {/each}
      {#if preview.next.length > 0}
        <p class="hint">
          {
            preview.zoneKnown
            ? i18n.t('schedule.next-runs', {zone: preview.zone})
            : i18n.t('schedule.next-runs-unknown-zone')
          }
        </p>
        <ol data-testid="next-runs">
          {#each preview.next as run (run)}
            <li>{formatWallClock(run, i18n)}</li>
          {/each}
        </ol>
      {/if}
    {/if}
  </div>
</section>

<style>
.schedule {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
}

/* With no disk the schedule cannot run; its fields stay as they are, dimmed. */
.inactive {
  opacity: 0.55;
}

.quick {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  justify-items: start;
}

/* The page is wide; the cron text stretched across all of it is hard to read. */
.field {
  max-width: 40rem;
}

/* The segments sit in one row and the row is as wide as all of them. On a phone it would run past the card, so the row
   wraps its segments instead and the control never grows beyond the card. */
.choices {
  max-width: 100%;
}

.choices::part(group) {
  flex-wrap: wrap;
}

.cron {
  font-family: var(--mndw-font-mono);
}

h2,
p,
ol {
  margin: 0;
}

ol {
  padding-left: var(--mndw-space-4);
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}

.preview {
  display: grid;
  gap: var(--mndw-space-1);
}

.preview.pending {
  opacity: 0.6;
}
</style>
