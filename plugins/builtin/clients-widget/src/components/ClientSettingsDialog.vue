<script setup lang="ts">
import {
  type ClientChange,
  type ClientSettings,
  type OverlayConfirmOptions,
  type PluginClients,
  type Translator,
} from '@mndw/sdk';
import type {MndwInput} from '@mndw/ui';
import {computed} from 'vue';
import {type ClientSettingsField, useClientSettings} from '../composables/use-client-settings.js';
import type {ClientRecord} from '../services/clients.js';
import {DASH} from './cell-views.js';

interface Props {
  client: ClientRecord;
  clients: PluginClients;
  translator: Translator;
  confirm: (options: OverlayConfirmOptions) => Promise<boolean>;
  notify: (tone: 'success' | 'warning' | 'error', message: string) => void;
  close: () => void;
  saved: () => void;
  signal: AbortSignal;
}

const props = defineProps<Props>();
const t = (key: string, values?: Record<string, unknown>): string => props.translator.t(key, values);
const fields: readonly ClientSettingsField[] = [
  {
    id: 'name',
    stored: (settings) => settings.name,
    change: (text) => ({kind: 'name', name: text === '' ? null : text}),
  },
  {
    id: 'fixed-ip',
    stored: (settings) => settings.fixedIp,
    change: (text) => ({kind: 'fixed-ip', ip: text === '' ? null : text}),
  },
];

function fieldLabel(field: string): string | null {
  if (field === 'name') {
    return t('client-dialog.name');
  }

  if (field === 'fixed-ip') {
    return t('client-dialog.fixed-ip');
  }

  return null;
}

async function confirmApply(changes: readonly ClientChange[], settings: ClientSettings): Promise<boolean> {
  const nameChange = changes.find(({kind}) => kind === 'name');

  if (nameChange?.kind === 'name' && nameChange.name === null && settings.name !== null) {
    return props.confirm({
      title: t('client-dialog.clear-name-title'),
      message: t('client-dialog.clear-name-message'),
      confirmLabel: t('client-dialog.clear-name-confirm'),
      cancelLabel: t('client-dialog.cancel'),
      danger: true,
      signal: props.signal,
    });
  }

  return true;
}

const {
  busy,
  canSave,
  drafts,
  issueFor,
  load,
  loadStatus,
  notSaved,
  refusedMessage,
  result,
  save,
  saveAgain,
  saving,
  unconfirmedMessage,
  settings,
} = useClientSettings({
  clients: props.clients,
  mac: props.client.mac,
  translator: props.translator,
  fields,
  signal: props.signal,
  confirmApply,
  fieldLabel,
  onSaved: props.saved,
  notify: props.notify,
});

const nameError = computed(() => {
  const issue = issueFor('name');

  return issue?.code === 'NAME_INVALID' ? t('client-dialog.name-too-long') : '';
});
const ipError = computed(() => {
  const issue = issueFor('fixed-ip');

  if (issue === undefined) {
    return '';
  }

  const networks = issue.networks ?? settings.value?.lanNetworks.map(({network}) => network) ?? [];

  if (networks.length === 0) {
    return t('client-dialog.fixed-ip-network-unavailable');
  }

  return t('client-dialog.fixed-ip-invalid', {network: networks.join(', ')});
});
const useCurrentVisible = computed(() =>
  props.client.ip !== null && props.client.ip !== '' && drafts['fixed-ip'].trim() !== props.client.ip
);
const namePlaceholder = computed(() => props.client.hostname ?? '');
const headerIp = computed(() => props.client.ip ?? DASH);

function onNameInput(event: Event): void {
  drafts.name = (event.currentTarget as MndwInput).value;
  result.value = {kind: 'none'};
}

function onIpInput(event: Event): void {
  drafts['fixed-ip'] = (event.currentTarget as MndwInput).value;
  result.value = {kind: 'none'};
}

function onUseCurrent(): void {
  if (busy.value || saving.value || props.client.ip === null) {
    return;
  }

  drafts['fixed-ip'] = props.client.ip;
  result.value = {kind: 'none'};
}

function close(): void {
  if (saving.value) {
    return;
  }

  props.close();
}
</script>

<template>
  <div class="client-settings">
    <header class="client-settings__header">
      <h3 class="client-settings__name" tabindex="-1" data-overlay-initial-focus>{{ props.client.displayName }}</h3>
      <p class="client-settings__identity">{{ props.client.mac }} · {{ headerIp }}</p>
    </header>

    <p v-if="loadStatus === 'loading'" class="client-settings__state" role="status">
      {{ t('client-dialog.loading') }}
    </p>
    <div v-else-if="loadStatus === 'error'" class="client-settings__load-error">
      <p class="mndw-alert mndw-alert--danger" role="alert">{{ t('client-dialog.load-failed') }}</p>
      <mndw-button variant="secondary" @click="load">{{ t('client-dialog.retry') }}</mndw-button>
    </div>
    <template v-else>
      <div class="client-settings__fields">
        <mndw-field :label="t('client-dialog.name')" :error="nameError">
          <mndw-input
            :value="drafts.name"
            :placeholder="namePlaceholder"
            :maxlength="64"
            :readonly="saving || busy"
            @input="onNameInput"
            @keydown.enter.prevent="save"
          ></mndw-input>
        </mndw-field>
        <div class="client-settings__field">
          <mndw-field
            :label="t('client-dialog.fixed-ip')"
            :hint="t('client-dialog.fixed-ip-hint')"
            :error="ipError"
          >
            <mndw-input
              :value="drafts['fixed-ip']"
              :readonly="saving || busy"
              @input="onIpInput"
              @keydown.enter.prevent="save"
            ></mndw-input>
          </mndw-field>
          <button
            v-if="useCurrentVisible"
            type="button"
            class="mndw-link client-settings__link"
            :aria-disabled="saving || busy ? 'true' : undefined"
            @click="onUseCurrent"
          >{{ t('client-dialog.use-current') }}</button>
        </div>
      </div>

      <div
        v-if="result.kind === 'unconfirmed'"
        class="mndw-alert mndw-alert--warning"
        role="status"
      >
        {{ unconfirmedMessage }}
      </div>
      <div
        v-if="result.kind === 'refused'"
        class="mndw-alert mndw-alert--danger"
        role="alert"
      >
        {{ refusedMessage }}
      </div>
      <div
        v-if="result.kind === 'no-answer'"
        class="mndw-alert mndw-alert--danger"
        role="alert"
      >
        {{ t('client-dialog.no-answer') }}
      </div>
      <div
        v-if="notSaved"
        class="mndw-alert mndw-alert--warning"
        role="alert"
      >
        <p class="client-settings__message">{{ t('client-dialog.not-saved') }}</p>
        <mndw-button
          variant="secondary"
          :aria-disabled="saving || busy ? 'true' : undefined"
          @click="saveAgain"
        >
          {{ t('client-dialog.save-again') }}
        </mndw-button>
      </div>

      <div class="client-settings__actions">
        <mndw-button variant="secondary" :disabled="saving" @click="close">{{ t('client-dialog.cancel') }}</mndw-button>
        <mndw-button
          variant="primary"
          :aria-disabled="!canSave ? 'true' : undefined"
          :aria-busy="saving ? 'true' : undefined"
          @click="save"
        >
          {{ saving ? t('client-dialog.saving') : t('client-dialog.save') }}
        </mndw-button>
      </div>
    </template>
  </div>
</template>

<style scoped>
.client-settings {
  display: flex;
  flex-direction: column;
  gap: var(--mndw-space-3);
  min-width: 0;
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.client-settings__header {
  display: flex;
  flex-direction: column;
  gap: var(--mndw-space-1);
  min-width: 0;
}

.client-settings__name {
  margin: 0;
  font: var(--mndw-type-heading-3);
  overflow-wrap: anywhere;
}

.client-settings__identity {
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
  overflow-wrap: anywhere;
}

.client-settings__state {
  margin: 0;
  color: var(--mndw-text-muted);
}

.client-settings__load-error {
  display: grid;
  gap: var(--mndw-space-2);
  justify-items: start;
}

.client-settings__fields {
  display: grid;
  gap: var(--mndw-space-3);
}

.client-settings__field {
  display: grid;
  gap: var(--mndw-space-1);
}

.client-settings__link {
  justify-self: start;
  padding: 0;
  border: 0;
  background: none;
  font: inherit;
  cursor: pointer;
}

.client-settings__message {
  margin: 0 0 var(--mndw-space-2);
}

.client-settings__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  justify-content: flex-end;
}
</style>
