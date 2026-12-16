<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {BackupPassword} from '../services/backup-password';

interface Props {
  password: BackupPassword | null;
  i18n: Translator;
  /** Opens the dialog that sets the key; true when the router took the key. */
  onChange: () => Promise<boolean>;
}

let {password, i18n, onChange}: Props = $props();

let outcome = $state<'saved' | null>(null);
let opening = $state(false);

async function change(): Promise<void> {
  if (opening) {
    return;
  }

  opening = true;
  outcome = null;

  try {
    outcome = (await onChange()) ? 'saved' : null;
  } finally {
    opening = false;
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
    <!-- The title and its status stay together; the button sits beside them and drops under only when the card has
         no room for both. -->
    <div class="heading">
      <div class="title">
        <h2
          id="password-title"
          class="mndw-type-heading-3"
        >
          {i18n.t('password.title')}
        </h2>
        {#if password === 'set'}
          <span
            class="mndw-badge mndw-badge--success"
            data-testid="key-badge"
          >{i18n.t('password.set')}</span>
        {:else if password === 'not-set'}
          <span
            class="mndw-badge mndw-badge--warning"
            data-testid="key-badge"
          >{i18n.t('password.not-set')}</span>
        {/if}
      </div>
      {#if password === 'set' || password === 'not-set'}
        <mndw-button
          variant={password === 'set' ? 'secondary' : 'primary'}
          size="sm"
          data-testid="key-open"
          disabled={opening}
          onclick={() => void change()}
        >{i18n.t(password === 'set' ? 'password.change' : 'password.save')}</mndw-button>
      {/if}
    </div>
    {#if password === 'not-set'}
      <p>{i18n.t('password.how-to')}</p>
    {:else if password === 'unsupported'}
      <p>{i18n.t('password.unsupported')}</p>
    {:else if password !== 'set'}
      <p>{i18n.t('password.unknown')}</p>
    {/if}

    {#if password === 'set' || password === 'not-set'}
      <p
        class="outcome"
        aria-live="polite"
        data-testid="key-outcome"
        data-outcome={outcome ?? ''}
      >
        {#if outcome === 'saved'}
          {i18n.t('password.saved')}
        {/if}
      </p>
    {/if}
  </section>
{/if}

<style>
.password {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-2);
}

.heading {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  justify-content: space-between;
  align-items: center;
}

.title {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  align-items: center;
}

h2,
p {
  margin: 0;
}

.outcome:empty {
  display: none;
}
</style>
