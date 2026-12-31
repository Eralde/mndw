<script lang="ts">
import {onDestroy, onMount} from 'svelte';
import type {PaletteTokenMap} from '@mndw/sdk';
import type {MndwAccordionToggleDetail} from '@mndw/ui';
import type {PaletteContrastWarning} from '@mndw/sdk-internal/palette';
import {MgmtError, messageForError} from '../../../services/mgmt-client.js';
import PaletteExport from './PaletteExport.svelte';
import PaletteImport from './PaletteImport.svelte';
import PalettePreview from './PalettePreview.svelte';
import PaletteReset from './PaletteReset.svelte';
import {getHostServices} from '../../../host-services-context.js';
import {getUploadLimitLabel} from '../../../services/upload-limit.js';

type State =
  | 'loading'
  | 'idle'
  | 'importing'
  | 'previewing'
  | 'committing'
  | 'resetting'
  | 'importError';

const PALETTE_COMMIT_TOAST_KEY = 'settings.palette.commit';
const PALETTE_RESET_TOAST_KEY = 'settings.palette.reset';
const CONTEXTUAL_DAEMON_ERROR_CODES = new Set(['BAD_REQUEST', 'INTERNAL', 'UNKNOWN', 'NOT_FOUND']);

let paletteState = $state<State>('loading');
const hostServices = getHostServices();
const toast = hostServices.toast;
const paletteService = hostServices.palette;
const hostT = hostServices.locale.hostT;
let refreshError = $state('');
let importErrors = $state<string[]>([]);
let commitError = $state('');
let pending = $state<PaletteTokenMap | null>(null);
let warnings = $state<PaletteContrastWarning[]>([]);
let destroyed = false;
// Closed at first and not saved. A failure that appears while the block is closed opens it, so no message stays out
// of sight; once the person closes it again while the message is on, it stays closed.
let paletteOpen = $state(false);
let hasError = $derived(refreshError !== '' || importErrors.length > 0 || commitError !== '');

$effect(() => {
  if (hasError) {
    paletteOpen = true;
  }
});

function onPaletteToggle(event: Event): void {
  paletteOpen = (event as CustomEvent<MndwAccordionToggleDetail>).detail.open;
}

onDestroy(() => {
  destroyed = true;
});

let importDisabled = $derived.by(() => {
  return paletteState === 'loading'
    || paletteState === 'importing'
    || paletteState === 'previewing'
    || paletteState === 'committing'
    || paletteState === 'resetting';
});
let exportDisabled = $derived(paletteState !== 'idle');
let resetDisabled = $derived(paletteState !== 'idle');

/**
 * Localizes palette operation failures. Generic daemon errors lose the
 * operation-specific context, so log their details and show the palette
 * fallback. Arbitrary exception text also stays in the console.
 */
function paletteErrorMessage(error: unknown, fallbackKey: string): string {
  if (error instanceof MgmtError && CONTEXTUAL_DAEMON_ERROR_CODES.has(error.code)) {
    console.error('[mndw] Palette operation failed:', error);

    return hostT(fallbackKey);
  }

  const message = messageForError(
    error,
    hostT,
    () => getUploadLimitLabel(hostT),
  );

  if (error instanceof Error && message === error.message) {
    console.error('[mndw] Palette operation failed:', error);

    return hostT(fallbackKey);
  }

  return message;
}

async function load(): Promise<void> {
  if (paletteState !== 'loading' && paletteState !== 'idle') {
    return;
  }

  paletteState = 'loading';

  try {
    await paletteService.refreshPalette();
    if (destroyed) {
      return;
    }
    refreshError = '';
  } catch (caught) {
    if (destroyed) {
      return;
    }
    refreshError = paletteErrorMessage(caught, 'settings.palette.load-failed');
  } finally {
    if (!destroyed) {
      paletteState = 'idle';
    }
  }
}

function dismissRefreshError(): void {
  refreshError = '';
}

onMount(() => {
  void load();
});

function onImportStart(): void {
  importErrors = [];
  commitError = '';
  paletteState = 'importing';
}

function onPreview(
  palette: PaletteTokenMap,
  next: PaletteContrastWarning[],
): void {
  importErrors = [];
  commitError = '';
  pending = palette;
  warnings = next;

  paletteService.previewOverride(palette);

  paletteState = 'previewing';
}

function onImportErrors(errors: string[]): void {
  importErrors = errors;
  paletteState = 'importError';
}

function dismissImportError(): void {
  importErrors = [];
  paletteState = 'idle';
}

async function confirm(): Promise<void> {
  if (pending === null) {
    return;
  }

  paletteState = 'committing';
  commitError = '';

  try {
    await paletteService.commitOverride(pending);
    if (destroyed) {
      return;
    }
    pending = null;
    warnings = [];

    toast.success(
      hostT('settings.palette.saved'),
      {
        key: PALETTE_COMMIT_TOAST_KEY,
      },
    );

    paletteState = 'idle';
  } catch (caught) {
    if (destroyed) {
      return;
    }
    commitError = paletteErrorMessage(
      caught,
      'settings.palette.operation-failed',
    );
    paletteState = 'previewing';
  }
}

function discard(): void {
  paletteService.discardPreview();

  pending = null;
  warnings = [];
  commitError = '';
  paletteState = 'idle';
}

async function reset(): Promise<void> {
  paletteState = 'resetting';

  try {
    await paletteService.resetToDefault();
    if (destroyed) {
      return;
    }
    toast.dismissKey(PALETTE_RESET_TOAST_KEY);
  } catch (caught) {
    if (destroyed) {
      return;
    }
    toast.error(
      paletteErrorMessage(caught, 'settings.palette.operation-failed'),
      {
        key: PALETTE_RESET_TOAST_KEY,
      },
    );
  } finally {
    if (!destroyed) {
      paletteState = 'idle';
    }
  }
}
</script>

<section class="mndw-palette-manager">
  <mndw-accordion>
    <mndw-accordion-item
      heading-level={2}
      open={paletteOpen}
      onmndwaccordiontoggle={onPaletteToggle}
    >
      <span slot="title">{hostT('settings.palette.title')}</span>
      <div class="mndw-palette-manager__body">
        {#if refreshError}
          <div
            class="mndw-alert mndw-alert--danger mndw-palette-manager__notice"
            role="alert"
          >
            <span>{refreshError}</span>
            <mndw-button
              variant="secondary"
              disabled={paletteState !== 'idle'}
              onclick={() => void load()}
            >
              {hostT('common.retry')}
            </mndw-button>
            <mndw-button
              variant="ghost"
              onclick={dismissRefreshError}
            >
              {hostT('settings.plugin-manager.dismiss')}
            </mndw-button>
          </div>
        {/if}

        {#if paletteState === 'loading'}
          <mndw-spinner label={hostT('settings.palette.loading')}></mndw-spinner>
        {/if}

        {#if paletteState === 'previewing' || paletteState === 'committing'}
          {#if pending}
            <PalettePreview
              busy={paletteState === 'committing'}
              error={commitError}
              onConfirm={() => void confirm()}
              onDiscard={discard}
              palette={pending}
              {warnings}
            />
          {/if}
        {:else}
          {#if paletteState === 'importing'}
            <mndw-spinner label={hostT('settings.palette.reading')}></mndw-spinner>
          {/if}

          <PaletteImport
            disabled={importDisabled}
            onErrors={onImportErrors}
            onImportStart={onImportStart}
            onPreview={onPreview}
          />

          {#if paletteState === 'importError'}
            <div
              class="mndw-alert mndw-alert--danger"
              role="alert"
            >
              <ul>
                {#each importErrors as problem (problem)}
                  <li>{problem}</li>
                {/each}
              </ul>
              <mndw-button
                variant="ghost"
                onclick={dismissImportError}
              >
                {hostT('settings.plugin-manager.dismiss')}
              </mndw-button>
            </div>
          {/if}

          <div class="mndw-palette-manager__actions">
            <PaletteExport
              disabled={exportDisabled}
              read={paletteService.getExportable}
            />
            <PaletteReset
              busy={paletteState === 'resetting'}
              disabled={resetDisabled}
              onReset={() => void reset()}
            />
          </div>
        {/if}
      </div>
    </mndw-accordion-item>
  </mndw-accordion>
</section>

<style>
.mndw-palette-manager {
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.mndw-palette-manager__body {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-3);
}

/* Layout only. `.mndw-alert--danger` owns the box and the severity colors. */
.mndw-palette-manager__notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--mndw-space-2);
  overflow-wrap: anywhere;
  font: var(--mndw-type-body);
}

.mndw-palette-manager__actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-3);
  align-items: center;
}
</style>
