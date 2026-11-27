<script lang="ts">
import {onDestroy, onMount} from 'svelte';
import {
  EMPTY,
  Subject,
  Subscription,
  catchError,
  defer,
  exhaustMap,
  filter,
  finalize,
  map,
  switchMap,
  tap,
} from 'rxjs';
import type {
  OverlayService,
  PluginI18n,
  PluginRciManager,
  PluginToasts,
} from '@mndw/sdk';
import {createTranslator} from '@mndw/sdk/svelte';
import {
  type DescriptionValidation,
  DeviceRciStatusError,
  createDeviceDescriptionApi,
  validateDescription,
} from './device-description.js';

interface Props {
  rci: PluginRciManager;
  i18n: PluginI18n;
  toast: PluginToasts;
  overlay: OverlayService;
}

let {rci, i18n, toast, overlay}: Props = $props();
const translator = $derived(createTranslator(i18n));
// svelte-ignore state_referenced_locally
const api = createDeviceDescriptionApi(rci);

let description = $state('');
let confirmedDescription = $state('');
let originalDescription = $state<string | undefined>(undefined);
let hasLoaded = $state(false);
let isLoading = $state(true);
let isSaving = $state(false);
let loadError = $state('');
let saveError = $state('');
let validationMessage = $state('');

const loadIntents = new Subject<void>();
const saveIntents = new Subject<string>();
const subscriptions = new Subscription();

let canSave = $derived.by(() => {
  const validation = validateDescription(description);

  return hasLoaded && !isLoading && !isSaving && validation.kind === 'valid'
    && validation.value !== confirmedDescription;
});

let canRestore = $derived.by(() => {
  return hasLoaded && !isLoading && !isSaving
    && originalDescription !== undefined
    && originalDescription !== ''
    && originalDescription !== confirmedDescription;
});

function translate(key: string, values?: Record<string, unknown>): string {
  return $translator.t(key, values);
}

function handleInput(): void {
  const validation = validateDescription(description);

  validationMessage = validation.kind === 'invalid'
    ? translate(validation.message)
    : '';
  saveError = '';
}

function getSaveError(error: unknown): string {
  return error instanceof DeviceRciStatusError
    ? error.message
    : translate('error.save');
}

function submitSave(): void {
  saveIntents.next(description);
}

async function restoreOriginal(): Promise<void> {
  if (originalDescription === undefined) {
    return;
  }

  const confirmed = await overlay.confirm({
    title: translate('confirm.restore-title'),
    message: translate('confirm.restore-message', {value: originalDescription}),
    confirmLabel: translate('confirm.restore-label'),
  });

  if (confirmed) {
    saveIntents.next(originalDescription);
  }
}

subscriptions.add(
  loadIntents.pipe(
    exhaustMap(() =>
      defer(() => {
        isLoading = true;
        loadError = '';

        return api.read().pipe(
          tap((deviceDescription) => {
            if (!hasLoaded) {
              originalDescription = deviceDescription;
            }

            confirmedDescription = deviceDescription;
            description = deviceDescription;
            hasLoaded = true;
            saveError = '';
            validationMessage = '';
          }),
          catchError(() => {
            loadError = translate('error.load');

            return EMPTY;
          }),
          finalize(() => {
            isLoading = false;
          }),
        );
      })
    ),
  ).subscribe(),
);

subscriptions.add(
  saveIntents.pipe(
    map((value) => validateDescription(value)),
    tap((validation) => {
      validationMessage = validation.kind === 'invalid'
        ? translate(validation.message)
        : '';
    }),
    filter((
      validation,
    ): validation is Extract<DescriptionValidation, {kind: 'valid'}> =>
      validation.kind === 'valid'
    ),
    exhaustMap(({value}) =>
      defer(() => {
        isSaving = true;
        saveError = '';
        validationMessage = '';

        return api.write(value).pipe(
          switchMap(() => api.read()),
          tap((deviceDescription) => {
            confirmedDescription = deviceDescription;
            description = deviceDescription;
            toast.success(translate('status.saved'), {key: 'saved'});
          }),
          catchError((error: unknown) => {
            saveError = getSaveError(error);

            return EMPTY;
          }),
          finalize(() => {
            isSaving = false;
          }),
        );
      })
    ),
  ).subscribe(),
);

onMount(() => {
  loadIntents.next();
});

onDestroy(() => {
  loadIntents.complete();
  saveIntents.complete();
  subscriptions.unsubscribe();
});
</script>

<section class="device-description">
  <label for="device-description-input">{$translator.t('field.label')}</label>
  <input
    id="device-description-input"
    data-testid="description"
    type="text"
    placeholder={$translator.t('field.placeholder')}
    disabled={!hasLoaded || isLoading || isSaving}
    bind:value={description}
    oninput={handleInput}
  />

  <div class="actions">
    <button
      type="button"
      data-testid="save"
      disabled={!canSave}
      onclick={submitSave}
    >
      {$translator.t('action.save')}
    </button>
    <button
      type="button"
      data-testid="restore"
      disabled={!canRestore}
      onclick={restoreOriginal}
    >
      {$translator.t('action.restore')}
    </button>
    {#if loadError}
      <button
        type="button"
        data-testid="retry"
        disabled={isLoading}
        onclick={() => loadIntents.next()}
      >
        {$translator.t('action.retry')}
      </button>
    {/if}
  </div>

  {#if hasLoaded && originalDescription === ''}
    <p
      class="hint"
      data-testid="restore-empty"
    >
      {$translator.t('error.restore-empty')}
    </p>
  {/if}

  {#if isLoading}
    <p
      role="status"
      aria-live="polite"
    >
      {$translator.t('status.loading')}
    </p>
  {:else if loadError}
    <p
      class="error"
      role="alert"
      aria-live="polite"
    >
      {loadError}
    </p>
  {:else if isSaving}
    <p
      role="status"
      aria-live="polite"
    >
      {$translator.t('status.saving')}
    </p>
  {:else if saveError}
    <p
      class="error"
      role="alert"
      aria-live="polite"
    >
      {saveError}
    </p>
  {:else if validationMessage}
    <p
      class="error"
      role="alert"
      aria-live="polite"
    >
      {validationMessage}
    </p>
  {:else if hasLoaded}
    <p
      role="status"
      aria-live="polite"
    >
      {$translator.t('status.loaded')}
    </p>
  {/if}
</section>

<style>
.device-description {
  display: grid;
  gap: var(--mndw-space-3);
  padding: var(--mndw-space-4);
  color: var(--mndw-text);
  background: var(--mndw-surface);
  font: var(--mndw-type-body);
}

p {
  margin: 0;
}

label {
  font: var(--mndw-type-body);
  font-weight: var(--mndw-weight-semibold);
}

input {
  min-width: 0;
  padding: var(--mndw-space-2) var(--mndw-space-3);
  color: var(--mndw-text);
  background: var(--mndw-surface-raised);
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-md);
  font: inherit;
}

.actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
}

button {
  padding: var(--mndw-space-2) var(--mndw-space-3);
  color: var(--mndw-accent-contrast);
  background: var(--mndw-accent);
  border: 0;
  border-radius: var(--mndw-radius-md);
  cursor: pointer;
  font: inherit;
  font-weight: var(--mndw-weight-semibold);
}

button:disabled,
input:disabled {
  cursor: not-allowed;
  opacity: 0.7;
}

.hint {
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}

.error {
  color: var(--mndw-danger);
}
</style>
