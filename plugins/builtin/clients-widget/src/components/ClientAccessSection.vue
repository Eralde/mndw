<script setup lang="ts">
import {
  type ClientAccess,
  type ClientAccessLabel,
  type ClientIssue,
  type ClientPriorityLevel,
  type ClientSchedule,
  type ClientSettings,
  type PluginClients,
  type PolicySnapshot,
  type Translator,
} from '@mndw/sdk';
import type {MndwCheckbox, MndwInput, MndwSelect} from '@mndw/ui';
import {computed, ref} from 'vue';
import {
  accessChoiceKey,
  accessKey,
  accessOptionKey,
  parseSpeedText,
  scheduleIdOf,
  speedIsAsymmetric,
  speedLimitStateOf,
  speedRangeMessage,
  speedTextErrorMessage,
  storedSpeedDrafts,
} from './client-access.js';

interface Props {
  clients: PluginClients;
  settings: ClientSettings;
  drafts: Readonly<Record<string, string>>;
  policies: PolicySnapshot | null;
  segmentPolicyLabel: string | null;
  translator: Translator;
  busy: boolean;
  locked: boolean;
  registered: boolean;
  issueFor: (field: string) => ClientIssue | undefined;
  setDraft: (field: string, value: string) => void;
  onEnter: () => void;
}

interface AccessChoice {
  readonly key: string;
  readonly label: string;
  readonly disabled: boolean;
  readonly access: ClientAccess | null;
}

const props = defineProps<Props>();
const t = (key: string, values?: Record<string, unknown>): string => props.translator.t(key, values);

function accessLabel(label: ClientAccessLabel): string {
  switch (label.kind) {
    case 'segment':
      return label.policy === null
        ? t('client-dialog.access-as-segment')
        : t('client-dialog.access-as-segment-policy', {policy: label.policy});
    case 'default':
      return t('client-dialog.access-default');
    case 'schedule':
      return t('client-dialog.access-schedule');
    case 'deny':
      return t('client-dialog.access-deny');
    case 'policy':
      return label.text;
    default:
      return (label as {readonly text?: string}).text ?? '';
  }
}

const accessChoices = computed<readonly AccessChoice[]>(() => {
  return props.clients.accessOptions(props.settings, {
    policies: props.policies,
    segmentPolicyLabel: props.segmentPolicyLabel,
  }).map((option) => ({
    key: accessOptionKey(option.access),
    label: accessLabel(option.label),
    disabled: option.disabled,
    access: option.access,
  }));
});
const accessKeyValue = computed(() => props.drafts.access ?? '');
const selectedAccessKey = computed(() => accessChoiceKey(accessKeyValue.value));
const accessHint = computed(() =>
  props.locked
    ? t('client-dialog.access-unwritable')
    : props.settings.schedules.length === 0
    ? t('client-dialog.no-schedules')
    : ''
);

function priorityLabel(level: ClientPriorityLevel): string {
  return level.value >= 1 && level.value <= 7
    ? t(`client-dialog.priority-${level.value}`)
    : String(level.value);
}

function scheduleLabel(entry: ClientSchedule): string {
  return entry.label === null || entry.label === entry.id ? entry.id : `${entry.label} (${entry.id})`;
}

const scheduleId = computed(() => scheduleIdOf(accessKeyValue.value));
const scheduleChoices = computed<readonly {value: string; label: string}[]>(() =>
  props.settings.schedules.map((entry) => ({value: entry.id, label: scheduleLabel(entry)}))
);
const priorityValue = computed(() => props.drafts.priority ?? '');
const speedChecked = computed(() => props.drafts['speed-limit'] === 'on');
const speedUnknown = computed(() => props.drafts['speed-limit'] === 'unknown');
const speedAsymmetric = computed(() => speedIsAsymmetric(props.drafts));
const speedDownloadText = computed(() => props.drafts['speed-download'] ?? '');
const speedUploadText = computed(() => props.drafts['speed-upload'] ?? '');
const speedScheduleId = computed(() => props.drafts['speed-schedule'] ?? '');
const speedTouched = ref(false);
const speedScheduleChoices = computed<readonly {value: string; label: string}[]>(() => {
  const choices = props.settings.schedules.map((entry) => ({value: entry.id, label: scheduleLabel(entry)}));
  const current = speedScheduleId.value;

  if (current !== '' && !choices.some(({value}) => value === current)) {
    choices.push({value: current, label: current});
  }

  return [{value: '', label: t('client-dialog.speed-schedule-always')}, ...choices];
});
const showSpeedSchedule = computed(() =>
  speedChecked.value && (props.settings.schedules.length > 0 || speedScheduleId.value !== '')
);
const speedScheduleHint = computed(() =>
  speedScheduleId.value === '' ? '' : t('client-dialog.speed-schedule-hint')
);

const rateFields = computed(() => {
  if (!speedChecked.value) {
    return [];
  }

  const parts = speedAsymmetric.value
    ? ['download', 'upload'] as const
    : ['download'] as const;

  return parts.map((part) => ({
    part,
    label: part === 'download'
      ? t(speedAsymmetric.value ? 'client-dialog.speed-download' : 'client-dialog.speed-download-upload')
      : t('client-dialog.speed-upload'),
    text: part === 'download' ? speedDownloadText.value : speedUploadText.value,
    error: speedErrorFor(part),
  }));
});

function speedErrorFor(part: 'download' | 'upload'): string {
  if (!speedChecked.value) {
    return '';
  }

  const range = props.clients.speedLimitRange;
  const text = part === 'download' ? speedDownloadText.value : speedUploadText.value;

  if (!speedTouched.value && text === '') {
    return '';
  }

  const local = speedTextErrorMessage(text, range, props.translator);

  if (local !== '') {
    return local;
  }

  const issue = props.issueFor('speed-limit');

  if (issue?.code !== 'SPEED_INVALID' || (speedAsymmetric.value && (issue.part ?? 'download') !== part)) {
    return '';
  }

  return speedRangeMessage(range, props.translator);
}

function onAccessChange(event: Event): void {
  if (props.busy) {
    return;
  }

  const value = (event.currentTarget as MndwSelect).value;
  const choice = accessChoices.value.find((entry) => entry.key === value);

  if (choice === undefined || choice.disabled || choice.access === null) {
    return;
  }

  props.setDraft('access', accessKey(choice.access));
}

function onScheduleChange(event: Event): void {
  if (props.busy) {
    return;
  }

  props.setDraft('access', `schedule:${(event.currentTarget as MndwSelect).value}`);
}

function onPriorityChange(event: Event): void {
  if (props.busy) {
    return;
  }

  props.setDraft('priority', (event.currentTarget as MndwSelect).value);
}

function onSpeedToggle(event: Event): void {
  if (props.busy) {
    return;
  }

  const checked = (event.currentTarget as MndwCheckbox).checked;

  speedTouched.value = false;

  if (checked) {
    props.setDraft('speed-limit', 'on');

    return;
  }

  props.setDraft('speed-limit', speedLimitStateOf(props.settings) === 'unknown' ? 'unknown' : 'off');
}

function onAsymmetricToggle(event: Event): void {
  if (props.busy) {
    return;
  }

  const checked = (event.currentTarget as MndwCheckbox).checked;
  const download = speedDownloadText.value;
  const limit = props.settings.speedLimit;
  const parsed = parseSpeedText(download, props.clients.speedLimitRange);
  const restore = checked && limit?.kind === 'limited'
    && parsed.kind === 'value' && parsed.kbps === limit.downloadKbps;

  props.setDraft('speed-asymmetric', checked ? '1' : '0');
  props.setDraft(
    'speed-upload',
    restore ? storedSpeedDrafts(props.settings, props.translator)['speed-upload'] : download,
  );
}

function onRateInput(part: 'download' | 'upload', event: Event): void {
  if (props.busy) {
    return;
  }

  speedTouched.value = true;
  props.setDraft(
    part === 'download' ? 'speed-download' : 'speed-upload',
    (event.currentTarget as MndwInput).value,
  );
}

function onRateBlur(): void {
  speedTouched.value = true;
}

function onSpeedScheduleChange(event: Event): void {
  if (props.busy) {
    return;
  }

  props.setDraft('speed-schedule', (event.currentTarget as MndwSelect).value);
}
</script>

<template>
  <section class="client-access">
    <h4 class="client-access__heading">{{ t('client-dialog.access-speed') }}</h4>
    <p v-if="!props.registered" class="client-access__note">{{ t('client-dialog.access-speed-unregistered') }}</p>
    <template v-else>
      <mndw-field :label="t('client-dialog.access')" :hint="accessHint">
        <mndw-select
          :value="selectedAccessKey"
          :disabled="props.busy || props.locked"
          @change="onAccessChange"
        >
          <mndw-option
            v-for="choice in accessChoices"
            :key="choice.key"
            :value="choice.key"
            :disabled="choice.disabled"
          >{{ choice.label }}</mndw-option>
        </mndw-select>
      </mndw-field>
      <div
        v-if="scheduleId !== null"
        class="client-access__group"
        role="group"
        :aria-label="t('client-dialog.access')"
      >
        <mndw-field :label="t('client-dialog.schedule')">
          <mndw-select
            :value="scheduleId ?? ''"
            :disabled="props.busy || props.locked || props.settings.schedules.length === 0"
            @change="onScheduleChange"
          >
            <mndw-option
              v-for="entry in scheduleChoices"
              :key="entry.value"
              :value="entry.value"
            >{{ entry.label }}</mndw-option>
          </mndw-select>
        </mndw-field>
      </div>
      <mndw-field :label="t('client-dialog.priority')">
        <mndw-select :value="priorityValue" :disabled="props.busy" @change="onPriorityChange">
          <mndw-option
            v-for="level in props.clients.priorities"
            :key="level.value"
            :value="String(level.value)"
          >{{ priorityLabel(level) }}</mndw-option>
        </mndw-select>
      </mndw-field>
      <div class="client-access__speed">
        <mndw-checkbox
          :checked="speedChecked"
          :indeterminate="speedUnknown"
          :disabled="props.busy"
          @change="onSpeedToggle"
        >{{ t('client-dialog.limit-speed') }}</mndw-checkbox>
        <div
          v-if="speedChecked"
          class="client-access__group"
          role="group"
          :aria-label="t('client-dialog.limit-speed')"
        >
          <mndw-field v-for="field in rateFields" :key="field.part" :label="field.label" :error="field.error">
            <mndw-input
              :value="field.text"
              :readonly="props.busy"
              @input="onRateInput(field.part, $event)"
              @focusout="onRateBlur"
              @keydown.enter.prevent="props.onEnter"
            >
              <span slot="suffix">{{ t('client-dialog.speed-unit') }}</span>
            </mndw-input>
          </mndw-field>
          <mndw-checkbox
            :checked="speedAsymmetric"
            :disabled="props.busy"
            @change="onAsymmetricToggle"
          >{{ t('client-dialog.speed-asymmetric') }}</mndw-checkbox>
          <mndw-field
            v-if="showSpeedSchedule"
            :label="t('client-dialog.schedule')"
            :hint="speedScheduleHint"
          >
            <mndw-select
              :value="speedScheduleId"
              :disabled="props.busy"
              @change="onSpeedScheduleChange"
            >
              <mndw-option
                v-for="entry in speedScheduleChoices"
                :key="entry.value"
                :value="entry.value"
              >{{ entry.label }}</mndw-option>
            </mndw-select>
          </mndw-field>
        </div>
      </div>
    </template>
  </section>
</template>

<style scoped>
.client-access {
  display: grid;
  gap: var(--mndw-space-3);
  min-width: 0;
  border-top: 1px solid var(--mndw-border);
  padding-top: var(--mndw-space-3);
}

.client-access__heading {
  margin: 0;
  font: var(--mndw-type-heading-3);
}

.client-access__note {
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.client-access__group,
.client-access__speed {
  display: grid;
  gap: var(--mndw-space-2);
  min-width: 0;
}
</style>
