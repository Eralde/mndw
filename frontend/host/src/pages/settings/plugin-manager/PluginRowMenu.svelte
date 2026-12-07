<script lang="ts">
import {tick} from 'svelte';

export interface PluginRowMenuItem {
  id: string;
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

interface Props {
  label: string;
  items: PluginRowMenuItem[];
  disabled?: boolean;
}

let {label, items, disabled = false}: Props = $props();

let open = $state(false);
let root: HTMLElement | undefined = $state();
let menu: HTMLElement | undefined = $state();
let trigger: HTMLElement | undefined = $state();
const menuId = `mndw-row-menu-${Math.random().toString(36).slice(2, 10)}`;

function menuItems(): HTMLButtonElement[] {
  return Array.from(menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
}

function closeMenu(restoreFocus: boolean): void {
  if (!open) {
    return;
  }

  open = false;

  if (restoreFocus) {
    trigger?.focus();
  }
}

async function openMenu(focus: 'first' | 'last' = 'first'): Promise<void> {
  open = true;
  await tick();

  const entries = menuItems();

  (focus === 'first' ? entries[0] : entries[entries.length - 1])?.focus();
}

function toggle(): void {
  if (open) {
    closeMenu(false);
  } else {
    void openMenu();
  }
}

function onTriggerKeydown(event: KeyboardEvent): void {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    void openMenu('first');
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    void openMenu('last');
  } else if (event.key === 'Escape' && open) {
    event.preventDefault();
    event.stopPropagation();
    closeMenu(true);
  }
}

function onMenuKeydown(event: KeyboardEvent): void {
  const entries = menuItems();
  const index = entries.indexOf(document.activeElement as HTMLButtonElement);

  switch (event.key) {
    case 'ArrowDown':
      event.preventDefault();
      entries[(index + 1) % entries.length]?.focus();
      break;
    case 'ArrowUp':
      event.preventDefault();
      entries[(index - 1 + entries.length) % entries.length]?.focus();
      break;
    case 'Home':
      event.preventDefault();
      entries[0]?.focus();
      break;
    case 'End':
      event.preventDefault();
      entries[entries.length - 1]?.focus();
      break;
    case 'Escape':
      event.preventDefault();
      event.stopPropagation();
      closeMenu(true);
      break;
    case 'Tab':
      closeMenu(false);
      break;
  }
}

function select(item: PluginRowMenuItem): void {
  closeMenu(true);
  item.onSelect();
}

function onFocusOut(event: FocusEvent): void {
  const next = event.relatedTarget;

  if (open && next instanceof Node && root !== undefined && !root.contains(next)) {
    open = false;
  }
}

function onDocumentPointerDown(event: Event): void {
  if (open && root !== undefined && !event.composedPath().includes(root)) {
    open = false;
  }
}

$effect(() => {
  if (!open) {
    return;
  }

  document.addEventListener('pointerdown', onDocumentPointerDown, true);

  return () => {
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
  };
});

$effect(() => {
  if (disabled && open) {
    open = false;
  }
});
</script>

<span
  class="mndw-row-menu"
  bind:this={root}
  onfocusout={onFocusOut}
>
  <mndw-button
    class="mndw-row-menu__trigger"
    bind:this={trigger}
    variant="ghost"
    {disabled}
    aria-label={label}
    aria-haspopup="menu"
    aria-expanded={open ? 'true' : 'false'}
    aria-controls={open ? menuId : undefined}
    onclick={toggle}
    onkeydown={onTriggerKeydown}
  >
    <mndw-icon name="ellipsis-vertical"></mndw-icon>
  </mndw-button>

  {#if open}
    <div
      id={menuId}
      class="mndw-row-menu__list"
      role="menu"
      aria-label={label}
      tabindex="-1"
      bind:this={menu}
      onkeydown={onMenuKeydown}
    >
      {#each items as item (item.id)}
        <button
          type="button"
          role="menuitem"
          class="mndw-row-menu__item mndw-row-menu__item--{item.id}"
          class:mndw-row-menu__item--danger={item.danger === true}
          tabindex="-1"
          onclick={() => select(item)}
        >
          {item.label}
        </button>
      {/each}
    </div>
  {/if}
</span>

<style>
.mndw-row-menu {
  position: relative;
  display: inline-flex;
}

.mndw-row-menu__list {
  position: absolute;
  z-index: 20;
  inset-block-start: 100%;
  inset-inline-end: 0;
  display: grid;
  min-width: 12rem;
  margin-block-start: var(--mndw-space-1);
  padding: var(--mndw-space-1);
  border: var(--mndw-border-w) solid var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  background: var(--mndw-surface-raised);
  box-shadow: var(--mndw-shadow-2);
}

.mndw-row-menu__item {
  padding: var(--mndw-space-2) var(--mndw-space-3);
  border: 0;
  border-radius: var(--mndw-radius-sm);
  background: transparent;
  color: var(--mndw-text);
  font: var(--mndw-type-body);
  text-align: start;
  cursor: pointer;
}

.mndw-row-menu__item:hover,
.mndw-row-menu__item:focus-visible {
  background: var(--mndw-surface-hover);
}

.mndw-row-menu__item:focus-visible {
  outline: var(--mndw-focus-w) solid var(--mndw-focus-ring);
  outline-offset: -2px;
}

.mndw-row-menu__item--danger {
  color: var(--mndw-danger);
}
</style>
