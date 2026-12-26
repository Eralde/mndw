<script lang="ts">
import {tick} from 'svelte';
import {getHostServices} from '../../../host-services-context.js';
import {type UploadedMenuIcon, uploadIconRef} from '../../../layout/menu/menu-icon-library.js';
import {MENU_LIMITS} from '../../../layout/menu/menu-layout.js';
import {hostT} from '../../../services/host-i18n.svelte.js';
import {confirmHost} from '../../../services/overlay/host-overlay.js';
import IconUploadButton from './IconUploadButton.svelte';
import MenuIcon from './MenuIcon.svelte';

const T = 'settings.menu-editor.';

const services = getHostServices();
const menu = services.menu;
const headingId = $props.id();

let section = $state<HTMLElement>();
let deleteError = $state('');

const loading = $derived(menu.iconsState === 'idle' || menu.iconsState === 'loading');
// Until the menu is read, the page cannot say which groups would lose the icon, and the device clears it from them.
const canDelete = $derived(menu.loadState === 'ready');

/** Titles of the groups that draw the icon now. */
function groupsUsing(icon: UploadedMenuIcon): string[] {
  const ref = uploadIconRef(icon.id);

  return menu.current.items.flatMap((entry) => entry.kind === 'group' && entry.icon === ref ? [entry.title] : []);
}

/** The delete button of the icon now at `index`, else the last one, else the upload button. */
async function focusAfterDelete(index: number): Promise<void> {
  await tick();

  const buttons = section?.querySelectorAll<HTMLElement>('[data-icon-delete]') ?? [];
  const next = buttons[Math.min(index, buttons.length - 1)]
    ?? section?.querySelector<HTMLElement>('.icon-upload mndw-button');

  next?.focus();
}

async function remove(icon: UploadedMenuIcon, index: number): Promise<void> {
  const groups = groupsUsing(icon);

  deleteError = '';

  const confirmed = await confirmHost(
    services.hostOverlay,
    {
      title: hostT(`${T}icon-delete-title`, {name: icon.name}),
      message: groups.length > 0
        ? hostT(`${T}icon-delete-used`, {groups: groups.join(', ')})
        : hostT(`${T}icon-delete-unused`),
      confirmLabel: hostT(`${T}icon-delete-confirm`),
      danger: true,
    },
  );

  if (!confirmed) {
    return;
  }

  if (await menu.deleteIcon(icon.id)) {
    await focusAfterDelete(index);
  } else {
    deleteError = hostT(`${T}icon-delete-failed`);
  }
}
</script>

<section
  bind:this={section}
  class="icon-library"
  aria-labelledby={headingId}
>
  <h3 id={headingId}>{hostT(`${T}icons-title`, {count: menu.icons.length, max: MENU_LIMITS.maxIcons})}</h3>

  {#if loading}
    <mndw-spinner label={hostT('app.loading')}></mndw-spinner>
  {:else if menu.iconsState === 'failed'}
    <mndw-status-notice tone="error">
      {hostT(`${T}icons-load-failed`)}
      <mndw-button
        slot="actions"
        variant="secondary"
        onclick={() => void menu.loadIcons()}
      >
        {hostT('common.retry')}
      </mndw-button>
    </mndw-status-notice>
  {:else}
    {#if menu.icons.length === 0}
      <mndw-empty-state
        compact
        heading-level={4}
        heading={hostT(`${T}icons-empty`)}
        text={hostT(`${T}icons-hint`)}
      ></mndw-empty-state>
    {:else}
      <ul class="icon-library__list">
        {#each menu.icons as icon, index (icon.id)}
          <li class="icon-library__icon">
            <MenuIcon icon={{kind: 'upload', id: icon.id}} />
            <span class="icon-library__name">{icon.name}</span>
            <mndw-button
              variant="ghost"
              data-icon-delete={icon.id}
              disabled={!canDelete}
              aria-label={hostT(`${T}icon-delete`, {name: icon.name})}
              onclick={() => void remove(icon, index)}
            >
              <mndw-icon name="trash"></mndw-icon>
            </mndw-button>
          </li>
        {/each}
      </ul>
      <p class="icon-library__hint">{hostT(`${T}icons-hint`)}</p>
    {/if}
    {#if deleteError !== ''}
      <mndw-status-notice tone="error">{deleteError}</mndw-status-notice>
    {/if}
    <IconUploadButton label={hostT(`${T}icons-upload`)} />
  {/if}
</section>

<style>
.icon-library {
  display: grid;
  gap: var(--mndw-space-3);
  margin-top: var(--mndw-space-3);
}

.icon-library h3 {
  margin: 0;
}

.icon-library__list {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.icon-library__icon {
  display: flex;
  gap: var(--mndw-space-2);
  align-items: center;
  border: var(--mndw-border-w) solid var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  padding-inline: var(--mndw-space-2) 0;
  min-width: 0;
  color: var(--mndw-text);
}

.icon-library__name {
  overflow: hidden;
  max-width: 12rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.icon-library__hint {
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}
</style>
