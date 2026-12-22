<script lang="ts">
import {onDestroy, tick, untrack} from 'svelte';
import type {ResolvedEntry, ResolvedGroup, ResolvedGroupEntry} from '../../../layout/menu/menu-layout.js';
import type {MenuNavItem} from '../../../layout/menu/menu-store.svelte.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import type {FocusTarget, MenuActions, RowControl} from './menu-actions.js';
import {canMoveDown, canMoveUp, locateRow, moveTargets} from './menu-rows.js';
import MenuIcon from './MenuIcon.svelte';
import {PointerReorder, type ReorderState, findScrollParent} from './pointer-reorder.js';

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
let editorElement = $state<HTMLElement>();
// Set from the first move of a drag until it ends; the list itself is not changed before the drop.
let drag = $state<ReorderState>();

// Where the drop line is drawn, relative to the editor: it is positioned inside it.
const dropLine = $derived.by(() => {
  const line = drag?.target?.line;
  const origin = editorElement?.getBoundingClientRect();

  if (line === undefined || origin === undefined) {
    return undefined;
  }

  return {top: line.top - origin.top, left: line.left - origin.left, width: line.right - line.left};
});

const reorder = new PointerReorder({
  list: () => listElement,
  scroller: () => findScrollParent(listElement),
  onChange: (state) => {
    drag = state;
  },
  onDrop: (id, target) => {
    // A drop that changed nothing moves no focus by itself.
    if (!actions.dropAt(id, target.parentId, target.index)) {
      void focusTarget({rowId: id, control: 'handle'});
    }
  },
});

onDestroy(() => reorder.destroy());

const rows = $derived(actions.rows);

// The rows were drawn again under the drag (Ctrl+Z, a newer menu from the device): what it was dragging may be gone or
// somewhere else now, so the drag ends and nothing is dropped.
$effect(() => {
  void rows;

  untrack(() => reorder.cancel());
});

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

function handleKeydown(event: KeyboardEvent, id: string): void {
  if (readonly || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return;
  }

  if (event.key === 'ArrowUp') {
    event.preventDefault();
    actions.moveUp(id, 'handle');
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    actions.moveDown(id, 'handle');
  }
}

function handlePointerDown(event: PointerEvent, id: string): void {
  if (!readonly) {
    reorder.start(event, id);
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
    aria-label={hostT(`${T}handle`, {label: labelOf(row)})}
    aria-keyshortcuts="ArrowUp ArrowDown"
    onkeydown={(event: KeyboardEvent) => handleKeydown(event, row.id)}
    onpointerdown={(event: PointerEvent) => handlePointerDown(event, row.id)}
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
  <p class="menu-group__empty">{hostT(`${T}group-empty`)}</p>
{/snippet}

{#snippet leaf(row: Leaf, parent: Group | null, index: number, count: number)}
  <li
    class="menu-row"
    class:menu-row--dim={row.kind === 'separator' && !row.drawn}
    class:menu-row--dragging={drag?.rowId === row.id}
    data-row-id={row.id}
  >
    {@render handle(row)}
    <div class="menu-row__main">
      {#if row.kind === 'item'}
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
    <div class="menu-row__controls">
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

<div
  bind:this={editorElement}
  class="menu-editor"
  class:menu-editor--dragging={drag !== undefined}
>
  <!-- The list is where focus goes when the row it was on is gone: it has a name, and the screen reader says it. -->
  <ul
    bind:this={listElement}
    class="menu-list"
    tabindex="-1"
    aria-label={hostT(`${T}list-label`)}
  >
    {#each rows as row, index (row.id)}
      {#if row.kind === 'group'}
        <li
          class="menu-group"
          class:menu-group--dragging={drag?.rowId === row.id}
          class:menu-group--target={drag?.target?.parentId === row.id}
          data-row-id={row.id}
        >
          <div class="menu-row menu-row--group">
            {@render handle(row)}
            <div class="menu-row__main">
              <MenuIcon icon={row.icon} />
              <span class="menu-row__label">{row.title}</span>
              <span class="menu-row__badge">{hostT(`${T}group-badge`)}</span>
            </div>
            <div class="menu-row__controls">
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
            <ul class="menu-children">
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

  {#if dropLine !== undefined}
    <div
      class="menu-drop-line"
      style:top="{dropLine.top}px"
      style:left="{dropLine.left}px"
      style:width="{dropLine.width}px"
      aria-hidden="true"
    >
    </div>
  {/if}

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
  position: relative;
  display: grid;
  gap: var(--mndw-space-3);
}

.menu-editor--dragging {
  cursor: grabbing;
  user-select: none;
}

/* A finger on the handle drags the row; it must not scroll the page. */
.menu-row__handle {
  cursor: grab;
  touch-action: none;
  user-select: none;
}

.menu-editor--dragging .menu-row__handle {
  cursor: grabbing;
}

.menu-row--dragging,
.menu-group--dragging {
  opacity: 0.5;
}

.menu-group--target {
  border-radius: var(--mndw-radius-md);
  outline: var(--mndw-border-w) dashed var(--mndw-accent);
  outline-offset: var(--mndw-space-1);
}

.menu-drop-line {
  position: absolute;
  z-index: 1;
  height: calc(var(--mndw-border-w) * 2);
  margin-block-start: calc(var(--mndw-border-w) * -1);
  border-radius: var(--mndw-radius-sm);
  background: var(--mndw-accent);
  pointer-events: none;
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

.menu-children {
  margin-block-start: var(--mndw-space-2);
  margin-inline-start: var(--mndw-space-6);
}

.menu-group__empty {
  margin: var(--mndw-space-2) 0 0 var(--mndw-space-6);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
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

.menu-row__badge,
.menu-row__note {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.menu-row__controls {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  gap: var(--mndw-space-1);
  align-items: center;
  margin-inline-start: auto;
}

.menu-row__move-to {
  min-width: 9rem;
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
