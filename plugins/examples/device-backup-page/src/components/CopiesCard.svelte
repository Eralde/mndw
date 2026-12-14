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
    <!-- A narrow tile scrolls the table sideways: a file name never wraps and the name and Delete never stack. -->
    <div
      class="table-scroll"
      data-testid="copies-scroll"
    >
      <table class="mndw-simple-table">
        <thead>
          <tr>
            <th scope="col">{i18n.t('copies.time')}</th>
            <th scope="col"><span class="visually-hidden">{i18n.t('copies.actions')}</span></th>
          </tr>
        </thead>
        <tbody>
          {#each copies.copies as copy (copy.name)}
            <tr data-testid="copy-row">
              <td>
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
                  {#if copy.unconfirmed}
                    <span
                      class="mndw-badge mndw-badge--warning"
                      data-testid="unconfirmed"
                    >{i18n.t('copies.unconfirmed')}</span>
                  {/if}
                </span>
              </td>
              <td>
                <div
                  class="actions"
                  data-testid="copy-actions"
                >
                  <mndw-button
                    variant="danger"
                    size="sm"
                    data-testid="delete"
                    disabled={!copies.diskPresent || deleting !== null}
                    onclick={() => onDelete(copy.name)}
                  >{i18n.t('copies.delete')}</mndw-button>
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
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

.file {
  display: block;
  width: fit-content;
  white-space: nowrap;
}

.meta {
  display: block;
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

.table-scroll {
  overflow-x: auto;
}

/* The main text of a row sits on one line: the name and Delete share a baseline, and the saved date and size hang below
   it. The kit centres cells vertically, which would put the button between the name and the date. */
.table-scroll :is(td, th) {
  vertical-align: baseline;
}

.actions {
  display: flex;
  flex-wrap: nowrap;
  gap: var(--mndw-space-3);
  justify-content: flex-end;
  align-items: baseline;
  white-space: nowrap;
}

.off {
  color: var(--mndw-text-subtle);
}

/* A card too narrow for the wide row (a long name, the date and Delete need about 43rem) turns each row into a block:
   the name and Delete on the first line, the date and size under them. The card is the container, not the window,
   because the page can be a tile. The markup stays the same, so the order for the keyboard and the screen reader is
   still the name, then Delete. */
@container copies (max-width: 44rem) {
  .table-scroll {
    overflow-x: visible;
  }

  .table-scroll :is(table, tbody, tr, td) {
    display: block;
  }

  .table-scroll thead {
    display: none;
  }

  .table-scroll tr {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    column-gap: var(--mndw-space-3);
    align-items: baseline;
    padding: var(--mndw-space-2) var(--mndw-space-3);
  }

  /* The name cell dissolves so the name and the date line become cells of the row grid. */
  .table-scroll td:first-child {
    display: contents;
  }

  .table-scroll td:last-child {
    grid-row: 1;
    grid-column: 2;
    padding: 0;
  }

  .file {
    grid-row: 1;
    grid-column: 1;
    white-space: normal;
  }

  .meta {
    grid-row: 2;
    grid-column: 1 / -1;
  }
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
