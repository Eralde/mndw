<script lang="ts">
import type {Translator} from '@mndw/sdk';
import type {CopiesAnswer, Zone} from '../model/api';
import {formatInstant, formatSize} from '../model/format';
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

// A narrow card may break a name only after an underscore: each piece stays whole and <wbr> marks the break.
const pieces = (name: string): string[] => name.split('_');
</script>

{#snippet fileName(name: string)}
  {#each pieces(name) as piece, index (index)}<span class="piece">{
        piece
      }{#if index < pieces(name).length - 1}_<wbr />{/if}</span>{/each}
{/snippet}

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
    <ul
      class="list"
      data-testid="copies-list"
    >
      {#each copies.copies as copy (copy.name)}
        <li
          class="copy"
          data-testid="copy-row"
        >
          {#if copies.diskPresent}
            <a
              class="mndw-link file"
              data-testid="copy-name"
              href={downloadUrl(copy.name)}
              download={copy.name}
            >{@render fileName(copy.name)}</a>
          {:else}
            <span
              class="file off"
              data-testid="copy-name"
              aria-disabled="true"
            >{@render fileName(copy.name)}</span>
          {/if}
          <span
            class="meta"
            data-testid="copy-meta"
          >
            <span data-testid="copy-saved">{formatInstant(copy.time, zone, i18n)}</span>
            <span aria-hidden="true">·</span>
            <strong
              class="size"
              data-testid="copy-size"
            >{formatSize(copy.size, i18n)}</strong>
            {#if copy.cloudAt !== null}
              <span
                class="mndw-badge mndw-badge--success"
                data-testid="in-cloud"
                title={i18n.t('copies.in-cloud-title', {time: formatInstant(copy.cloudAt, zone, i18n)})}
              >{i18n.t('copies.in-cloud')}</span>
            {/if}
            {#if copy.unconfirmed}
              <span
                class="mndw-badge mndw-badge--warning"
                data-testid="unconfirmed"
              >{i18n.t('copies.unconfirmed')}</span>
            {/if}
          </span>
          <div
            class="actions"
            data-testid="copy-actions"
          >
            <!-- On a wide card the button says "Delete" and the tooltip would repeat it; a narrow card shows the icon only. -->
            <mndw-tooltip
              class="tip"
              text={i18n.t('copies.delete')}
            >
              <mndw-button
                variant="danger"
                size="sm"
                data-testid="delete"
                aria-label={i18n.t('copies.delete-named', {name: copy.name})}
                disabled={!copies.diskPresent || deleting !== null}
                onclick={() => onDelete(copy.name)}
              >
                <mndw-icon
                  class="icon"
                  name="trash"
                ></mndw-icon>
                <span class="word">{i18n.t('copies.delete')}</span>
              </mndw-button>
            </mndw-tooltip>
          </div>
        </li>
      {/each}
    </ul>
  {/if}

  <p class="hint">{i18n.t('copies.restore')}</p>
</section>

<style>
.copies {
  display: grid;
  gap: var(--mndw-space-3);
  container: copies / inline-size;
}

h2,
p {
  margin: 0;
}

.list {
  margin: 0;
  padding: 0;
  list-style: none;
}

/* The name and Delete share the first line, the saved date and size sit under the name. */
.copy {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  column-gap: var(--mndw-space-3);
  align-items: baseline;
  padding: var(--mndw-space-2) 0;
}

.copy + .copy {
  border-top: var(--mndw-border-w) solid var(--mndw-border);
}

.file {
  display: block;
  grid-row: 1;
  grid-column: 1;
  width: fit-content;
  white-space: nowrap;
}

.meta {
  display: block;
  grid-row: 2;
  grid-column: 1 / -1;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.size {
  font-weight: var(--mndw-weight-semibold);
  white-space: nowrap;
}

.piece {
  white-space: nowrap;
}

.actions {
  display: flex;
  grid-row: 1;
  grid-column: 2;
  justify-content: flex-end;
  align-items: baseline;
}

.off {
  color: var(--mndw-text-subtle);
}

.icon {
  display: none;
}

/* A wide card says "Delete" in words, so the tooltip would only repeat it. */
.tip::part(tooltip) {
  display: none;
}

/* A card too narrow for a whole name and Delete on one line (about 44rem) lets the name wrap, after an underscore only,
   and Delete shrinks to the trash icon. The card is the container, not the window, because the page can be a tile. */
@container copies (max-width: 44rem) {
  .copy {
    row-gap: var(--mndw-space-2);
  }

  .file {
    white-space: normal;
  }

  .actions {
    align-self: start;
  }

  .word {
    display: none;
  }

  .icon {
    display: inline-block;
  }

  .tip::part(tooltip) {
    display: block;
  }
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.problem {
  color: var(--mndw-danger);
}
</style>
