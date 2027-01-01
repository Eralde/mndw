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
import {clearFooter, clearFooterOnFocus} from './clear-footer-on-focus.js';
import {
  SPEED_DRAFT_KEYS,
  accessDraftOf,
  accessDraftOffered,
  accessFromKey,
  priorityDraftOf,
  speedChange,
  speedDraftsError,
  storedSpeedDrafts,
} from './client-access.js';

interface Props {
  client: ClientRecord;
  /** How a client that is not online was last connected, as one sentence; null when nothing is remembered. */
  lastLink?: string | null;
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
    stored: (settings) => ({name: settings.name ?? ''}),
    change: (drafts) => ({kind: 'name', name: drafts.name === '' ? null : drafts.name}),
  },
  {
    id: 'fixed-ip',
    stored: (settings) => ({'fixed-ip': settings.fixedIp ?? ''}),
    change: (drafts) => ({kind: 'fixed-ip', ip: drafts['fixed-ip'] === '' ? null : drafts['fixed-ip']}),
  },
  {
    id: 'access',
    stored: (settings) => ({access: accessDraftOf(effectiveSettings(settings))}),
    changed: (drafts, settings) =>
      (settings.name === null && accessPickedForNew)
      || drafts.access !== accessDraftOf(effectiveSettings(settings)),
    change: (drafts) => ({kind: 'access', access: accessFromKey(drafts.access) ?? {kind: 'conform'}}),
    enabled: () => isRegisteredDraft() && !isAccessLocked(),
  },
  {
    id: 'priority',
    stored: (settings) => ({priority: priorityDraftOf(effectiveSettings(settings))}),
    change: (drafts) => ({kind: 'priority', priority: Number(drafts.priority)}),
    enabled: () => isRegisteredDraft(),
  },
  {
    id: 'speed-limit',
    draftKeys: SPEED_DRAFT_KEYS,
    stored: (settings) => storedSpeedDrafts(effectiveSettings(settings), props.translator),
    changed: (drafts, settings) =>
      speedChange(drafts, effectiveSettings(settings), props.clients.speedLimitRange) !== null,
    change: (drafts, settings) => ({
      kind: 'speed-limit',
      limit: speedChange(drafts, effectiveSettings(settings), props.clients.speedLimitRange) ?? {kind: 'none'},
    }),
    error: (drafts) => speedDraftsError(drafts, props.clients.speedLimitRange, props.translator),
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
const root = ref<HTMLElement | null>(null);
const footer = ref<HTMLElement | null>(null);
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

  const limit = effectiveSettings(current).speedLimit;
  const storedSchedule = limit?.kind === 'limited' ? limit.schedule ?? '' : '';
  const schedule = drafts['speed-schedule'] ?? '';

  if (
    schedule !== '' && schedule !== storedSchedule
    && !current.schedules.some(({id}) => id === schedule)
  ) {
    drafts['speed-schedule'] = storedSchedule;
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

// The footer lies over the fields that scroll under it: a field that takes the focus under it is scrolled clear, and so
// is the field in use when the footer grows because a message appears.
watch(footer, (bar, _previous, onCleanup) => {
  const host = root.value;

  if (bar === null || host === null) {
    return;
  }

  onCleanup(clearFooterOnFocus(host, bar));

  if (typeof ResizeObserver === 'undefined') {
    return;
  }

  const observer = new ResizeObserver(() => {
    const active = document.activeElement;

    if (active instanceof HTMLElement && host.contains(active) && !bar.contains(active)) {
      clearFooter(active, bar);
    }
  });

  observer.observe(bar);
  onCleanup(() => observer.disconnect());
}, {flush: 'post'});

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
  <div ref="root" class="client-settings">
    <header class="client-settings__header">
      <h3 class="client-settings__name" tabindex="-1" data-overlay-initial-focus>{{ props.client.displayName }}</h3>
      <p class="client-settings__identity">{{ props.client.mac }} · {{ headerIp }}</p>
      <p v-if="props.lastLink" class="client-settings__last-link">{{ props.lastLink }}</p>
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

      <div ref="footer" class="client-settings__footer">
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
      </div>
    </template>
  </div>
</template>

<style scoped>
.client-settings {
  /* The host's .mndw-overlay-dialog__body pads 1rem and exposes no custom property for it; --mndw-space-4 is the
     same step. The footer reaches over that padding to the dialog's lower edge and both sides. */
  --client-settings-body-padding: var(--mndw-space-4);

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

.client-settings__last-link {
  margin: 0;
  color: var(--mndw-text-subtle);
  font: var(--mndw-type-caption);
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

.client-settings mndw-button[aria-disabled='true'],
.client-settings__link[aria-disabled='true'] {
  opacity: 0.5;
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

.client-settings__footer {
  position: sticky;
  bottom: calc(-1 * var(--client-settings-body-padding));
  z-index: 1;
  display: flex;
  flex-direction: column;
  gap: var(--mndw-space-3);
  margin-inline: calc(-1 * var(--client-settings-body-padding));
  padding: var(--mndw-space-2) var(--client-settings-body-padding) var(--client-settings-body-padding);
  border-top: 1px solid var(--mndw-border);
  background: var(--mndw-surface);
}

.client-settings__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
  justify-content: flex-end;
}
</style>
