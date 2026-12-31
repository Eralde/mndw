<script lang="ts">
import {type ReorderAnnouncementKind, type ReorderMove} from '@mndw/ui';
import {reorder} from '@mndw/ui-svelte';
import {tick} from 'svelte';
import type {ResolvedEntry, ResolvedGroup, ResolvedGroupEntry} from '../../../layout/menu/menu-layout.js';
import type {MenuNavItem} from '../../../layout/menu/menu-store.svelte.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import type {FocusTarget, MenuActions, RowControl} from './menu-actions.js';
import {canMoveDown, canMoveUp, locateRow, moveTargets} from './menu-rows.js';
import ItemIcon from '../../../components/item-icon/ItemIcon.svelte';
import MenuIcon from './MenuIcon.svelte';

interface Props {
  actions: MenuActions;
  /** The stored menu could not be read: the list shows the default and nothing can be changed. */
  readonly: boolean;
}

type Row = ResolvedEntry<MenuNavItem>;
type Leaf = ResolvedGroupEntry<MenuNavItem>;
type Group = ResolvedGroup<MenuNavItem>;

const T = 'settings.menu-editor.';
const TOP_LEVEL = 'top';
// A button that cannot move any further hands focus to its opposite; a row without "Move to" falls back to the handle.
const FOCUS_ORDER: Record<RowControl, RowControl[]> = {
  'up': ['up', 'down', 'handle'],
  'down': ['down', 'up', 'handle'],
  'move-to': ['move-to', 'handle'],
  'handle': ['handle'],
};

let {actions, readonly}: Props = $props();
let announcement = $state('');
// The same sentence twice in a row is not read again, so every announcement alternates a trailing invisible mark.
let announcementMark = false;
let listElement: HTMLElement | undefined;

const rows = $derived(actions.rows);

// One object for the life of the list: the controller reads it when a move starts and ends, so a getter follows
// `readonly` without Svelte attaching the list again (which would end a drag in progress).
const reorderOptions = {
  onMove: (move: ReorderMove): boolean => actions.dropAt(move.id, move.to.parentId, move.to.index),
  // `MenuActions` says its own "moved" sentence, which it also keeps for "Undone: …".
  announce: (text: string, kind: ReorderAnnouncementKind): void => {
    if (kind !== 'moved') {
      announce(text);
    }
  },
  get disabled(): boolean {
    return readonly;
  },
};

/** Says something in the polite live region. */
export function announce(text: string): void {
  announcementMark = !announcementMark;
  announcement = announcementMark ? text : `${text}\u200b`;
}

/** Puts focus on a control of a row after the list was drawn again, or on the list when the row is gone. */
export async function focusTarget(target: FocusTarget | undefined): Promise<void> {
  await tick();

  const controls = [...(listElement?.querySelectorAll<HTMLElement>('[data-control]') ?? [])];
  const own = (control: string): (HTMLElement & {disabled?: boolean}) | undefined => {
    return controls.find((element) => {
      return element.dataset.rowId === target?.rowId && element.dataset.control === control;
    });
  };
  const found = target === undefined ? undefined : FOCUS_ORDER[target.control].map(own).find((element) => {
    return element !== undefined && element.disabled !== true;
  });

  (found ?? listElement)?.focus();
}

function labelOf(row: Row): string {
  switch (row.kind) {
    case 'item':
      return row.item.label;
    case 'separator':
      return hostT(`${T}separator`);
    case 'group':
      return row.title;
  }
}

function handleMoveTo(event: Event, id: string): void {
  const select = event.currentTarget as HTMLElement & {value: string};
  const target = select.value;

  // The select only chooses where to go; it shows its placeholder again for the next move.
  select.value = '';

  if (target !== '') {
    actions.moveTo(id, target === TOP_LEVEL ? null : target);
  }
}
</script>

{#snippet handle(row: Row)}
  <mndw-button
    class="menu-row__handle"
    variant="ghost"
    data-control="handle"
    data-row-id={row.id}
    disabled={readonly}
    data-mndw-reorder-handle
    aria-label={hostT(`${T}handle`, {label: labelOf(row)})}
  >
    <mndw-icon name="menu"></mndw-icon>
  </mndw-button>
{/snippet}

{#snippet moves(row: Row, parent: Group | null, index: number, count: number)}
  {@const location = {row, parent, index, count}}
  <mndw-button
    variant="ghost"
    data-control="up"
    data-row-id={row.id}
    disabled={readonly || !canMoveUp(location)}
    aria-label={hostT(`${T}move-up`, {label: labelOf(row)})}
    onclick={() => actions.moveUp(row.id, 'up')}
  >
    <mndw-icon name="arrow-up"></mndw-icon>
  </mndw-button>
  <mndw-button
    variant="ghost"
    data-control="down"
    data-row-id={row.id}
    disabled={readonly || !canMoveDown(location)}
    aria-label={hostT(`${T}move-down`, {label: labelOf(row)})}
    onclick={() => actions.moveDown(row.id, 'down')}
  >
    <mndw-icon name="arrow-down"></mndw-icon>
  </mndw-button>
{/snippet}

{#snippet moveToSelect(row: Row, parent: Group | null, index: number, count: number)}
  {@const targets = moveTargets(rows, {row, parent, index, count})}
  {#if targets.length > 0}
    <mndw-select
      class="menu-row__move-to"
      size="sm"
      data-control="move-to"
      data-row-id={row.id}
      value=""
      disabled={readonly}
      label={hostT(`${T}move-to-label`, {label: labelOf(row)})}
      placeholder={hostT(`${T}move-to`)}
      onchange={(event: Event) => handleMoveTo(event, row.id)}
    >
      {#each targets as target (target.parentId ?? TOP_LEVEL)}
        <mndw-option value={target.parentId ?? TOP_LEVEL}>
          {target.title ?? hostT(`${T}top-level`)}
        </mndw-option>
      {/each}
    </mndw-select>
  {/if}
{/snippet}

<!-- The one place that draws "this group has no items", so a shared empty-state element replaces it in one line. -->
{#snippet emptyGroup()}
  <p
    class="menu-group__empty"
    data-mndw-reorder-container
  >
    {hostT(`${T}group-empty`)}
  </p>
{/snippet}

{#snippet leaf(row: Leaf, parent: Group | null, index: number, count: number)}
  <li
    class="menu-row"
    class:menu-row--dim={row.kind === 'separator' && !row.drawn}
    data-row-id={row.id}
    data-mndw-reorder-id={row.id}
    data-mndw-reorder-label={labelOf(row)}
  >
    {@render handle(row)}
    <div class="menu-row__main">
      {#if row.kind === 'item'}
        <ItemIcon
          id={row.id}
          source={row.item.iconSource}
        />
        <span class="menu-row__label">{row.item.label}</span>
        {#if !row.stored}
          <span class="menu-row__note">{hostT(`${T}entry-not-stored`)}</span>
        {/if}
      {:else}
        <span class="menu-row__label menu-row__label--separator">{hostT(`${T}separator`)}</span>
        {#if !row.drawn}
          <span class="menu-row__note">{hostT(`${T}separator-hidden`)}</span>
        {/if}
      {/if}
    </div>
    <div
      class="menu-row__controls"
      data-mndw-reorder-skip
    >
      {@render moveToSelect(row, parent, index, count)}
      {#if row.kind === 'separator'}
        <mndw-button
          variant="ghost"
          data-control="delete"
          data-row-id={row.id}
          disabled={readonly}
          aria-label={hostT(`${T}delete-separator`)}
          onclick={() => actions.deleteSeparator(row.id)}
        >
          <mndw-icon name="trash"></mndw-icon>
        </mndw-button>
      {/if}
      {@render moves(row, parent, index, count)}
    </div>
  </li>
{/snippet}

<div class="menu-editor">
  <!-- The list is where focus goes when the row it was on is gone: it has a name, and the screen reader says it. -->
  <ul
    bind:this={listElement}
    class="menu-list"
    tabindex="-1"
    aria-label={hostT(`${T}list-label`)}
    {@attach reorder(reorderOptions)}
  >
    {#each rows as row, index (row.id)}
      {#if row.kind === 'group'}
        <li
          class="menu-group"
          class:menu-group--empty={row.items.length === 0}
          data-row-id={row.id}
          data-mndw-reorder-id={row.id}
          data-mndw-reorder-label={row.title}
        >
          <div
            class="menu-row menu-row--group"
            data-mndw-reorder-header
          >
            {@render handle(row)}
            <div class="menu-row__main">
              <MenuIcon
                icon={row.icon}
                reserve
              />
              <span class="menu-row__label">{row.title}</span>
              <span class="menu-row__badge mndw-badge mndw-badge--plain">{hostT(`${T}group-badge`)}</span>
            </div>
            <div
              class="menu-row__controls"
              data-mndw-reorder-skip
            >
              <mndw-button
                variant="ghost"
                data-control="edit"
                data-row-id={row.id}
                disabled={readonly}
                aria-label={hostT(`${T}edit-group`, {title: row.title})}
                onclick={() => void actions.editGroup(row.id)}
              >
                <mndw-icon name="pencil"></mndw-icon>
              </mndw-button>
              <mndw-button
                variant="ghost"
                data-control="delete"
                data-row-id={row.id}
                disabled={readonly}
                aria-label={hostT(`${T}delete-group`, {title: row.title})}
                onclick={() => actions.deleteGroup(row.id)}
              >
                <mndw-icon name="trash"></mndw-icon>
              </mndw-button>
              {@render moves(row, null, index, rows.length)}
            </div>
          </div>
          {#if row.items.length === 0}
            {@render emptyGroup()}
          {:else}
            <ul
              class="menu-children"
              data-mndw-reorder-container
            >
              {#each row.items as child, childIndex (child.id)}
                {@render leaf(child, row, childIndex, row.items.length)}
              {/each}
            </ul>
          {/if}
        </li>
      {:else}
        {@render leaf(row, null, index, rows.length)}
      {/if}
    {/each}
  </ul>

  <p class="menu-locked">
    <mndw-icon
      name="lock"
      aria-hidden="true"
    ></mndw-icon>
    {hostT(`${T}settings-locked`)}
  </p>

  <div
    class="menu-visually-hidden"
    role="status"
    aria-live="polite"
    aria-atomic="true"
  >
    {announcement}
  </div>
</div>

<style>
.menu-editor {
  container-type: inline-size;
  position: relative;
  display: grid;
  gap: var(--mndw-space-3);
}

.menu-group:global([data-mndw-reorder-target]) > .menu-group__empty {
  border-color: var(--mndw-accent);
}

.menu-list:focus {
  outline: none;
}

.menu-list,
.menu-children {
  display: grid;
  gap: var(--mndw-space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

/* The settings page gives every `li` a padding and a bottom border (`.mndw-settings li`, global.css); a plain row
   replaces both with its own, a group has no frame of its own, so it must not keep them: they added a gap above and
   below the group and a second line under its last row. */
.menu-group {
  padding: 0;
  border: 0;
}

.menu-children {
  margin-block-start: var(--mndw-space-2);
  margin-inline-start: var(--mndw-space-6);
}

/* An empty group is a drop area: its note is the dashed box to drop into, and its title is muted like a separator that is not drawn (the group is not in the menu). */
.menu-group__empty {
  margin: var(--mndw-space-2) 0 0 var(--mndw-space-6);
  padding: var(--mndw-space-3);
  border: var(--mndw-border-w) dashed var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.menu-group--empty .menu-row--group .menu-row__main {
  opacity: 0.7;
}

.menu-row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  align-items: center;
  padding: var(--mndw-space-1) var(--mndw-space-2);
  border: var(--mndw-border-w) solid var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  background: var(--mndw-surface);
}

/* The floating copy of the dragged row is made by the reorder controller: it gives the copy the accent outline, the shadow
   and the raised surface, so the row's own border and surface give way to them. A group's copy is its header row alone;
   a leaf's copy is a `ul` around its `li`, and the element type keeps that rule above `.menu-row` whatever the file order. */
.menu-row:global(.mndw-reorder-preview) {
  border-color: transparent;
  background: var(--mndw-surface-raised);
}

:global(ul.mndw-reorder-preview > .menu-row) {
  border-color: transparent;
  background: transparent;
}

.menu-row--dim .menu-row__main {
  opacity: 0.7;
}

.menu-row__main {
  display: flex;
  flex: 1 1 8rem;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  align-items: center;
  min-width: 0;
}

.menu-row__label {
  min-width: 0;
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

.menu-row--group .menu-row__label {
  font-weight: var(--mndw-weight-semibold);
}

.menu-row__label--separator {
  color: var(--mndw-text-muted);
}

.menu-row__note {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

/* Every row has the same four columns, so "Move to" and the buttons line up from row to row: "Move to" (or a group's
   "Edit", at its right edge), a slot for Delete (empty on rows that have none), Up, Down. The first column is wide
   enough for the longer Russian placeholder ("Переместить в" needs about 7rem of text in the select). */
.menu-row__controls {
  --menu-row-slot: max(2.5rem, var(--mndw-target-min));

  display: grid;
  flex: 0 0 auto;
  grid-template-columns: 10rem repeat(3, var(--menu-row-slot));
  gap: var(--mndw-space-1);
  align-items: center;
  justify-items: center;
  margin-inline-start: auto;
}

.menu-row__controls > .menu-row__move-to {
  grid-column: 1;
  justify-self: stretch;
  min-width: 0;
}

.menu-row__controls > [data-control='edit'] {
  grid-column: 1;
  justify-self: end;
}

.menu-row__controls > [data-control='delete'] {
  grid-column: 2;
}

.menu-row__controls > [data-control='up'] {
  grid-column: 3;
}

.menu-row__controls > [data-control='down'] {
  grid-column: 4;
}

/* Where the editor is too narrow for the four fixed columns in a nested row (indent, padding and borders included:
   22rem and a little), every row takes the width it has instead: "Move to" gets a line of its own across the whole
   row, and the buttons keep their slots under it, at the right. It is the same for every row, so nothing overflows
   and the rows still agree with each other. */
@container (max-width: 22.25rem) {
  .menu-row__controls {
    flex: 1 1 100%;
    grid-template-columns: minmax(0, 1fr) repeat(3, var(--menu-row-slot));
  }

  .menu-row__controls > .menu-row__move-to {
    grid-column: 1 / -1;
  }
}

.menu-locked {
  display: flex;
  gap: var(--mndw-space-2);
  align-items: center;
  margin: 0;
  padding-block-start: var(--mndw-space-3);
  border-block-start: var(--mndw-border-w) solid var(--mndw-border);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.menu-visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
</style>
