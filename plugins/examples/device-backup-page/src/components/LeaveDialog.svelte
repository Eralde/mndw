<script lang="ts">
import type {Readable} from 'svelte/store';
import type {Translator} from '@mndw/sdk';

interface Props {
  translator: Readable<Translator>;
  /** Called once with the user's choice; the host closes the dialog from there. */
  onAnswer: (answer: 'save' | 'leave' | 'stay') => void;
}

let {translator, onAnswer}: Props = $props();
</script>

<div
  class="leave-dialog"
  data-testid="leave-dialog"
>
  <p class="hint">{$translator.t('leave.message')}</p>

  <div class="actions">
    <mndw-button
      variant="secondary"
      data-testid="leave-stay"
      onclick={() => onAnswer('stay')}
    >{$translator.t('leave.stay')}</mndw-button>
    <mndw-button
      variant="secondary"
      data-testid="leave-leave"
      onclick={() => onAnswer('leave')}
    >{$translator.t('leave.leave')}</mndw-button>
    <mndw-button
      variant="primary"
      data-testid="leave-save"
      onclick={() => onAnswer('save')}
    >{$translator.t('leave.save')}</mndw-button>
  </div>
</div>

<style>
.leave-dialog {
  display: grid;
  gap: var(--mndw-space-3);
  min-width: min(320px, calc(100vw - 32px));
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.hint {
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--mndw-space-2);
}
</style>
