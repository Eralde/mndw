<script lang="ts">
import type {MndwInput, MndwTextarea} from '@mndw/ui';
import {onDestroy, onMount} from 'svelte';

import {getHostServices} from '../../../host-services-context.js';
import {type MgmtClient, MgmtError, messageForError} from '../../../services/mgmt-client.js';
import type {RepositoryStatus} from '../../../services/repository-schema.js';
import {getUploadLimitLabel} from '../../../services/upload-limit.js';
import {isValidPublicKey, parseKeyInput} from './repository-key-input.js';

interface Props {
  client: Pick<MgmtClient, 'getRepository' | 'setRepositorySettings'>;
  /** Runs once after each saved change, so the caller can check the repository and read the catalog again. */
  onSaved: () => void;
  /** Puts focus in the address field when the form appears: for a window whose first job is this form. */
  focusAddress?: boolean;
}

let {client, onSaved, focusAddress = false}: Props = $props();
const services = getHostServices();
const hostT = services.locale.hostT;
const KEY = 'settings.plugin-manager.catalog.setting';

let status = $state<RepositoryStatus | null>(null);
let loading = $state(true);
let loadError = $state('');
let address = $state('');
let publicKey = $state('');
let addressError = $state('');
let keyError = $state('');
let saveError = $state('');
let saved = $state(false);
let saving = $state(false);
let destroyed = false;

onDestroy(() => {
  destroyed = true;
});

function formatError(error: unknown): string {
  return messageForError(error, hostT, () => getUploadLimitLabel(hostT));
}

/** The form shows the active address; the key is never sent back by the daemon, so its field starts empty. */
function adopt(next: RepositoryStatus): void {
  status = next;
  address = next.address ?? '';
  publicKey = '';
}

async function load(): Promise<void> {
  loading = true;
  loadError = '';

  try {
    const loaded = await client.getRepository();

    if (!destroyed) {
      adopt(loaded);
    }
  } catch (caught) {
    if (!destroyed) {
      loadError = formatError(caught);
    }
  } finally {
    if (!destroyed) {
      loading = false;
    }
  }
}

function clearErrors(): void {
  addressError = '';
  keyError = '';
  saveError = '';
  saved = false;
}

/** A `BAD_REQUEST` names the field in `detail`; the message is then shown at that field. */
function showFailure(error: unknown): void {
  if (error instanceof MgmtError && error.code === 'BAD_REQUEST' && error.detail === 'address') {
    addressError = hostT(`${KEY}.address-invalid`);
  } else if (error instanceof MgmtError && error.code === 'BAD_REQUEST' && error.detail === 'publicKey') {
    keyError = hostT(`${KEY}.key-invalid`);
  } else {
    saveError = hostT(`${KEY}.save-failed`, {error: formatError(error)});
  }
}

async function send(request: Parameters<Props['client']['setRepositorySettings']>[0]): Promise<void> {
  // The buttons are off while saving; this also stops a second submit from the keyboard.
  if (saving) {
    return;
  }

  saving = true;

  clearErrors();

  try {
    const next = await client.setRepositorySettings(request);

    if (!destroyed) {
      adopt(next);

      saved = true;
    }

    // The daemon has switched even when this form was closed meanwhile, so the caller must still hear of it.
    onSaved();
  } catch (caught) {
    if (!destroyed) {
      showFailure(caught);
    }
  } finally {
    if (!destroyed) {
      saving = false;
    }
  }
}

async function save(): Promise<void> {
  if (saving) {
    return;
  }

  const parsed = parseKeyInput(publicKey);
  const key = parsed.publicKey;

  // A device line from `mndw repo keygen` carries its address, which wins over the field.
  if (parsed.address !== undefined) {
    address = parsed.address;
  }

  const trimmedAddress = address.trim();

  clearErrors();

  // The daemon would say so too; this saves the wait.
  addressError = trimmedAddress === '' ? hostT(`${KEY}.address-invalid`) : '';
  keyError = key !== '' && !isValidPublicKey(key) ? hostT(`${KEY}.key-invalid`) : '';

  if (addressError !== '' || keyError !== '') {
    return;
  }

  // An empty key means the compiled default keys; the request then has no publicKey field.
  await send(key === '' ? {address: trimmedAddress} : {address: trimmedAddress, publicKey: key});
}

function onSubmit(event: Event): void {
  event.preventDefault();
  void save();
}

onMount(() => {
  void load();
});
</script>

<section
  class="mndw-repository-setting"
  aria-label={hostT(`${KEY}.title`)}
>
  {#if loading}
    <mndw-spinner label={hostT(`${KEY}.loading`)}></mndw-spinner>
  {:else if loadError !== ''}
    <div
      class="mndw-alert mndw-alert--danger mndw-repository-setting__notice"
      role="alert"
    >
      <span>{hostT(`${KEY}.load-failed`, {error: loadError})}</span>
      <mndw-button
        variant="secondary"
        onclick={() => void load()}
      >
        {hostT('settings.plugin-manager.retry')}
      </mndw-button>
    </div>
  {:else if status !== null}
    <p class="mndw-repository-setting__current">
      {#if status.address === null}
        {hostT(`${KEY}.current-none`)}
      {:else}
        {hostT(status.isDefault ? `${KEY}.current-default` : `${KEY}.current-custom`)}
        <span class="mndw-repository-setting__address">{status.address}</span>
        {#if status.keyId !== null}
          <span>{hostT(`${KEY}.key-id`, {keyId: status.keyId})}</span>
        {/if}
      {/if}
    </p>

    <form
      class="mndw-repository-setting__form"
      novalidate
      aria-busy={saving}
      onsubmit={onSubmit}
    >
      <mndw-field
        label={hostT(`${KEY}.address-label`)}
        hint={hostT(`${KEY}.address-hint`)}
        error={addressError}
        required
      >
        <mndw-input
          class="mndw-repository-setting__address-input"
          name="repository-address"
          type="url"
          autocomplete="off"
          value={address}
          disabled={saving}
          oninput={(event: Event) => {
            address = (event.currentTarget as MndwInput).value;
          }}
          {@attach (input: MndwInput) => {
            // The field inside the element exists only after its first render.
            if (focusAddress) {
              void input.updateComplete.then(() => input.focus({preventScroll: true}));
            }
          }}
        ></mndw-input>
      </mndw-field>

      <mndw-field
        label={hostT(`${KEY}.key-label`)}
        hint={hostT(`${KEY}.key-hint`)}
        error={keyError}
      >
        <mndw-textarea
          class="mndw-repository-setting__key-input"
          name="repository-key"
          rows="3"
          value={publicKey}
          disabled={saving}
          oninput={(event: Event) => {
            publicKey = (event.currentTarget as MndwTextarea).value;
          }}
        ></mndw-textarea>
      </mndw-field>

      {#if saveError !== ''}
        <div
          class="mndw-alert mndw-alert--danger mndw-repository-setting__notice"
          role="alert"
        >
          {saveError}
        </div>
      {:else if saved}
        <p
          class="mndw-repository-setting__saved"
          role="status"
        >
          {hostT(`${KEY}.saved`)}
        </p>
      {/if}

      <div class="mndw-repository-setting__actions">
        <mndw-button
          class="mndw-repository-setting__save"
          variant="primary"
          disabled={saving}
          aria-busy={saving}
          onclick={() => void save()}
        >
          {saving ? hostT(`${KEY}.saving`) : hostT(`${KEY}.save`)}
        </mndw-button>
        <mndw-button
          class="mndw-repository-setting__default"
          variant="secondary"
          disabled={saving || status.isDefault}
          onclick={() => void send({useDefault: true})}
        >
          {hostT(`${KEY}.use-default`)}
        </mndw-button>
      </div>
    </form>
  {/if}
</section>

<style>
.mndw-repository-setting {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.mndw-repository-setting p {
  margin: 0;
}

.mndw-repository-setting__current {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-1) var(--mndw-space-3);
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  overflow-wrap: anywhere;
}

.mndw-repository-setting__address {
  font-family: var(--mndw-font-mono);
}

.mndw-repository-setting__form {
  display: grid;
  gap: var(--mndw-space-3);
}

.mndw-repository-setting__notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2);
  font: var(--mndw-type-body);
  overflow-wrap: anywhere;
}

.mndw-repository-setting__saved {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.mndw-repository-setting__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
}
</style>
