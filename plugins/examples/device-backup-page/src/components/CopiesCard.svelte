<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {CopiesAnswer, Zone} from '../model/api';
import {formatInstant, formatSeconds} from '../model/format';
import {downloadUrl} from '../services/backup-client';

interface Props {
  copies: CopiesAnswer;
  zone: Zone;
  /** The name of the copy being deleted, or null. */
  deleting: string | null;
  problem: string | null;
  i18n: Translator;
  onDelete: (name: string) => void;
}

let {copies, zone, deleting, problem, i18n, onDelete}: Props = $props();
</script>

<section
  class="mndw-card copies"
  aria-labelledby="copies-title"
  data-testid="copies-card"
>
  <h2
    id="copies-title"
    class="mndw-type-heading-3"
  >
    {i18n.t('copies.title')}
  </h2>

  {#if !copies.diskPresent}
    <mndw-status-notice
      tone="warning"
      data-testid="disk-away"
    >{i18n.t('copies.disk-away')}</mndw-status-notice>
  {/if}

  {#if problem !== null}
    <p
      class="problem"
      role="alert"
      data-testid="copies-problem"
    >
      {problem}
    </p>
  {/if}

  {#if copies.copies.length === 0}
    <p class="hint">{i18n.t('copies.empty')}</p>
  {:else}
    <table class="mndw-simple-table">
      <thead>
        <tr>
          <th scope="col">{i18n.t('copies.time')}</th>
          <th scope="col">{i18n.t('copies.size')}</th>
          <th scope="col">{i18n.t('copies.duration')}</th>
          <th scope="col"><span class="visually-hidden">{i18n.t('copies.actions')}</span></th>
        </tr>
      </thead>
      <tbody>
        {#each copies.copies as copy (copy.name)}
          <tr data-testid="copy-row">
            <td>
              {formatInstant(copy.time, zone, i18n)}
              <span class="name">{copy.name}</span>
              {#if copy.unconfirmed}
                <span
                  class="mndw-badge mndw-badge--warning"
                  data-testid="unconfirmed"
                >{i18n.t('copies.unconfirmed')}</span>
              {/if}
            </td>
            <td>{i18n.formatBytes(copy.size)}</td>
            <td>{formatSeconds(copy.durationMs, i18n)}</td>
            <td class="actions">
              {#if copies.diskPresent}
                <a
                  class="mndw-link"
                  data-testid="download"
                  href={downloadUrl(copy.name)}
                  download={copy.name}
                >{i18n.t('copies.download')}</a>
              {:else}
                <span
                  class="off"
                  data-testid="download-off"
                  aria-disabled="true"
                >{i18n.t('copies.download')}</span>
              {/if}
              <mndw-button
                variant="danger"
                size="sm"
                data-testid="delete"
                disabled={!copies.diskPresent || deleting !== null}
                onclick={() => onDelete(copy.name)}
              >{i18n.t('copies.delete')}</mndw-button>
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  {/if}

  <p class="hint">{i18n.t('copies.restore')}</p>
</section>

<style>
.copies {
  display: grid;
  gap: var(--mndw-space-3);
}

h2,
p {
  margin: 0;
}

.name {
  display: block;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
  overflow-wrap: anywhere;
}

.actions {
  display: flex;
  gap: var(--mndw-space-3);
  justify-content: flex-end;
  align-items: center;
}

.off {
  color: var(--mndw-text-subtle);
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}

.visually-hidden {
  position: absolute;
  overflow: hidden;
  clip-path: inset(50%);
  width: 1px;
  height: 1px;
  white-space: nowrap;
}
</style>
