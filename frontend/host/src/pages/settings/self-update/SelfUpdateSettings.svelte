<script lang="ts">
import {onDestroy, onMount} from 'svelte';
import type {OverlaySession} from '@mndw/sdk';
import {getPluginListRevision, getPluginListSnapshot} from '../../../runtime/plugin-load-state.svelte.js';
import type {RepositoryCatalog} from '../../../services/repository-schema.js';
import {type SelfUpdateClient, SelfUpdateError, type SelfUpdateStatus} from '../../../services/self-update-client.js';
import {confirmHost, openHostModal} from '../../../services/overlay/host-overlay.js';
import {getHostServices} from '../../../host-services-context.js';
import {appState} from '../../../state/app.svelte.js';
import {checkRepositoryOncePerVisit} from '../repository-check.js';
import {pluginsWithoutLevel, updateLevelChange} from './plugin-coverage.js';
import SelfUpdateProgressModal from './SelfUpdateProgressModal.svelte';
import type {Outcome, SelfUpdateAction, SelfUpdateOperation, SelfUpdateProgress} from './self-update.types.js';

interface Props {
  client?: SelfUpdateClient;
  pollIntervalMs?: number;
  pollAttempts?: number;
}

let {
  client: providedClient,
  pollIntervalMs = 2_000,
  pollAttempts = 90,
}: Props = $props();

const SELF_UPDATE_CHECK_TOAST_KEY = 'settings.self-update.check';
const SELF_UPDATE_APPLY_TOAST_KEY = 'settings.self-update.apply';
const SELF_UPDATE_REVERT_TOAST_KEY = 'settings.self-update.revert';
const SELF_UPDATE_STATUS_TOAST_KEY = 'settings.self-update.status';
const services = getHostServices();
const toast = services.toast;
const hostT = services.locale.hostT;

let client = $derived(providedClient ?? services.selfUpdateClient);

let status = $state<SelfUpdateStatus | null>(null);
let checked = $state<Awaited<ReturnType<SelfUpdateClient['check']>> | null>(
  null,
);

// The last stored catalog that was read, only while a newer mndw changes the level; null before the first read.
let catalog = $state<RepositoryCatalog | null>(null);
let catalogRequest = 0;

let acceptedTarget = $state('');
let acceptedOperation = $state<'update' | 'revert' | ''>('');
let outcome = $state<Outcome>('idle');
let failureCode = $state('');
let loading = $state(false);
let pollTimer: number | null = null;
let pollGeneration = 0;
let remainingPolls = 0;
let destroyed = false;
let awaitingCompletion = false;
let progress = $state<SelfUpdateProgress | null>(null);
let progressSession: OverlaySession<'close'> | null = null;

onMount(() => {
  void loadInitialStatus();
});

onDestroy(() => {
  destroyed = true;

  stopPolling();
  closeProgressModal();
});

/**
 * Reads the copy the device already holds; it does not ask the repository (the effect below does, once per visit). A
 * failed read leaves no error and keeps the last catalog that was read, so a line that was right does not disappear.
 */
async function loadCatalog(): Promise<void> {
  const request = ++catalogRequest;

  try {
    const loaded = await services.mgmtClient.getRepositoryCatalog();

    if (!destroyed && request === catalogRequest) {
      catalog = loaded;
    }
  } catch {
    // Nothing to show: the next read repairs it.
  }
}

function stopPolling(): void {
  pollGeneration += 1;

  if (pollTimer !== null) {
    window.clearTimeout(pollTimer);

    pollTimer = null;
  }
}

function setStatus(next: SelfUpdateStatus): void {
  status = next;

  if (next.state === 'failed') {
    failureCode = next.failureCode ?? 'unknown';
    outcome = 'failure';
    awaitingCompletion = false;

    closeProgressModal();
  } else if (next.state === 'idle' && awaitingCompletion) {
    awaitingCompletion = false;
    outcome = 'idle';

    toast.success(
      hostT('settings.self-update-success', {version: next.version}),
      {
        key: selfUpdateToastKey(acceptedOperation),
      },
    );

    closeProgressModal();
  } else if (next.state === 'in-progress') {
    outcome = 'idle';

    if (progress !== null) {
      progress.phase = 'running';
      progress.targetVersion = next.targetVersion ?? progress.targetVersion;

      if (next.operation !== undefined) {
        progress.operation = next.operation;
      }
    }
  }
}

async function loadInitialStatus(): Promise<void> {
  loading = true;

  try {
    const next = await client.status();

    if (destroyed) {
      return;
    }

    setStatus(next);

    if (next.state === 'in-progress') {
      awaitingCompletion = true;

      startPolling();
    }
  } catch {
    outcome = 'error';
  } finally {
    loading = false;
  }
}

function startPolling(): void {
  stopPolling();

  remainingPolls = Math.max(0, pollAttempts);

  if (remainingPolls === 0) {
    markUnconfirmed();

    return;
  }

  const generation = pollGeneration;

  schedulePoll(generation);
}

function schedulePoll(generation: number): void {
  if (destroyed || generation !== pollGeneration || remainingPolls <= 0) {
    return;
  }

  pollTimer = window.setTimeout(
    () => {
      pollTimer = null;
      void pollStatus(generation);
    },
    pollIntervalMs,
  );
}

function markUnconfirmed(): void {
  stopPolling();

  outcome = 'unconfirmed';

  if (progress !== null) {
    progress.phase = 'unconfirmed';
  }
}

async function pollStatus(generation: number): Promise<void> {
  if (destroyed || generation !== pollGeneration) {
    return;
  }

  remainingPolls -= 1;

  try {
    const next = await client.status();

    if (destroyed || generation !== pollGeneration) {
      return;
    }

    setStatus(next);

    if (next.state === 'in-progress') {
      if (remainingPolls <= 0) {
        markUnconfirmed();
      } else {
        schedulePoll(generation);
      }
    } else {
      stopPolling();
    }
  } catch {
    if (remainingPolls <= 0) {
      markUnconfirmed();

      return;
    }

    schedulePoll(generation);
  }
}

function errorCode(error: unknown): string {
  return error instanceof SelfUpdateError ? error.code : 'UNKNOWN';
}

function selfUpdateToastKey(operation: SelfUpdateOperation | ''): string {
  if (operation === 'update') {
    return SELF_UPDATE_APPLY_TOAST_KEY;
  }
  if (operation === 'revert') {
    return SELF_UPDATE_REVERT_TOAST_KEY;
  }
  return SELF_UPDATE_STATUS_TOAST_KEY;
}

async function requestConfirmation(
  operation: 'update' | 'revert',
  targetVersion: string,
): Promise<boolean> {
  const isUpdate = operation === 'update';
  return confirmHost(
    services.hostOverlay,
    {
      title: hostT(
        isUpdate
          ? 'settings.self-update-confirm-update-title'
          : 'settings.self-update-confirm-revert-title',
      ),
      message: hostT(
        isUpdate
          ? 'settings.self-update-confirm-update'
          : 'settings.self-update-confirm-revert',
        {version: targetVersion},
      ),
      confirmLabel: hostT(
        isUpdate
          ? 'settings.self-update-apply'
          : 'settings.self-update-revert',
      ),
      danger: true,
    },
  );
}

function openProgressModal(operation: 'update' | 'revert'): void {
  const nextProgress: SelfUpdateProgress = {
    operation,
    phase: 'preparing',
    targetVersion: '',
  };
  progress = nextProgress;
  const modalProgress = progress;

  if (modalProgress === null) {
    return;
  }

  const session = openHostModal<'close', {
    progress: SelfUpdateProgress;
    close: (result: 'close') => void;
  }>(
    services.hostOverlay,
    SelfUpdateProgressModal,
    {
      title: hostT('settings.self-update-progress-title'),
      showCloseButton: false,
      closeOnEscape: false,
      props: {progress: modalProgress},
    },
  );

  progressSession = session;

  void session.closed.then(() => {
    if (progressSession === session) {
      progressSession = null;
      progress = null;
    }
  });
}

function closeProgressModal(): void {
  progressSession?.close(undefined, 'api');
}

async function recoverBusy(toastKey: string): Promise<void> {
  try {
    const next = await client.status();

    if (destroyed) {
      return;
    }

    setStatus(next);

    if (next.state === 'in-progress') {
      awaitingCompletion = true;

      startPolling();
    } else {
      outcome = 'idle';

      toast.info(hostT('settings.self-update-busy'), {key: toastKey});
    }
  } catch {
    if (destroyed) {
      return;
    }
    outcome = 'idle';

    toast.info(hostT('settings.self-update-busy'), {key: toastKey});
  }
}

async function handleCheck(): Promise<void> {
  stopPolling();

  awaitingCompletion = false;
  loading = true;
  outcome = 'checking';
  failureCode = '';

  try {
    const result = await client.check();

    if (destroyed) {
      return;
    }

    checked = result;
    outcome = 'idle';
    if (result.updateAvailable) {
      toast.dismissKey(SELF_UPDATE_CHECK_TOAST_KEY);
    } else {
      toast.info(
        hostT('settings.self-update-no-update'),
        {
          key: SELF_UPDATE_CHECK_TOAST_KEY,
        },
      );
    }
  } catch (error) {
    if (destroyed) {
      return;
    }
    checked = null;

    if (errorCode(error) === 'OPKG_BUSY') {
      await recoverBusy(SELF_UPDATE_CHECK_TOAST_KEY);
    } else {
      outcome = 'idle';

      toast.error(
        hostT('settings.self-update-failure-generic'),
        {
          key: SELF_UPDATE_CHECK_TOAST_KEY,
        },
      );
    }
  } finally {
    if (!destroyed) {
      loading = false;
    }
  }
}

async function handleApply(): Promise<void> {
  const currentCheck = checked;

  if (
    currentCheck === null
    || !currentCheck.updateAvailable
    || currentCheck.targetVersion === undefined
  ) {
    return;
  }

  if (!await requestConfirmation('update', currentCheck.targetVersion)) {
    return;
  }

  if (destroyed) {
    return;
  }

  await beginAction('update', () => client.apply());
}

async function handleRevert(): Promise<void> {
  if (rollbackVersion === '') {
    return;
  }

  if (!await requestConfirmation('revert', rollbackVersion)) {
    return;
  }

  if (destroyed) {
    return;
  }

  await beginAction('revert', () => client.revert());
}

function resetActionState(operation: SelfUpdateOperation): void {
  stopPolling();

  checked = null;
  acceptedTarget = '';
  acceptedOperation = operation;
  failureCode = '';
  loading = true;
  outcome = 'preparing';
  awaitingCompletion = false;
}

async function acceptAction(action: SelfUpdateAction): Promise<void> {
  const accepted = await action();

  if (destroyed) {
    return;
  }

  acceptedTarget = accepted.targetVersion;
  acceptedOperation = accepted.operation;

  if (progress !== null) {
    progress.phase = 'running';
    progress.targetVersion = accepted.targetVersion;
  }

  outcome = 'idle';
  awaitingCompletion = true;

  startPolling();
}

async function handleActionError(
  error: unknown,
  operation: SelfUpdateOperation,
): Promise<void> {
  if (destroyed) {
    return;
  }

  const toastKey = selfUpdateToastKey(operation);

  closeProgressModal();

  switch (errorCode(error)) {
    case 'OPKG_BUSY':
      await recoverBusy(toastKey);
      return;
    case 'SELF_UPDATE_NOT_AVAILABLE':
      toast.info(hostT('settings.self-update-no-update'), {key: toastKey});
      break;
    case 'SELF_UPDATE_ROLLBACK_UNAVAILABLE':
      toast.info(
        hostT('settings.self-update-rollback-unavailable'),
        {
          key: toastKey,
        },
      );
      break;
    default:
      toast.error(
        hostT('settings.self-update-failure-generic'),
        {
          key: toastKey,
        },
      );
  }

  failureCode = '';
  outcome = 'idle';
}

async function beginAction(
  operation: SelfUpdateOperation,
  action: SelfUpdateAction,
): Promise<void> {
  resetActionState(operation);
  openProgressModal(operation);

  try {
    await acceptAction(action);
  } catch (error) {
    await handleActionError(error, operation);
  } finally {
    if (!destroyed) {
      loading = false;
    }
  }
}

function failureMessage(code: string): string {
  const keys: Record<string, string> = {
    'update-missing': 'settings.self-update-failure-update-missing',
    'opkg-install-failed': 'settings.self-update-failure-opkg-install-failed',
    'opkg-revert-failed': 'settings.self-update-failure-opkg-revert-failed',
    'rollback-missing': 'settings.self-update-failure-rollback-missing',
    'helper-exited': 'settings.self-update-failure-helper-exited',
    'unexpected-version': 'settings.self-update-failure-unexpected-version',
    'state-corrupt': 'settings.self-update-failure-state-corrupt',
  };
  return hostT(keys[code] ?? 'settings.self-update-failure-generic');
}

const currentVersion = $derived(status?.version ?? '');
const displayedTarget = $derived.by(() => {
  return status?.state === 'in-progress'
    ? acceptedTarget || status.targetVersion || ''
    : checked?.targetVersion || '';
});

const rollbackVersion = $derived.by(() => {
  return checked?.rollbackVersion || status?.rollbackVersion || '';
});

const coverage = $derived.by(() => {
  if (checked === null) {
    return null;
  }

  return pluginsWithoutLevel({
    currentVersion: checked.currentVersion,
    targetVersion: checked.targetVersion,
    updateAvailable: checked.updateAvailable,
    installed: getPluginListSnapshot(),
    catalog,
  });
});

// Read after each update check, and again after each new plugin list: the plugin manager reloads the list when its
// repository check ends. The first time the level changes in a visit to the settings this tab asks the repository
// itself, for the tab "Plugins" may never be opened. A failed request is silent: the stored copy stays.
$effect(() => {
  const result = checked;

  getPluginListRevision();

  if (
    result !== null
    && updateLevelChange(result.currentVersion, result.targetVersion, result.updateAvailable) !== null
  ) {
    void loadCatalog();

    const check = checkRepositoryOncePerVisit(services.mgmtClient);

    if (check !== null) {
      void check.then(() => loadCatalog(), () => undefined);
    }
  }
});

const canApply = $derived(checked?.updateAvailable === true && !loading);
const canRevert = $derived.by(() => {
  return (checked?.rollbackAvailable === true
    || Boolean(status?.rollbackVersion))
    && !loading;
});
</script>

<section
  class="mndw-self-update-settings"
  data-locale={appState.locale}
  aria-label={hostT('settings.self-update-tab')}
>
  <h2>{hostT('settings.self-update-tab')}</h2>
  <p>{hostT('settings.self-update-description')}</p>

  {#if currentVersion}
    <p>{hostT('settings.self-update-current', {version: currentVersion})}</p>
  {/if}
  {#if rollbackVersion}
    <p>{hostT('settings.self-update-rollback', {version: rollbackVersion})}</p>
  {/if}

  {#if outcome === 'checking'}
    <mndw-spinner label={hostT('settings.self-update-checking')}></mndw-spinner>
  {:else if outcome === 'preparing'}
    <mndw-spinner label={hostT('settings.self-update-preparing')}></mndw-spinner>
  {:else if status?.state === 'in-progress' && outcome !== 'unconfirmed'}
    <mndw-spinner
      label={hostT(
        acceptedOperation === 'revert' || status.operation === 'revert'
          ? 'settings.self-update-reverting'
          : 'settings.self-update-updating',
        {version: displayedTarget},
      )}
    ></mndw-spinner>
  {:else if outcome === 'failure'}
    <p role="alert">{failureMessage(failureCode)}</p>
  {:else if outcome === 'unconfirmed' && progress === null}
    <p role="status">{hostT('settings.self-update-unconfirmed')}</p>
  {:else if outcome === 'error'}
    <p role="alert">{hostT('settings.self-update-failure-generic')}</p>
  {/if}

  {#if checked !== null && checked.updateAvailable
      && checked.targetVersion !== undefined}
    <p>
      {
        hostT(
          'settings.self-update-available',
          {
            version: checked.targetVersion,
          },
        )
      }
    </p>
  {/if}

  {#if coverage !== null}
    <p>
      {hostT('settings.self-update-plugins-without-level', {count: coverage.count, level: coverage.level})}
    </p>
  {/if}

  <div class="mndw-self-update-actions">
    <mndw-button
      variant="secondary"
      disabled={loading}
      onclick={() => void handleCheck()}
    >
      {
        outcome === 'checking'
        ? hostT('settings.self-update-checking')
        : hostT('settings.self-update-check')
      }
    </mndw-button>
    <mndw-button
      variant="primary"
      disabled={!canApply}
      onclick={() => void handleApply()}
    >
      {hostT('settings.self-update-apply')}
    </mndw-button>
    <mndw-button
      variant="secondary"
      disabled={!canRevert}
      onclick={() => void handleRevert()}
    >
      {hostT('settings.self-update-revert')}
    </mndw-button>
  </div>
</section>

<style>
.mndw-self-update-settings {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--mndw-space-2);
}

.mndw-self-update-settings h2,
.mndw-self-update-settings p {
  margin: 0;
}

/* Version strings come from the device and the release feed and may have no break opportunity. */
.mndw-self-update-settings p {
  overflow-wrap: anywhere;
}

.mndw-self-update-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--mndw-space-2);
}
</style>
