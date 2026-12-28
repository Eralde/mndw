<script setup lang="ts">
import {
  type ClientChange,
  type ClientSettings,
  type OverlayConfirmOptions,
  type PluginClients,
  type PluginPolicies,
  type PolicySnapshot,
  type Translator,
} from '@mndw/sdk';
import type {MndwInput} from '@mndw/ui';
import {type Subscription} from 'rxjs';
import {computed, onBeforeUnmount, onMounted, ref, watch, watchEffect} from 'vue';
import {type ClientSettingsField, useClientSettings} from '../composables/use-client-settings.js';
import type {ClientRecord} from '../services/clients.js';
import {DASH} from './cell-views.js';
import ClientAccessSection from './ClientAccessSection.vue';
import {
  accessDraftOf,
  accessDraftOffered,
  accessFromKey,
  priorityDraftOf,
  speedDiffers,
  speedDraftOf,
  speedChange,
  speedErrorMessage,
} from './client-access.js';

interface Props {
  client: ClientRecord;
  clients: PluginClients;
  policies?: PluginPolicies | null;
  translator: Translator;
  confirm: (options: OverlayConfirmOptions) => Promise<boolean>;
  notify: (tone: 'success' | 'warning' | 'error', message: string) => void;
  close: () => void;
  saved: () => void;
  signal: AbortSignal;
}

const props = defineProps<Props>();
const t = (key: string, values?: Record<string, unknown>): string => props.translator.t(key, values);
let isRegisteredDraft: () => boolean = () => true;
let isAccessLocked: () => boolean = () => false;
let accessPickedForNew = false;

// A client without a stored name gets the default policy, priority 6 and no limit on its first name.
function effectiveSettings(current: ClientSettings): ClientSettings {
  return current.name === null
    ? {...current, access: {kind: 'permit'}, priority: 6, speedLimit: {kind: 'none'}}
    : current;
}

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
  {
    id: 'access',
    stored: (settings) => accessDraftOf(effectiveSettings(settings)),
    changed: (text, settings) =>
      (settings.name === null && accessPickedForNew) || text !== accessDraftOf(effectiveSettings(settings)),
    change: (text) => ({kind: 'access', access: accessFromKey(text) ?? {kind: 'conform'}}),
    enabled: () => isRegisteredDraft() && !isAccessLocked(),
  },
  {
    id: 'priority',
    stored: (settings) => priorityDraftOf(effectiveSettings(settings)),
    change: (text) => ({kind: 'priority', priority: Number(text)}),
    enabled: () => isRegisteredDraft(),
  },
  {
    id: 'speed-limit',
    stored: (settings) => speedDraftOf(effectiveSettings(settings), props.translator),
    changed: (text, settings) => speedDiffers(text, effectiveSettings(settings), props.clients.speedLimitRange),
    change: (text, settings) => ({
      kind: 'speed-limit',
      limit: speedChange(text, settings, props.clients.speedLimitRange),
    }),
    error: (text) => speedErrorMessage(text, props.clients.speedLimitRange, props.translator),
    enabled: () => isRegisteredDraft(),
  },
];

function fieldLabel(field: string): string | null {
  switch (field) {
    case 'name':
      return t('client-dialog.name');
    case 'fixed-ip':
      return t('client-dialog.fixed-ip');
    case 'access':
      return t('client-dialog.access');
    case 'schedule':
      return t('client-dialog.schedule');
    case 'priority':
      return t('client-dialog.priority');
    case 'speed-limit':
      return t('client-dialog.limit-speed');
    default:
      return null;
  }
}

function supportsAccessSection(clients: PluginClients): boolean {
  return Array.isArray((clients as unknown as Record<string, unknown>)['priorities']);
}

function segmentPolicyLabelOf(snapshot: PolicySnapshot | null, segmentId: string | null): string | null {
  if (snapshot === null || segmentId === null) {
    return null;
  }

  const binding = snapshot.segments?.find((entry) => entry.segment === segmentId);

  if (binding === undefined) {
    return null;
  }

  const choice = binding.choice;

  if (choice.kind === 'policy') {
    return snapshot.policies?.find(({id}) => id === choice.id)?.label ?? choice.id;
  }

  if (choice.kind === 'permit') {
    return t('client-dialog.access-default');
  }

  return choice.kind === 'deny' ? t('client-dialog.access-deny') : null;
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

isRegisteredDraft = () => (drafts.name ?? '').trim() !== '';

const policiesSnapshot = ref<PolicySnapshot | null>(props.policies?.snapshot ?? null);
let policiesSubscription: Subscription | null = null;
const accessSection = computed(() => supportsAccessSection(props.clients));
const segmentId = computed<string | null>(() => {
  const snapshot = props.clients.snapshot;

  if (snapshot === null || snapshot === undefined) {
    return null;
  }

  const found = [...snapshot.clients, ...snapshot.extenders].find((entry) => entry.mac === props.client.mac);

  return found?.segment?.id ?? null;
});
const segmentPolicyLabel = computed(() => segmentPolicyLabelOf(policiesSnapshot.value, segmentId.value));
const displaySettings = computed(() => {
  const current = settings.value;

  return current === null ? null : effectiveSettings(current);
});
const accessLocked = computed(() => {
  const shown = displaySettings.value;

  if (shown === null || !accessSection.value) {
    return false;
  }

  if (shown.access === null) {
    return true;
  }

  const options = props.clients.accessOptions(shown, {
    policies: policiesSnapshot.value,
    segmentPolicyLabel: segmentPolicyLabel.value,
  });

  return options.length === 0 || options.every(({disabled}) => disabled);
});

isAccessLocked = () => accessLocked.value;
watchEffect(() => {
  const current = settings.value;

  if (current === null || !accessSection.value) {
    return;
  }

  const draft = drafts.access ?? '';

  if (accessLocked.value || !accessDraftOffered(draft, current)) {
    const stored = accessDraftOf(effectiveSettings(current));

    if (draft !== stored) {
      drafts.access = stored;
    }

    accessPickedForNew = false;
  }
});

// A limit that was known and is not any more (a refused save the device read again badly) must not keep a typed rate:
// the next save would replace the whole limit, with the upload rate and the schedule left out.
watch(settings, (next, previous) => {
  const known = previous?.speedLimit !== undefined && previous.speedLimit !== null;

  if (known && next?.speedLimit === null) {
    drafts['speed-limit'] = speedDraftOf(effectiveSettings(next), props.translator);
  }
});

onMounted(() => {
  const policies = props.policies;

  if (policies === null || policies === undefined) {
    return;
  }

  policiesSubscription = policies.snapshot$.subscribe((snapshot) => {
    policiesSnapshot.value = snapshot;
  });
});

onBeforeUnmount(() => {
  policiesSubscription?.unsubscribe();
  policiesSubscription = null;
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

function setDraft(field: string, value: string): void {
  if (field === 'access' && settings.value?.name === null) {
    accessPickedForNew = true;
  }

  drafts[field] = value;
  result.value = {kind: 'none'};
}

function onNameInput(event: Event): void {
  setDraft('name', (event.currentTarget as MndwInput).value);
}

function onIpInput(event: Event): void {
  setDraft('fixed-ip', (event.currentTarget as MndwInput).value);
}

function onUseCurrent(): void {
  if (busy.value || saving.value || props.client.ip === null) {
    return;
  }

  setDraft('fixed-ip', props.client.ip);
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
        <ClientAccessSection
          v-if="accessSection && displaySettings"
          :clients="props.clients"
          :settings="displaySettings"
          :drafts="drafts"
          :policies="policiesSnapshot"
          :segment-policy-label="segmentPolicyLabel"
          :translator="props.translator"
          :busy="saving || busy"
          :locked="accessLocked"
          :registered="isRegisteredDraft()"
          :issue-for="issueFor"
          :set-draft="setDraft"
          :on-enter="save"
        />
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
