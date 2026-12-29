import {
  type ClientApplyResult,
  type ClientChange,
  type ClientIssue,
  type ClientSettings,
  ClientWriteError,
  type PluginClients,
  type Translator,
} from '@mndw/sdk';
import {computed, onBeforeUnmount, onMounted, reactive, ref} from 'vue';

const HOST_CHANGE_FALLBACK = 'The device refused this change.';

export type ClientSettingsDrafts = Readonly<Record<string, string>>;

export interface ClientSettingsField {
  readonly id: string;
  /** Draft keys owned by the field; default `[id]`. */
  readonly draftKeys?: readonly string[];
  /** Stored draft values keyed by draft key. */
  readonly stored: (settings: ClientSettings) => ClientSettingsDrafts;
  readonly change: (drafts: ClientSettingsDrafts, settings: ClientSettings) => ClientChange;
  /** Whether the field takes part in changes and validation; false hides it while another draft turns it off. */
  readonly enabled?: () => boolean;
  /** Whether the field differs from the stored value; default: trimmed text of any draft differs. */
  readonly changed?: (drafts: ClientSettingsDrafts, settings: ClientSettings) => boolean;
  /** A local rule message for the drafts; non-empty blocks Save. */
  readonly error?: (drafts: ClientSettingsDrafts, settings: ClientSettings) => string;
}

export interface ClientSettingsOptions {
  readonly clients: PluginClients;
  readonly mac: string;
  readonly translator: Translator;
  readonly fields: readonly ClientSettingsField[];
  readonly signal: AbortSignal;
  readonly confirmApply?: (
    changes: readonly ClientChange[],
    settings: ClientSettings,
  ) => Promise<boolean>;
  readonly fieldLabel: (field: string) => string | null;
  readonly onSaved: () => void;
  readonly notify: (tone: 'success' | 'warning' | 'error', message: string) => void;
}

export type ClientSettingsResult =
  | {kind: 'none'}
  | {kind: 'unconfirmed'; fields: readonly string[]}
  | {kind: 'refused'; partial: boolean; deviceText: string}
  | {kind: 'no-answer'};

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error
    && (error as {name: unknown}).name === 'AbortError';
}

function draftKeys(field: ClientSettingsField): readonly string[] {
  return field.draftKeys ?? [field.id];
}

function draftValues(field: ClientSettingsField, drafts: Record<string, string>): Record<string, string> {
  return Object.fromEntries(draftKeys(field).map((key) => [key, drafts[key] ?? '']));
}

function storedValues(field: ClientSettingsField, settings: ClientSettings): Record<string, string> {
  const stored = field.stored(settings);

  return Object.fromEntries(draftKeys(field).map((key) => [key, stored[key] ?? '']));
}

function draftDiffers(
  field: ClientSettingsField,
  key: string,
  values: Record<string, string>,
  settings: ClientSettings,
  stored: Record<string, string>,
): boolean {
  if (field.changed !== undefined && field.draftKeys === undefined) {
    return field.changed(values, settings);
  }

  return (values[key] ?? '').trim() !== (stored[key] ?? '').trim();
}

function fieldDiffers(
  field: ClientSettingsField,
  values: Record<string, string>,
  settings: ClientSettings,
): boolean {
  if (field.changed !== undefined) {
    return field.changed(values, settings);
  }

  const stored = storedValues(field, settings);

  return draftKeys(field).some((key) => (values[key] ?? '').trim() !== (stored[key] ?? '').trim());
}

export function useClientSettings(options: ClientSettingsOptions) {
  const t = (key: string, values?: Record<string, unknown>): string => options.translator.t(key, values);
  const loadStatus = ref<'loading' | 'ready' | 'error'>('loading');
  const settings = ref<ClientSettings | null>(null);
  const drafts = reactive<Record<string, string>>(
    Object.fromEntries(options.fields.flatMap((field) => draftKeys(field).map((key) => [key, '']))),
  );
  const saving = ref(false);
  const busy = ref(false);
  const notSaved = ref(false);
  const result = ref<ClientSettingsResult>({kind: 'none'});
  let uncertain = false;
  let active = true;

  interface ChangedField {
    readonly field: string;
    readonly change: ClientChange;
    readonly error: string;
  }

  const fieldChanges = computed<readonly ChangedField[]>(() => {
    const current = settings.value;

    if (current === null) {
      return [];
    }

    const list: ChangedField[] = [];

    for (const field of options.fields) {
      if (field.enabled !== undefined && !field.enabled()) {
        continue;
      }

      const raw = draftValues(field, drafts);
      const values = field.changed === undefined
        ? Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, value.trim()]))
        : raw;

      if (!fieldDiffers(field, values, current)) {
        continue;
      }

      list.push({
        field: field.id,
        change: field.change(values, current),
        error: field.error === undefined ? '' : field.error(values, current),
      });
    }

    return list;
  });
  const issues = computed<readonly ClientIssue[]>(() => {
    const current = settings.value;
    const changes = fieldChanges.value.map(({change}) => change);

    return current === null || changes.length === 0
      ? []
      : options.clients.validate(options.mac, changes, current);
  });
  const canSave = computed(() =>
    loadStatus.value === 'ready'
    && !saving.value
    && !busy.value
    && fieldChanges.value.length > 0
    && fieldChanges.value.every(({error}) => error === '')
    && issues.value.length === 0
  );

  function issueFor(field: string): ClientIssue | undefined {
    const index = fieldChanges.value.findIndex((entry) => entry.field === field);

    return index === -1 ? undefined : issues.value.find((issue) => issue.change === index);
  }

  function unconfirmedText(fields: readonly string[]): string {
    const labels = fields
      .map(options.fieldLabel)
      .filter((label): label is string => label !== null);

    return t('client-dialog.unconfirmed', {fields: [...new Set(labels)].join(', ')});
  }

  function refusedText(partial: boolean, deviceText: string): string {
    const base = t(partial ? 'client-dialog.save-partial' : 'client-dialog.save-failed');

    return deviceText === '' ? base : `${base} ${deviceText}`;
  }

  function notifyLate(tone: 'success' | 'warning' | 'error', message: string): void {
    if (!active) {
      options.notify(tone, message);
    }
  }

  const unconfirmedMessage = computed(() =>
    result.value.kind === 'unconfirmed' ? unconfirmedText(result.value.fields) : ''
  );
  const refusedMessage = computed(() =>
    result.value.kind === 'refused' ? refusedText(result.value.partial, result.value.deviceText) : ''
  );

  function replaceSettings(next: ClientSettings): void {
    const previous = settings.value;

    if (previous === null) {
      for (const field of options.fields) {
        const stored = storedValues(field, next);

        for (const key of draftKeys(field)) {
          drafts[key] = stored[key] ?? '';
        }
      }

      settings.value = next;

      return;
    }

    for (const field of options.fields) {
      const values = draftValues(field, drafts);
      const storedPrevious = storedValues(field, previous);
      const storedNext = storedValues(field, next);

      for (const key of draftKeys(field)) {
        if (!draftDiffers(field, key, values, previous, storedPrevious)) {
          drafts[key] = storedNext[key] ?? '';
        }
      }
    }

    settings.value = next;
  }

  async function load(): Promise<void> {
    loadStatus.value = 'loading';
    result.value = {kind: 'none'};

    try {
      const loaded = await options.clients.settings(options.mac, {signal: options.signal});

      if (!active) {
        return;
      }

      replaceSettings(loaded);

      loadStatus.value = 'ready';
    } catch (error: unknown) {
      if (!active || isAbortError(error)) {
        return;
      }

      console.warn('[clients-widget] client settings read failed', error);

      loadStatus.value = 'error';
    }
  }

  function savedOutcome(): void {
    notSaved.value = false;
    uncertain = false;
    result.value = {kind: 'none'};

    if (active) {
      options.onSaved();
    } else {
      options.notify('success', t('client-dialog.saved'));
    }
  }

  function handleError(error: unknown, sentCount?: number): void {
    if (isAbortError(error)) {
      return;
    }

    if (!(error instanceof ClientWriteError)) {
      result.value = {kind: 'refused', partial: false, deviceText: ''};

      notifyLate('error', refusedText(false, ''));

      return;
    }

    const previous = settings.value;
    const partSaved = previous !== null && error.settings !== null
      && ((previous.name !== null && error.settings.name === null)
        || (previous.fixedIp !== null && error.settings.fixedIp === null));

    if (error.settings !== null) {
      replaceSettings(error.settings);
    }

    if (error.code === 'NOT_SAVED') {
      uncertain = false;
      notSaved.value = true;
      result.value = {kind: 'none'};

      notifyLate('warning', t('client-dialog.not-saved'));

      return;
    }

    if (error.code === 'NO_ANSWER') {
      if (sentCount === undefined) {
        notSaved.value = true;
      } else {
        uncertain = true;
      }

      result.value = {kind: 'no-answer'};

      notifyLate('error', t('client-dialog.no-answer'));

      return;
    }

    if (error.code === 'REFUSED' && sentCount !== undefined) {
      const saveFailed = error.failures.some(({change}) => change === 'save');
      const changeFailures = error.failures.filter(({change}) => change !== 'save');
      const failed = new Set(
        changeFailures
          .map(({change}) => change)
          .filter((change): change is number => typeof change === 'number' && change >= 0 && change < sentCount),
      );
      const writtenSome = (sentCount > 0 && failed.size < sentCount) || partSaved;
      const deviceText = [
        ...new Set(
          changeFailures
            .map(({message}) => message.trim())
            .filter((message) => message !== '' && message !== HOST_CHANGE_FALLBACK),
        ),
      ].join(' ');
      const message = refusedText(writtenSome, deviceText);

      uncertain = false;

      if (writtenSome) {
        notSaved.value = saveFailed;
      }

      result.value = {kind: 'refused', partial: writtenSome, deviceText};

      notifyLate('error', writtenSome && saveFailed ? `${message} ${t('client-dialog.not-saved')}` : message);

      return;
    }

    result.value = {kind: 'refused', partial: false, deviceText: ''};

    notifyLate('error', refusedText(false, ''));
  }

  async function saveOnly(): Promise<void> {
    try {
      await options.clients.save();
      savedOutcome();
    } catch (error: unknown) {
      handleError(error);
    }
  }

  async function applyOutcome(applied: ClientApplyResult): Promise<void> {
    const history = uncertain || notSaved.value;

    uncertain = false;

    if (applied.kind === 'unchanged') {
      if (history) {
        await saveOnly();
      } else {
        savedOutcome();
      }

      return;
    }

    replaceSettings(applied.settings);

    if (applied.kind === 'written-not-reread' || applied.unconfirmed.length === 0) {
      savedOutcome();

      return;
    }

    notSaved.value = false;
    result.value = {
      kind: 'unconfirmed',
      fields: applied.unconfirmed.flatMap(({fields}) => fields),
    };

    notifyLate('warning', unconfirmedText(result.value.fields));
  }

  async function save(): Promise<void> {
    if (!canSave.value || settings.value === null) {
      return;
    }

    const changesToSend = fieldChanges.value.map(({change}) => change);

    busy.value = true;

    try {
      if (options.confirmApply !== undefined) {
        let confirmed = false;

        try {
          confirmed = await options.confirmApply(changesToSend, settings.value);
        } catch (error: unknown) {
          if (active && !isAbortError(error)) {
            console.warn('[clients-widget] client settings confirmation failed', error);
          }

          return;
        }

        if (!active || !confirmed) {
          return;
        }
      }

      saving.value = true;
      result.value = {kind: 'none'};

      let applied: ClientApplyResult;

      try {
        applied = await options.clients.apply(options.mac, changesToSend);
      } catch (error: unknown) {
        handleError(error, changesToSend.length);

        return;
      }

      await applyOutcome(applied);
    } finally {
      busy.value = false;
      saving.value = false;
    }
  }

  async function saveAgain(): Promise<void> {
    if (busy.value || saving.value) {
      return;
    }

    busy.value = true;
    saving.value = true;

    try {
      await saveOnly();
    } finally {
      busy.value = false;
      saving.value = false;
    }
  }

  onMounted(() => {
    void load();
  });

  onBeforeUnmount(() => {
    active = false;
  });

  return {
    busy,
    canSave,
    drafts,
    issueFor,
    loadStatus,
    load,
    notSaved,
    refusedMessage,
    result,
    save,
    saveAgain,
    saving,
    unconfirmedMessage,
    settings,
  };
}
