<script lang="ts">
import {onMount} from 'svelte';
import {MENU_LIMITS} from '../../../layout/menu/menu-layout.js';
import {createHostServicesContext, getHostServices} from '../../../host-services-context.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import IconLibrary from './IconLibrary.svelte';
import {MenuActions} from './menu-actions.js';
import MenuEditor from './MenuEditor.svelte';
import {menuCounts} from './menu-rows.js';

const T = 'settings.menu-editor.';
const LATIN_LETTER = /^[a-z]$/iu;
const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'MNDW-INPUT', 'MNDW-TEXTAREA']);

const services = getHostServices();
const menu = services.menu;

let editor = $state<ReturnType<typeof MenuEditor>>();

const actions = new MenuActions({
  menu,
  registry: services.registry,
  overlay: services.hostOverlay,
  toast: services.toast,
  announce: (text) => editor?.announce(text),
  focus: (target) => void editor?.focusTarget(target),
  context: createHostServicesContext(services),
});

const loading = $derived(menu.loadState === 'idle' || menu.loadState === 'loading');
const loadFailed = $derived(menu.loadState === 'failed');
const counts = $derived(menuCounts(menu.current));
const groupsFull = $derived(counts.groups >= MENU_LIMITS.maxGroups);
const entriesFull = $derived(counts.entries >= MENU_LIMITS.maxEntries);

// The device may hold a newer menu than this page last read.
onMount(() => {
  void menu.reload();
});

function isEditing(event: KeyboardEvent): boolean {
  return event.composedPath().some((node) => {
    return node instanceof HTMLElement
      && (EDITABLE_TAGS.has(node.tagName)
        || (node.hasAttribute('contenteditable') && node.getAttribute('contenteditable') !== 'false'));
  });
}

function modalIsOpen(): boolean {
  return services.overlayRuntime.store.layers.some((layer) => layer.state !== 'closed');
}

// With a Russian layout the key is «я», so the physical key decides then; checking the code alone would break Dvorak.
function isZ(event: KeyboardEvent): boolean {
  return event.key.toLowerCase() === 'z' || (!LATIN_LETTER.test(event.key) && event.code === 'KeyZ');
}

function handleKeydown(event: KeyboardEvent): void {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || !isZ(event)) {
    return;
  }

  // A text field keeps its own undo, and under a dialog the menu behind it is not the page being edited.
  if (menu.loadState !== 'ready' || isEditing(event) || modalIsOpen()) {
    return;
  }

  const done = event.shiftKey ? actions.redo() : actions.undo();

  if (done) {
    event.preventDefault();
  }
}
</script>

<svelte:window onkeydown={handleKeydown} />

<section class="menu-settings">
  <div class="menu-settings__header">
    <h2>{hostT(`${T}title`)}</h2>
    {#if menu.saveState === 'saving'}
      <span class="menu-settings__status">{hostT(`${T}saving`)}</span>
    {:else if menu.saveState === 'saved'}
      <span class="menu-settings__status">{hostT(`${T}saved`)}</span>
    {/if}
  </div>
  <p>{hostT(`${T}description`)}</p>
  <p class="menu-settings__note">{hostT(`${T}storage-note`)}</p>

  {#if loadFailed}
    <mndw-status-notice tone="error">
      {hostT(`${T}load-failed`)}
      <mndw-button
        slot="actions"
        variant="secondary"
        onclick={() => void menu.load()}
      >
        {hostT('common.retry')}
      </mndw-button>
    </mndw-status-notice>
  {:else if menu.saveState === 'failed'}
    <mndw-status-notice tone="error">
      {hostT(`${T}save-failed`)}
      <mndw-button
        slot="actions"
        variant="secondary"
        onclick={() => void menu.flush()}
      >
        {hostT('common.retry')}
      </mndw-button>
    </mndw-status-notice>
  {/if}

  {#if loading}
    <!-- The one place that draws "loading"; a shared spinner element replaces it in one line. -->
    <mndw-progress label={hostT('app.loading')}></mndw-progress>
  {:else}
    <div class="menu-settings__toolbar">
      <div class="menu-settings__adds">
        <mndw-button
          variant="secondary"
          disabled={loadFailed || groupsFull}
          aria-describedby={groupsFull ? 'menu-limits-note' : undefined}
          onclick={() => void actions.addGroup()}
        >
          {hostT(`${T}add-group`)}
        </mndw-button>
        <mndw-button
          variant="secondary"
          disabled={loadFailed || entriesFull}
          aria-describedby={entriesFull ? 'menu-limits-note' : undefined}
          onclick={() => actions.addSeparator()}
        >
          {hostT(`${T}add-separator`)}
        </mndw-button>
      </div>
      <mndw-button
        variant="danger"
        disabled={loadFailed || menu.layout === null}
        onclick={() => void actions.reset()}
      >
        {hostT(`${T}reset`)}
      </mndw-button>
    </div>
    <!-- Always in the page and never hidden, so a screen reader announces the note when it fills in. -->
    <div
      id="menu-limits-note"
      class="menu-settings__limits"
      role="status"
    >
      {#if groupsFull}
        <p class="menu-settings__note">{hostT(`${T}groups-full`, {max: MENU_LIMITS.maxGroups})}</p>
      {/if}
      {#if entriesFull}
        <p class="menu-settings__note">{hostT(`${T}entries-full`, {max: MENU_LIMITS.maxEntries})}</p>
      {/if}
    </div>

    <MenuEditor
      bind:this={editor}
      {actions}
      readonly={loadFailed}
    />

    <IconLibrary />
  {/if}
</section>

<style>
.menu-settings {
  display: grid;
  gap: var(--mndw-space-3);
}

.menu-settings__header {
  display: flex;
  gap: var(--mndw-space-3);
  align-items: baseline;
  justify-content: space-between;
}

.menu-settings__header h2,
.menu-settings p {
  margin: 0;
}

.menu-settings__status,
.menu-settings__note {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.menu-settings__toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  align-items: center;
  justify-content: space-between;
}

.menu-settings__adds {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
}
</style>
