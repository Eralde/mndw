<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {MndwInput} from '@mndw/ui';
import type {BackupPassword} from '../services/backup-password';

interface Props {
  password: BackupPassword | null;
  i18n: Translator;
  /** Sends the key to the router; true when the router took it. */
  onSet: (key: string) => Promise<boolean>;
}

let {password, i18n, onSet}: Props = $props();

// The key lives only in these two fields and is gone from them as soon as the request ends.
let key = $state('');
let repeat = $state('');
let busy = $state(false);
let outcome = $state<'saved' | 'failed' | null>(null);

const mismatch = $derived(repeat !== '' && repeat !== key);
const canSet = $derived(!busy && key !== '' && key === repeat);

async function submit(): Promise<void> {
  if (!canSet) {
    return;
  }

  const sent = key;

  busy = true;
  outcome = null;

  try {
    outcome = (await onSet(sent)) ? 'saved' : 'failed';
  } finally {
    key = '';
    repeat = '';
    busy = false;
  }
}
</script>

{#if password !== null}
  <section
    class="mndw-card password"
    aria-labelledby="password-title"
    data-testid="password-card"
    data-state={password}
  >
    <h2
      id="password-title"
      class="mndw-type-heading-3"
    >
      {i18n.t('password.title')}
    </h2>
    {#if password === 'set'}
      <p>
        <span class="mndw-badge mndw-badge--success">{i18n.t('password.set')}</span>
      </p>
    {:else if password === 'not-set'}
      <p>
        <span class="mndw-badge mndw-badge--warning">{i18n.t('password.not-set')}</span>
      </p>
      <p>{i18n.t('password.how-to')}</p>
    {:else if password === 'unsupported'}
      <p>{i18n.t('password.unsupported')}</p>
    {:else}
      <p>{i18n.t('password.unknown')}</p>
    {/if}

    {#if password === 'set' || password === 'not-set'}
      <form
        class="key-form"
        data-testid="key-form"
        onsubmit={(event: SubmitEvent) => {
          event.preventDefault();
          void submit();
        }}
      >
        <p class="hint">{i18n.t('password.lost-warning')}</p>
        {#if password === 'set'}
          <p class="hint">{i18n.t('password.change-warning')}</p>
        {/if}

        <mndw-field label={i18n.t(password === 'set' ? 'password.new-key' : 'password.key')}>
          <mndw-input
            data-testid="key"
            type="password"
            autocomplete="new-password"
            value={key}
            disabled={busy}
            oninput={(event: Event) => (key = (event.currentTarget as MndwInput).value)}
          ></mndw-input>
        </mndw-field>
        <mndw-field
          label={i18n.t('password.repeat')}
          error={mismatch ? i18n.t('password.mismatch') : ''}
        >
          <mndw-input
            data-testid="key-repeat"
            type="password"
            autocomplete="new-password"
            value={repeat}
            disabled={busy}
            oninput={(event: Event) => (repeat = (event.currentTarget as MndwInput).value)}
          ></mndw-input>
        </mndw-field>

        <div>
          <mndw-button
            variant="primary"
            data-testid="key-set"
            disabled={!canSet}
            onclick={() => void submit()}
          >{i18n.t(password === 'set' ? 'password.change' : 'password.save')}</mndw-button>
        </div>

        <p
          class="outcome"
          aria-live="polite"
          data-testid="key-outcome"
          data-outcome={outcome ?? ''}
        >
          {#if outcome === 'saved'}
            {i18n.t('password.saved')}
          {:else if outcome === 'failed'}
            {i18n.t('password.failed')}
          {/if}
        </p>
      </form>
    {/if}
  </section>
{/if}

<style>
.password,
.key-form {
  display: grid;
  gap: var(--mndw-space-2);
}

h2,
p {
  margin: 0;
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.outcome[data-outcome='failed'] {
  color: var(--mndw-danger);
}

.outcome:empty {
  display: none;
}
</style>
