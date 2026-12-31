<script lang="ts">
import {type MndwInput, deepActiveElement} from '@mndw/ui';
import {scrollbar} from '@mndw/ui-svelte';
import {onMount} from 'svelte';

import {getHostServices} from '../../../host-services-context.js';
import type {RepositoryCatalogPlugin} from '../../../services/repository-schema.js';
import {type CatalogMessage, catalogRows} from './catalog-model.js';
import type {CatalogState} from './catalog-state.svelte.js';
import {repositoryStateView} from './repository-status-view.js';
import UploadLine from './UploadLine.svelte';
import type {UploadView} from './upload-view.svelte.js';

interface Props {
  model: CatalogState;
  /** The chosen file's progress and refusal: the line stands beside the file button while this window is open. */
  upload: UploadView;
  /** Starts the install of one catalog plugin; the page runs it, so it goes on when this dialog is closed. */
  onInstall: (plugin: RepositoryCatalogPlugin) => void;
  /** Opens the browser's file dialog; the page takes the file, so the choice goes on when this dialog is closed. */
  onChooseFile: () => void;
  /** Opens the repository window; the page closes this dialog first, so only one of them is on the screen. */
  onOpenRepository: () => void;
  close: (result: undefined) => void;
}

/** With up to this many plugins every row is in view, and a search box would only be noise. */
const SEARCH_FROM_COUNT = 8;

// The host modal hands every dialog its `close`; this one is closed by the page and by the layer's own button.
// eslint-disable-next-line svelte/no-unused-props
let {model, upload, onInstall, onChooseFile, onOpenRepository}: Props = $props();
const services = getHostServices();
const hostT = services.locale.hostT;
const KEY = 'settings.plugin-manager.catalog';

// A phone has no pointer to hover with: the search must not take focus when the dialog opens, or the keyboard would
// cover half of the sheet before anyone chose to type.
const touchOnly = globalThis.matchMedia?.('(hover: none)').matches === true;

let query = $state('');
let fileButton: HTMLElement | undefined = $state();

// While this window is open the line of a chosen file stands here; when it closes the page takes the line over.
onMount(() => {
  upload.moveTo(true);

  return () => upload.moveTo(false);
});

const catalog = $derived(model.catalog);
const rows = $derived.by(() => {
  return catalog === null ? [] : catalogRows(catalog.plugins, services.locale.getLocale(), query, model.waiting);
});
const searchShown = $derived(catalog !== null && catalog.plugins.length > SEARCH_FROM_COUNT);
const stateView = $derived.by(() => {
  return catalog === null ? undefined : repositoryStateView(catalog);
});
const checkedAtText = $derived.by(() => {
  const checkedAt = catalog?.checkedAt;

  if (checkedAt === undefined || checkedAt === null) {
    return hostT(`${KEY}.never-checked`);
  }

  return hostT(
    `${KEY}.last-checked`,
    {date: services.locale.hostFormatDate(new Date(checkedAt), {dateStyle: 'short', timeStyle: 'short'})},
  );
});
// The one thing a screen reader hears while the search changes: how many plugins match, or that none do. It speaks
// only when the words change, and the visible "no match" line is not a second live region.
const announcement = $derived.by(() => {
  if (!searchShown || query.trim() === '') {
    return '';
  }

  return rows.length === 0 ? hostT(`${KEY}.no-matches`) : hostT(`${KEY}.found`, {count: rows.length});
});

function formatCopyDate(date: string): string {
  return services.locale.hostFormatDate(new Date(date), {dateStyle: 'medium'});
}

function text(message: CatalogMessage): string {
  return hostT(message.key, message.values);
}

function install(plugin: RepositoryCatalogPlugin): void {
  // The running row's button stays focusable (aria-disabled) so focus is not lost, which means it can be clicked.
  if (model.busy || model.installing !== null) {
    return;
  }

  onInstall(plugin);
}

const fileBlocked = $derived(model.busy || model.installing !== null);

function chooseFile(): void {
  // The button stays focusable while its own file is on its way (it holds focus), so a press has to be ignored here.
  if (!fileBlocked) {
    onChooseFile();
  }
}

// The first catalog button holds focus when the window opens, and it goes off when a file starts: focus stays in the
// window, on the file button, instead of falling to the page body.
$effect(() => {
  if (!upload.sending) {
    return;
  }

  requestAnimationFrame(() => {
    const active = deepActiveElement();

    if (upload.sending && (active === null || active === document.body)) {
      fileButton?.focus({preventScroll: true});
    }
  });
});

function onSearch(event: Event): void {
  query = (event.currentTarget as MndwInput).value;
}
</script>

<div
  class="mndw-add"
  tabindex="-1"
  data-overlay-initial-focus={touchOnly ? '' : undefined}
>
  {#if searchShown}
    <mndw-input
      class="mndw-add__search"
      data-overlay-initial-focus={touchOnly ? undefined : ''}
      type="search"
      value={query}
      aria-label={hostT(`${KEY}.search-label`)}
      placeholder={hostT(`${KEY}.search-placeholder`)}
      oninput={onSearch}
    ></mndw-input>
  {/if}

  <p
    class="mndw-visually-hidden"
    role="status"
  >
    {announcement}
  </p>

  <!-- Everything between the search and the check line scrolls, notices included, so the list keeps its room. -->
  <div
    class="mndw-add__scroll"
    {@attach scrollbar({overscroll: 'contain'})}
  >
    {#if model.checkError !== ''}
      <div
        class="mndw-alert mndw-alert--danger mndw-add__notice"
        role="alert"
      >
        {hostT(`${KEY}.check-failed`, {error: model.checkError})}
      </div>
    {/if}

    {#if stateView?.notice !== undefined}
      <div
        class={`mndw-alert mndw-alert--${stateView.notice.tone} mndw-add__notice`}
        role="status"
        data-state={catalog?.result}
      >
        <span>{hostT(stateView.notice.key)}</span>
        {#if stateView.pointsToSetting}
          <mndw-button
            class="mndw-add__repository"
            variant="secondary"
            onclick={onOpenRepository}
          >
            {hostT(`${KEY}.setting.title`)}
          </mndw-button>
        {/if}
      </div>
    {/if}
    {#if stateView?.copy !== undefined}
      {@const copyText = hostT(stateView.copy.key, {date: formatCopyDate(stateView.copy.date)})}
      {#if stateView.copy.tone === 'warning'}
        <div
          class="mndw-alert mndw-alert--warning mndw-add__notice"
          role="status"
          data-copy={stateView.copy.key}
        >
          {copyText}
        </div>
      {:else}
        <p
          class="mndw-add__copy"
          data-copy={stateView.copy.key}
        >
          {copyText}
        </p>
      {/if}
    {/if}

    {#if model.loading}
      <mndw-spinner label={hostT(`${KEY}.loading`)}></mndw-spinner>
    {:else if model.loadError !== ''}
      <div
        class="mndw-alert mndw-alert--danger mndw-add__notice"
        role="alert"
      >
        <span>{hostT(`${KEY}.load-failed`, {error: model.loadError})}</span>
        <mndw-button
          variant="secondary"
          onclick={() => void model.reload()}
        >
          {hostT('settings.plugin-manager.retry')}
        </mndw-button>
      </div>
    {:else if stateView !== undefined && !stateView.showCatalog}
      <!-- Nothing to list: the notice above says why. -->
    {:else if catalog !== null && catalog.plugins.length === 0}
      <p class="mndw-add__empty">{hostT(`${KEY}.empty`)}</p>
    {:else if catalog !== null}
      {#if rows.length === 0}
        <p class="mndw-add__empty">{hostT(`${KEY}.no-matches`)}</p>
      {:else}
        <ul class="mndw-add__list">
          {#each rows as row (row.plugin.name)}
            {@const running = model.installing === row.plugin.name}
            {@const error = model.rowErrors[row.plugin.name]}
            <li
              class="mndw-add__row"
              data-name={row.plugin.name}
            >
              <div class="mndw-add__body">
                <span
                  class="mndw-add__label"
                  id={`mndw-add-label-${row.plugin.name}`}
                >
                  {row.label}
                </span>
                {#if row.description !== undefined}
                  <p class="mndw-add__description">{row.description}</p>
                {/if}
                {#if row.note !== undefined}
                  <p
                    class={`mndw-add__note mndw-add__note--${row.noteTone}`}
                    id={`mndw-add-note-${row.plugin.name}`}
                  >
                    {text(row.note)}
                  </p>
                {/if}
              </div>

              <div class="mndw-add__action">
                {#if row.action === 'installed'}
                  <span class="mndw-add__installed">{text(row.actionLabel)}</span>
                {:else}
                  <!-- Always reserved, so the install spinner neither moves the button nor grows the row. -->
                  <span class="mndw-add__progress">
                    {#if running}
                      <mndw-spinner
                        class="mndw-add__spinner"
                        label={hostT(`${KEY}.installing`)}
                      ></mndw-spinner>
                    {/if}
                  </span>
                  <!-- The running button is not disabled, so it keeps focus; the others are off while it works. -->
                  <mndw-button
                    class="mndw-add__install"
                    variant="secondary"
                    disabled={row.action === 'disabled' || (!running && (model.busy || model.installing !== null))}
                    aria-disabled={running ? 'true' : undefined}
                    aria-busy={running}
                    aria-describedby={row.note === undefined
                    ? `mndw-add-label-${row.plugin.name}`
                    : `mndw-add-label-${row.plugin.name} mndw-add-note-${row.plugin.name}`}
                    onclick={() => install(row.plugin)}
                  >
                    {text(row.actionLabel)}
                  </mndw-button>
                {/if}
              </div>

              {#if error}
                <div
                  class="mndw-alert mndw-alert--danger mndw-add__row-error"
                  role="alert"
                >
                  {error}
                </div>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    {/if}
  </div>

  <div class="mndw-add__footer">
    <!-- Always there, also with no repository: a file needs none. Off while another install or upload runs. Its line
         stands beside it, or on a row of its own when the screen is narrow. -->
    <div class="mndw-add__file-row">
      <mndw-button
        bind:this={fileButton}
        class="mndw-add__file"
        variant="secondary"
        disabled={fileBlocked && !upload.sending}
        aria-disabled={upload.sending ? 'true' : undefined}
        onclick={chooseFile}
      >
        <mndw-icon
          name="upload"
          aria-hidden="true"
        ></mndw-icon>
        {hostT('settings.plugin-manager.install-from-file')}
      </mndw-button>

      <UploadLine
        view={upload}
        place="dialog"
        focusAnchor={() => fileButton}
      />
    </div>

    <!-- One small line: when it was checked, and the one thing to do about it. It wraps between the parts; the dot
         that separates the two stays at the end of the first and is not read aloud. -->
    <div class="mndw-add__bar">
      <span class="mndw-add__part">
        <span
          class="mndw-add__checked"
          role="status"
        >
          {model.checking ? hostT(`${KEY}.checking`) : checkedAtText}
        </span>
        <span
          class="mndw-add__dot"
          aria-hidden="true"
        >·</span>
      </span>
      <span class="mndw-add__part">
        <button
          type="button"
          class="mndw-link mndw-add__link mndw-add__check-now"
          disabled={model.checking}
          aria-busy={model.checking}
          onclick={() => void model.check()}
        >
          {hostT(`${KEY}.check-now`)}
        </button>
      </span>
    </div>
  </div>
</div>

<style>
.mndw-add {
  display: flex;
  flex-direction: column;
  gap: var(--mndw-space-3);
  /* The list scrolls inside the dialog, so the search and the check line stay in view. */
  max-height: min(36rem, calc(100dvh - 9rem));
  min-width: min(32rem, calc(100vw - var(--mndw-space-6)));
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

/* It takes focus only on a phone, as a place to start from; no ring is wanted on a box. */
.mndw-add:focus {
  outline: none;
}

.mndw-add p {
  margin: 0;
}

.mndw-add__copy {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-add__empty {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}

/* Layout only. `.mndw-alert` owns the box and the severity colors. */
.mndw-add__notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2);
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

.mndw-add__scroll {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
  /* The scrollbar lies over the edge; the buttons must stay clear of it. */
  padding-inline-end: var(--mndw-space-3);
}

/* Margins between the elements, not a gap: the blocks of the markup leave empty anonymous boxes that a gap would count. */
.mndw-add__scroll > * + * {
  margin-top: var(--mndw-space-3);
}

.mndw-add__list {
  display: grid;
  margin: 0;
  padding: 0;
  list-style: none;
}

.mndw-add__row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: start;
  gap: var(--mndw-space-2) var(--mndw-space-3);
  padding-block: var(--mndw-space-3);
  border-bottom: 1px solid var(--mndw-border);
}

.mndw-add__row:last-child {
  border-bottom: 0;
}

.mndw-add__body {
  display: grid;
  gap: var(--mndw-space-1);
  min-width: 0;
}

.mndw-add__label,
.mndw-add__description,
.mndw-add__note {
  min-width: 0;
  overflow-wrap: anywhere;
}

.mndw-add__label {
  font: var(--mndw-type-body);
  font-weight: var(--mndw-weight-semibold);
}

.mndw-add__description {
  font: var(--mndw-type-body);
}

.mndw-add__note {
  font: var(--mndw-type-caption);
}

.mndw-add__note--muted {
  color: var(--mndw-text-muted);
}

.mndw-add__note--warning {
  color: var(--mndw-warning);
}

.mndw-add__action {
  display: flex;
  align-items: center;
  gap: var(--mndw-space-2);
}

.mndw-add__progress {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: var(--mndw-space-4);
  height: var(--mndw-space-4);
}

.mndw-add__spinner {
  width: var(--mndw-space-4);
  height: var(--mndw-space-4);
}

.mndw-add__spinner::part(label) {
  display: none;
}

.mndw-add__installed {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}

.mndw-add__row-error {
  grid-column: 1 / -1;
  overflow-wrap: anywhere;
}

.mndw-add__footer {
  display: grid;
  gap: var(--mndw-space-2);
  padding-top: var(--mndw-space-2);
}

/* The footer is pinned, so the button sits at the bottom of the row and a line that wraps goes above it: the button
   stays under the pointer when a line appears, and the line takes its room from the list. */
.mndw-add__file-row {
  display: flex;
  flex-wrap: wrap-reverse;
  align-items: flex-start;
  gap: var(--mndw-space-2) var(--mndw-space-3);
}

/* Off while an install or a file is on its way, but still focusable: the person who chose the file stays on it. */
.mndw-add__file[aria-disabled='true'] {
  opacity: 0.5;
  cursor: default;
}

.mndw-add__bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: var(--mndw-space-2);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-add__part {
  display: inline-flex;
  align-items: center;
  gap: var(--mndw-space-2);
  white-space: nowrap;
}

/* The two actions read as links, in the size and weight of the line around them. */
.mndw-add__link {
  min-width: var(--mndw-target-min);
  min-height: var(--mndw-target-min);
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
}

.mndw-add__link:disabled {
  opacity: 0.5;
  cursor: default;
}

/* A low screen: nothing is pinned, the whole dialog scrolls, or the list would shrink to a line or to nothing. */
@media (max-height: 36rem) {
  /* What appears below the button stays below it; the line scrolls into view. */
  .mndw-add__file-row {
    flex-wrap: wrap;
    align-items: center;
  }

  .mndw-add {
    margin: calc(var(--mndw-space-1) * -1);
    padding: var(--mndw-space-1);
    overflow: auto;
  }

  .mndw-add__scroll {
    flex: none;
    overflow: visible;
  }
}

/* A narrow screen: the name and the button share the first line, the rest of the row takes the full width. */
@media (max-width: 40rem) {
  .mndw-add__body {
    display: contents;
  }

  .mndw-add__label {
    grid-column: 1;
    grid-row: 1;
    align-self: center;
  }

  .mndw-add__action {
    grid-column: 2;
    grid-row: 1;
  }

  .mndw-add__description,
  .mndw-add__note {
    grid-column: 1 / -1;
  }
}
</style>
