<script lang="ts">
import {getHostServices} from '../../../host-services-context.js';
import type {MgmtClient} from '../../../services/mgmt-client.js';
import type {CatalogState} from './catalog-state.svelte.js';
import RepositorySetting from './RepositorySetting.svelte';
import {isCheckFailure, repositoryStateView} from './repository-status-view.js';

interface Props {
  model: CatalogState;
  client: Pick<MgmtClient, 'getRepository' | 'setRepositorySettings'>;
  close: (result: undefined) => void;
}

// The host modal hands every dialog its `close`; this one is closed by the page and by the layer's own button.
// eslint-disable-next-line svelte/no-unused-props
let {model, client}: Props = $props();
const hostT = getHostServices().locale.hostT;
const KEY = 'settings.plugin-manager.catalog';

// A phone has no pointer to hover with: the address must not take focus when the window opens, or the keyboard would
// cover half of the sheet before anyone chose to type.
const touchOnly = globalThis.matchMedia?.('(hover: none)').matches === true;

// What the last check found, once it is a problem the address or the key may have caused: after "Save" the person
// sees here at once whether the new repository answers.
const notice = $derived.by(() => {
  const catalog = model.catalog;

  if (catalog === null || !isCheckFailure(catalog.result)) {
    return undefined;
  }

  return repositoryStateView(catalog).notice;
});
</script>

<div
  class="mndw-repository-dialog"
  tabindex="-1"
  data-overlay-initial-focus=""
>
  {#if model.checking}
    <mndw-spinner label={hostT(`${KEY}.checking`)}></mndw-spinner>
  {:else if model.checkError !== ''}
    <div
      class="mndw-alert mndw-alert--danger mndw-repository-dialog__notice"
      role="alert"
    >
      {hostT(`${KEY}.check-failed`, {error: model.checkError})}
    </div>
  {:else if notice !== undefined}
    <div
      class={`mndw-alert mndw-alert--${notice.tone} mndw-repository-dialog__notice`}
      role="status"
      data-state={model.catalog?.result}
    >
      {hostT(notice.key)}
    </div>
  {/if}

  <RepositorySetting
    {client}
    focusAddress={!touchOnly}
    onSaved={() => void model.check(true)}
  />

  <p class="mndw-repository-dialog__keeps">{hostT(`${KEY}.setting.keeps-installed`)}</p>
</div>

<style>
.mndw-repository-dialog {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  min-width: min(32rem, calc(100vw - var(--mndw-space-6)));
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

/* It takes focus as a place to start from while the form loads; no ring is wanted on a box. */
.mndw-repository-dialog:focus {
  outline: none;
}

/* Layout only. `.mndw-alert` owns the box and the severity colors. */
.mndw-repository-dialog__notice {
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

.mndw-repository-dialog__keeps {
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  overflow-wrap: anywhere;
}
</style>
