<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {BackupPassword} from '../services/backup-password';

interface Props {
  password: BackupPassword | null;
  i18n: Translator;
}

let {password, i18n}: Props = $props();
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
      <p>{i18n.t('password.how-to-1')}</p>
      <p>{i18n.t('password.how-to-2')}</p>
    {:else if password === 'unsupported'}
      <p>{i18n.t('password.unsupported')}</p>
    {:else}
      <p>{i18n.t('password.unknown')}</p>
    {/if}
  </section>
{/if}

<style>
.password {
  display: grid;
  gap: var(--mndw-space-2);
}

h2,
p {
  margin: 0;
}
</style>
