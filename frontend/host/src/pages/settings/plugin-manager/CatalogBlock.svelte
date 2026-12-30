<script lang="ts">
import type {MndwInput} from '@mndw/ui';
import {onDestroy, onMount} from 'svelte';

import {getHostServices} from '../../../host-services-context.js';
import {type MgmtClient, messageForError} from '../../../services/mgmt-client.js';
import type {RepositoryCatalog} from '../../../services/repository-schema.js';
import {getUploadLimitLabel} from '../../../services/upload-limit.js';
import {type CatalogMessage, type CatalogRowModel, catalogRows} from './catalog-model.js';
import {formatSize} from './format-size.js';
import RepositorySetting from './RepositorySetting.svelte';
import {repositoryStateView} from './repository-status-view.js';

interface Props {
  client: Pick<
    MgmtClient,
    'getRepositoryCatalog' | 'refreshRepository' | 'getRepository' | 'setRepositorySettings'
  >;
  /** True while an upload or another install runs: only one install goes at a time. */
  busy: boolean;
  /** Resolves when the whole install is over, including the approval dialog; `error` is why it failed. */
  onInstall: (name: string, version: string) => Promise<{error?: string}>;
  /**
   * Called once after the latest check the daemon answered, whatever its result: the parent reloads the installed
   * list so its rows see the stored index again. Not called when the request itself failed. `opening` is true for the
   * check that opening the page starts, false for every later one.
   */
  onChecked?: (opening: boolean) => void;
  /** Names of the installed plugins that wait for their first approval: such a row does not say "Installed". */
  waiting?: ReadonlySet<string>;
}

let {client, busy, onInstall, onChecked = () => {}, waiting = new Set()}: Props = $props();
const services = getHostServices();
const hostT = services.locale.hostT;

let catalog = $state<RepositoryCatalog | null>(null);
let loading = $state(true);
let loadError = $state('');
let checking = $state(false);
let checkError = $state('');
let query = $state('');
let installingName = $state<string | null>(null);
// Why the last install of a row failed, shown under that row until its next install.
let rowErrors = $state<Record<string, string>>({});
let latestLoad = 0;
let latestCheck = 0;
let settingOpen = $state(false);
let destroyed = false;

onDestroy(() => {
  destroyed = true;
});

const rows = $derived.by(() => {
  return catalog === null ? [] : catalogRows(catalog.plugins, services.locale.getLocale(), query, waiting);
});
// With no repository set the setting opens by itself, once: it is the one thing to do. Closing it keeps it closed.
let settingAutoOpened = false;

$effect(() => {
  if (catalog?.result === 'not-configured' && !settingAutoOpened) {
    settingAutoOpened = true;
    settingOpen = true;
  }
});
// A refresh that failed keeps the last verified copy, so the list stays; the header says what the check found.

const stateView = $derived.by(() => {
  return catalog === null ? undefined : repositoryStateView(catalog);
});
const checkedAtText = $derived.by(() => {
  const checkedAt = catalog?.checkedAt;

  if (checkedAt === undefined || checkedAt === null) {
    return hostT('settings.plugin-manager.catalog.never-checked');
  }

  return hostT(
    'settings.plugin-manager.catalog.last-checked',
    {date: services.locale.hostFormatDate(new Date(checkedAt), {dateStyle: 'medium', timeStyle: 'short'})},
  );
});

function formatError(error: unknown): string {
  return messageForError(error, hostT, () => getUploadLimitLabel(hostT));
}

function formatCopyDate(date: string): string {
  return services.locale.hostFormatDate(new Date(date), {dateStyle: 'medium'});
}

function text(message: CatalogMessage): string {
  return hostT(message.key, message.values);
}

/** Reads the stored catalog; it never asks the repository, so it is safe after every plugin list change. */
export async function reload(): Promise<void> {
  const request = ++latestLoad;

  try {
    const loaded = await client.getRepositoryCatalog();

    if (request === latestLoad && !destroyed) {
      catalog = loaded;
      loadError = '';
    }
  } catch (caught) {
    if (request === latestLoad && !destroyed) {
      loadError = formatError(caught);
    }
  } finally {
    if (request === latestLoad && !destroyed) {
      loading = false;
    }
  }
}

/** `force` starts a check even while another runs: a saved setting must be checked, not skipped. */
async function checkNow(force = false, opening = false): Promise<void> {
  if (checking && !force) {
    return;
  }

  const run = ++latestCheck;

  checking = true;
  checkError = '';

  let finished = true;

  try {
    await client.refreshRepository();
  } catch (caught) {
    finished = false;

    if (!destroyed && run === latestCheck) {
      checkError = formatError(caught);
    }
  }

  if (destroyed) {
    return;
  }

  if (run === latestCheck) {
    checking = false;
  }

  await reload();

  // The daemon reports a repository it could not reach as a result of a finished check, and keeps the stored copy;
  // either way the rows read the stored index again, once, for the check that is the latest.
  if (finished && run === latestCheck && !destroyed) {
    onChecked(opening);
  }
}

/** A saved setting empties the old catalog; one check and one read bring the new repository's. */
function onSettingSaved(): void {
  void checkNow(true);
}

async function install(row: CatalogRowModel): Promise<void> {
  const name = row.plugin.name;

  // The running row's button stays focusable (aria-disabled) so focus is not lost, which means it can be clicked.
  if (busy || installingName !== null) {
    return;
  }

  rowErrors = {...rowErrors, [name]: ''};
  installingName = name;

  try {
    const outcome = await onInstall(name, row.plugin.version);

    if (!destroyed && outcome.error !== undefined) {
      rowErrors = {...rowErrors, [name]: outcome.error};
    }
  } finally {
    installingName = null;
  }
}

function onSearch(event: Event): void {
  query = (event.currentTarget as MndwInput).value;
}

onMount(() => {
  // The stored copy shows at once, so an offline device still has a catalog while the check runs.
  void reload();
  void checkNow(false, true);
});
</script>

<section
  class="mndw-catalog"
  aria-labelledby="mndw-catalog-title"
>
  <div class="mndw-catalog__head">
    <h3 id="mndw-catalog-title">{hostT('settings.plugin-manager.catalog.title')}</h3>
    <mndw-button
      class="mndw-catalog__check"
      variant="secondary"
      disabled={checking}
      aria-busy={checking}
      onclick={() => void checkNow()}
    >
      {hostT('settings.plugin-manager.catalog.check-now')}
    </mndw-button>
  </div>

  <p
    class="mndw-catalog__checked"
    role="status"
  >
    {checking ? hostT('settings.plugin-manager.catalog.checking') : checkedAtText}
  </p>

  {#if checkError !== ''}
    <div
      class="mndw-alert mndw-alert--danger mndw-catalog__notice"
      role="alert"
    >
      {hostT('settings.plugin-manager.catalog.check-failed', {error: checkError})}
    </div>
  {/if}

  {#if stateView?.notice !== undefined}
    <div
      class={`mndw-alert mndw-alert--${stateView.notice.tone} mndw-catalog__notice`}
      role="status"
      data-state={catalog?.result}
    >
      {hostT(stateView.notice.key)}
    </div>
  {/if}
  {#if stateView?.copy !== undefined}
    {@const copyText = hostT(stateView.copy.key, {date: formatCopyDate(stateView.copy.date)})}
    {#if stateView.copy.tone === 'warning'}
      <div
        class="mndw-alert mndw-alert--warning mndw-catalog__notice"
        role="status"
        data-copy={stateView.copy.key}
      >
        {copyText}
      </div>
    {:else}
      <p
        class="mndw-catalog__copy"
        data-copy={stateView.copy.key}
      >
        {copyText}
      </p>
    {/if}
  {/if}

  {#if loading}
    <mndw-spinner label={hostT('settings.plugin-manager.catalog.loading')}></mndw-spinner>
  {:else if loadError !== ''}
    <div
      class="mndw-alert mndw-alert--danger mndw-catalog__notice"
      role="alert"
    >
      <span>{hostT('settings.plugin-manager.catalog.load-failed', {error: loadError})}</span>
      <mndw-button
        variant="secondary"
        onclick={() => void reload()}
      >
        {hostT('settings.plugin-manager.retry')}
      </mndw-button>
    </div>
  {:else if stateView !== undefined && !stateView.showCatalog}
    <!-- Nothing to list: the notice above says why. -->
  {:else if catalog !== null && catalog.plugins.length === 0}
    <p class="mndw-catalog__empty">{hostT('settings.plugin-manager.catalog.empty')}</p>
  {:else if catalog !== null}
    <mndw-input
      class="mndw-catalog__search"
      type="search"
      value={query}
      aria-label={hostT('settings.plugin-manager.catalog.search-label')}
      placeholder={hostT('settings.plugin-manager.catalog.search-placeholder')}
      oninput={onSearch}
    ></mndw-input>

    {#if rows.length === 0}
      <p class="mndw-catalog__empty">{hostT('settings.plugin-manager.catalog.no-matches')}</p>
    {:else}
      <ul class="mndw-catalog__list">
        {#each rows as row (row.plugin.name)}
          <li
            class="mndw-catalog__row"
            data-name={row.plugin.name}
          >
            <div class="mndw-catalog__body">
              <div class="mndw-catalog__title">
                <h4
                  class="mndw-catalog__label"
                  id={`mndw-catalog-label-${row.plugin.name}`}
                >
                  {row.label}
                </h4>
                <span class="mndw-catalog__tag">
                  {hostT('settings.plugin-manager.catalog.version', {version: row.plugin.version})}
                </span>
                {#if row.hasBackend}
                  <span class="mndw-badge mndw-badge--info">
                    {hostT('settings.plugin-manager.catalog.has-backend')}
                  </span>
                {/if}
              </div>

              {#if row.description !== undefined}
                <p class="mndw-catalog__description">{row.description}</p>
              {/if}

              <p class="mndw-catalog__meta">
                <span>{hostT('settings.plugin-manager.catalog.author', {author: row.plugin.author.name})}</span>
                {#if row.plugin.archive !== null}
                  <span>{formatSize(row.plugin.archive.size, services.locale.getLocale())}</span>
                {/if}
                <span>{hostT('settings.plugin-manager.catalog.license', {license: row.plugin.license})}</span>
                {#if row.sourceHref !== undefined}
                  <a
                    class="mndw-link"
                    href={row.sourceHref}
                    target="_blank"
                    rel="noopener noreferrer"
                  >{hostT('settings.plugin-manager.catalog.source')}</a>
                {/if}
              </p>

              {#if row.plugin.installedVersion !== null && row.action !== 'installed'}
                {@const version = row.plugin.installedVersion}
                <p class="mndw-catalog__note mndw-catalog__note--muted">
                  {hostT('settings.plugin-manager.catalog.installed-version', {version})}
                </p>
              {/if}
              {#if row.note !== undefined}
                <p
                  class={`mndw-catalog__note mndw-catalog__note--${row.noteTone}`}
                  id={`mndw-catalog-note-${row.plugin.name}`}
                >
                  {text(row.note)}
                </p>
              {/if}
            </div>

            <div class="mndw-catalog__action">
              {#if row.action === 'installed'}
                <span class="mndw-catalog__installed">{text(row.actionLabel)}</span>
              {:else}
                {@const running = installingName === row.plugin.name}
                <div class="mndw-catalog__action-row">
                  <!-- The running button is not disabled, so it keeps focus; the others are off while it works. -->
                  <mndw-button
                    class="mndw-catalog__install"
                    variant="primary"
                    disabled={row.action === 'disabled' || (!running && (busy || installingName !== null))}
                    aria-disabled={running ? 'true' : undefined}
                    aria-busy={running}
                    aria-describedby={row.note === undefined
                    ? `mndw-catalog-label-${row.plugin.name}`
                    : `mndw-catalog-label-${row.plugin.name} mndw-catalog-note-${row.plugin.name}`}
                    onclick={() => void install(row)}
                  >
                    {text(row.actionLabel)}
                  </mndw-button>
                  <span class="mndw-catalog__progress">
                    {#if running}
                      <mndw-spinner
                        class="mndw-catalog__spinner"
                        label={hostT('settings.plugin-manager.catalog.installing')}
                      ></mndw-spinner>
                    {/if}
                  </span>
                </div>
              {/if}
            </div>

            {#if rowErrors[row.plugin.name]}
              <div
                class="mndw-alert mndw-alert--danger mndw-catalog__notice mndw-catalog__row-error"
                role="alert"
              >
                {rowErrors[row.plugin.name]}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  {/if}

  <details
    class="mndw-catalog__setting"
    open={settingOpen}
    ontoggle={(event: Event) => (settingOpen = (event.currentTarget as HTMLDetailsElement).open)}
  >
    <summary>{hostT('settings.plugin-manager.catalog.setting.title')}</summary>
    <!-- Mounted only while open: a closed setting asks the daemon for nothing. -->
    {#if settingOpen}
      <RepositorySetting
        {client}
        onSaved={onSettingSaved}
      />
    {/if}
  </details>
</section>

<style>
.mndw-catalog {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.mndw-catalog h3,
.mndw-catalog h4,
.mndw-catalog p {
  margin: 0;
}

.mndw-catalog__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--mndw-space-2);
}

.mndw-catalog__checked,
.mndw-catalog__copy,
.mndw-catalog__empty {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-catalog__empty {
  font: var(--mndw-type-body);
}

/* Layout only. `.mndw-alert` owns the box and the severity colors. */
.mndw-catalog__notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2);
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

.mndw-catalog__list {
  display: grid;
  gap: var(--mndw-space-2);
  margin: 0;
  padding: 0;
  list-style: none;
}

.mndw-catalog__row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--mndw-space-2) var(--mndw-space-3);
  padding: var(--mndw-space-3);
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-sm);
}

.mndw-catalog__body {
  display: grid;
  flex: 1 1 16rem;
  gap: var(--mndw-space-1);
  min-width: 0;
  overflow-wrap: anywhere;
}

.mndw-catalog__title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-1) var(--mndw-space-2);
}

.mndw-catalog__action {
  display: grid;
  gap: var(--mndw-space-2);
  justify-items: start;
}

.mndw-catalog__action-row {
  display: flex;
  align-items: center;
  gap: var(--mndw-space-2);
}

/* Always reserved, so the install spinner neither moves the button nor grows the row. */
.mndw-catalog__progress {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: var(--mndw-space-4);
  height: var(--mndw-space-4);
}

.mndw-catalog__spinner {
  width: var(--mndw-space-4);
  height: var(--mndw-space-4);
}

.mndw-catalog__spinner::part(label) {
  display: none;
}

.mndw-catalog__row-error {
  flex: 1 1 100%;
}

.mndw-catalog__label {
  font: var(--mndw-type-body);
  font-weight: var(--mndw-weight-semibold);
}

.mndw-catalog__tag {
  padding: 0 var(--mndw-space-2);
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-sm);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-catalog__description {
  font: var(--mndw-type-body);
}

.mndw-catalog__meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-1) var(--mndw-space-3);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-catalog__note {
  font: var(--mndw-type-caption);
}

.mndw-catalog__note--muted {
  color: var(--mndw-text-muted);
}

.mndw-catalog__note--warning {
  color: var(--mndw-warning);
}

.mndw-catalog__setting {
  padding-top: var(--mndw-space-2);
  border-top: 1px solid var(--mndw-border);
}

.mndw-catalog__setting > summary {
  margin-bottom: var(--mndw-space-3);
  cursor: pointer;
  font: var(--mndw-type-body);
  font-weight: var(--mndw-weight-semibold);
}

.mndw-catalog__installed {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}
</style>
