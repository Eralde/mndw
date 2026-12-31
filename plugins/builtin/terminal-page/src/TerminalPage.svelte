<script lang="ts">
import {onMount, tick} from 'svelte';
import type {BackendClient, PluginI18n} from '@mndw/sdk';
import {isBackendMaintenanceClose} from '@mndw/sdk';
import {createTranslator} from '@mndw/sdk/svelte';
import {Terminal} from '@xterm/xterm';
import {FitAddon} from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import {type TerminalInstance, connectToCli, spawnCli} from './cli.service.js';

interface Props {
  backend: BackendClient;
  i18n: PluginI18n;
  signal?: AbortSignal;
}

let {
  backend,
  i18n,
  signal: externalSignal,
}: Props = $props();
// svelte-ignore state_referenced_locally
const translator = createTranslator(i18n);

function t(key: string, values?: Record<string, unknown>): string {
  return $translator.t(key, values);
}

type PageState =
  | 'idle'
  | 'starting'
  | 'connecting'
  | 'connected'
  | 'error'
  | 'disconnected';
const TERMINAL_CONNECT_TIMEOUT_MS = 3000;

let pageState = $state<PageState>('idle');
let errorMessage = $state('');
let errorDetail = $state('');
let errorCode = $state<string | null>(null);
let disconnectReason = $state<'connection-lost' | 'update-ended'>(
  'connection-lost',
);
let consoleChoice = $state<import('./cli.service.js').ConsoleChoice>('router');
let terminalElement = $state<HTMLDivElement | undefined>(undefined);
let terminalInstance: TerminalInstance | null = null;
let activeRun: AbortController | null = null;
let connectionTimeoutId: ReturnType<typeof setTimeout> | undefined;
let disconnectExpected = false;
const terminalErrorCopy: Record<string, string> = {
  TTYD_NOT_INSTALLED: 'error.ttyd-not-installed',
  TTYD_START_FAILED: 'error.ttyd-start-failed',
  TTYD_UNAVAILABLE: 'error.ttyd-unavailable',
  TERMINAL_CONNECT_TIMEOUT: 'error.connect-timeout',
};

function terminalErrorSummary(): string {
  if (errorCode === 'TERMINAL_CONNECT_TIMEOUT') {
    return t(
      terminalErrorCopy.TERMINAL_CONNECT_TIMEOUT,
      {
        seconds: TERMINAL_CONNECT_TIMEOUT_MS / 1000,
      },
    );
  }

  return t(terminalErrorCopy[errorCode ?? ''] ?? 'error.start-failed');
}

function clearConnectionTimeout(): void {
  if (connectionTimeoutId === undefined) {
    return;
  }

  clearTimeout(connectionTimeoutId);

  connectionTimeoutId = undefined;
}

function linkAbort(
  source: AbortSignal | undefined,
  target: AbortController,
): () => void {
  if (!source) {
    return () => {};
  }

  if (source.aborted) {
    target.abort();

    return () => {};
  }

  const onAbort = () => {
    target.abort();
  };

  source.addEventListener('abort', onAbort, {once: true});

  return () => {
    source.removeEventListener('abort', onAbort);
  };
}

// A connected or disconnected page keeps its run. A function reads the state afresh: inside `startTerminal` TypeScript
// narrows it to what that function assigned and does not see the disconnect handler set 'disconnected'.
function keepsActiveRun(): boolean {
  return pageState === 'connected' || pageState === 'disconnected';
}

function disposeTerminal(): void {
  terminalInstance?.dispose();

  terminalInstance = null;
}

async function startTerminal(): Promise<void> {
  activeRun?.abort();
  clearConnectionTimeout();

  disconnectExpected = true;

  disposeTerminal();

  disconnectExpected = false;

  const run = new AbortController();
  const runSignal = run.signal;
  const unlink = linkAbort(externalSignal, run);

  activeRun = run;
  pageState = 'starting';
  errorMessage = '';
  errorDetail = '';
  errorCode = null;
  let connectionTimedOut = false;

  try {
    if (runSignal.aborted) {
      return;
    }

    const spawnResult = await spawnCli(
      backend,
      consoleChoice,
      {
        signal: runSignal,
      },
    );

    if (runSignal.aborted) {
      return;
    }

    if (!spawnResult.success) {
      if (spawnResult.cancelled) {
        return;
      }

      errorCode = spawnResult.errorCode ?? null;
      errorMessage = spawnResult.error || t('error.start-failed');
      errorDetail = spawnResult.detail ?? '';
      pageState = 'error';

      return;
    }

    pageState = 'connecting';
    connectionTimeoutId = setTimeout(
      () => {
        connectionTimeoutId = undefined;
        connectionTimedOut = true;
        errorCode = 'TERMINAL_CONNECT_TIMEOUT';
        errorMessage = '';
        errorDetail = '';
        pageState = 'error';

        run.abort();
        disposeTerminal();
      },
      TERMINAL_CONNECT_TIMEOUT_MS,
    );

    await tick();

    if (runSignal.aborted) {
      return;
    }

    if (!terminalElement) {
      throw new Error('Terminal container is not available');
    }

    terminalInstance = connectToCli(
      backend,
      terminalElement,
      Terminal,
      FitAddon,
      {
        console: consoleChoice,
        signal: runSignal,
        onDisconnect: (event) => {
          if (disconnectExpected || runSignal.aborted) {
            return;
          }

          const wasConnecting = pageState === 'connecting';

          clearConnectionTimeout();

          disconnectReason = isBackendMaintenanceClose(event)
            ? 'update-ended'
            : 'connection-lost';
          errorMessage = disconnectReason === 'update-ended'
            ? t('status.update-ended')
            : t('status.connection-lost');
          errorDetail = '';
          pageState = 'disconnected';

          if (wasConnecting) {
            run.abort();
          }
        },
      },
    );

    await terminalInstance.ready;
    clearConnectionTimeout();

    if (runSignal.aborted) {
      return;
    }

    pageState = 'connected';

    await tick();

    if (runSignal.aborted) {
      return;
    }

    terminalInstance.activate();
    requestAnimationFrame(() => {
      terminalInstance?.fitAddon.fit();
    });
  } catch (error) {
    if (connectionTimedOut) {
      return;
    }

    if (runSignal.aborted) {
      return;
    }

    pageState = 'error';
    errorCode = null;
    errorMessage = error instanceof Error ? error.message : t('error.unknown');
    errorDetail = '';

    console.error('[terminal-page] Failed to start terminal:', error);
  } finally {
    unlink();

    if (activeRun === run && !keepsActiveRun()) {
      activeRun = null;
    }
  }
}

function stopTerminal(): void {
  disconnectExpected = true;

  activeRun?.abort();

  activeRun = null;

  clearConnectionTimeout();
  disposeTerminal();

  pageState = 'idle';
  disconnectExpected = false;
}

function retryTerminal(): void {
  void startTerminal();
}

function selectConsole(choice: import('./cli.service.js').ConsoleChoice): void {
  consoleChoice = choice;
  void startTerminal();
}

onMount(() => {
  return () => {
    disconnectExpected = true;

    activeRun?.abort();

    activeRun = null;

    clearConnectionTimeout();
    disposeTerminal();
  };
});
</script>

<div class="terminal-page">
  <div class="console-choice">
    <mndw-button
      variant={consoleChoice === 'router' ? 'primary' : 'secondary'}
      aria-pressed={consoleChoice === 'router'}
      onclick={() => selectConsole('router')}
    >
      {t('action.router-cli')}
    </mndw-button>
    <mndw-button
      variant={consoleChoice === 'entware' ? 'primary' : 'secondary'}
      aria-pressed={consoleChoice === 'entware'}
      onclick={() => selectConsole('entware')}
    >
      {t('action.entware-shell')}
    </mndw-button>
  </div>
  {#if pageState === 'idle'}
    <div class="screen">
      <p class="console-hint">{t('hint.console-choice')}</p>
    </div>
  {:else if pageState === 'starting'}
    <div class="screen">
      <div
        class="spinner"
        aria-hidden="true"
      >
      </div>
      <span>{t('status.starting')}</span>
    </div>
  {:else if pageState === 'connecting' || pageState === 'connected'}
    <div class="terminal-wrap">
      <div class="terminal-header">
        <span class="status">{#if pageState === 'connected'}{t('status.connected')}{/if}</span>
        {#if pageState === 'connected'}
          <mndw-button
            variant="secondary"
            onclick={stopTerminal}
          >
            {t('action.disconnect')}
          </mndw-button>
        {/if}
      </div>
      <div
        class="terminal-content"
        class:connecting={pageState === 'connecting'}
      >
        <div
          class="terminal-output"
          bind:this={terminalElement}
          inert={pageState === 'connecting'}
        >
        </div>
        {#if pageState === 'connecting'}
          <div
            class="connection-pending"
            role="status"
          >
            <div
              class="spinner"
              aria-hidden="true"
            >
            </div>
            <span>{t('status.connecting')}</span>
          </div>
        {/if}
      </div>
    </div>
  {:else if pageState === 'error'}
    <div class="screen">
      <div
        class="mndw-alert mndw-alert--danger"
        role="alert"
      >
        {#if errorCode === 'TTYD_NOT_INSTALLED'}
          <span class="terminal-error-detail">{t('error.ttyd-not-installed')}</span>
          <code>opkg install ttyd</code>
        {:else}
          <strong>{terminalErrorSummary()}</strong>
          {#if errorMessage && !terminalErrorCopy[errorCode ?? '']}
            <span class="terminal-error-detail">{errorMessage}</span>
          {/if}
          {#if errorDetail}
            <pre class="terminal-error-log">{errorDetail}</pre>
          {/if}
        {/if}
      </div>
      <mndw-button
        variant="secondary"
        onclick={retryTerminal}
      >
        {t('action.retry')}
      </mndw-button>
    </div>
  {:else}
    <div class="screen">
      <div
        class="mndw-alert mndw-alert--danger"
        role="alert"
      >
        {
          disconnectReason === 'update-ended'
          ? t('status.update-ended')
          : t('status.connection-lost')
        }
      </div>
      <mndw-button
        variant="secondary"
        onclick={retryTerminal}
      >
        {t('action.reconnect')}
      </mndw-button>
    </div>
  {/if}
</div>

<style>
.terminal-page {
  /* The terminal surface stays dark in every theme, so its colors are fixed here instead of coming from theme tokens. */
  --terminal-bg: #13161c;
  --terminal-fg: #ebedf0;
  --terminal-fg-muted: #b9c0c7;
  --terminal-chrome: #1f242d;
  --terminal-border: #2a3039;
  --terminal-accent: #2f81f7;
  --terminal-focus: #338ac5;
  --terminal-success: #7ee787;
  /* The kit focus ring follows the theme; the light-theme ring is unreadable on this fixed dark surface. */
  --mndw-focus-ring: var(--terminal-focus);

  width: 100%;
  height: 100%;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  contain: layout paint;
  color: var(--terminal-fg);
  background: var(--terminal-bg);
  font-family: 'SF Mono', 'Menlo', 'Monaco', monospace;
}

.terminal-page .screen {
  width: 100%;
  flex: 1 1 0%;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  padding: 1rem;
  text-align: center;
}

.terminal-page .mndw-alert--danger {
  display: grid;
  gap: var(--mndw-space-1);
}

.terminal-page .console-hint {
  max-width: 32rem;
  margin: 0;
  font: var(--mndw-type-caption);
  font-family: inherit;
  color: var(--terminal-fg-muted);
}

.terminal-page .terminal-error-detail {
  overflow-wrap: anywhere;
}

.terminal-page .terminal-error-log {
  max-width: 100%;
  margin: 0;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
  font: var(--mndw-type-caption);
  font-family: var(--mndw-font-mono);
}

.terminal-page .console-choice {
  display: flex;
  gap: 0.75rem;
  flex: 0 0 auto;
  padding: 0.5rem 0.625rem;
  background: var(--terminal-chrome);
  border-bottom: 1px solid var(--terminal-border);
}

.terminal-page :global(mndw-button) {
  font: var(--mndw-type-caption);
  font-family: inherit;
}

/* The hidden field that takes the typing has no font size of its own; iOS Safari zooms in when a field with small text
   takes focus. */
.terminal-page :global(.xterm-helper-textarea) {
  /* type-exception: adaptive-metric */
  font-size: 1rem;
}

.terminal-page .terminal-wrap {
  display: flex;
  flex-direction: column;
  flex: 1 1 0%;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  contain: layout paint;
}

.terminal-page .terminal-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0.5rem 0.625rem;
  background: var(--terminal-chrome);
  border-bottom: 1px solid var(--terminal-border);
}

.terminal-page .status {
  font: var(--mndw-type-caption);
  color: var(--terminal-success);
}

.terminal-page .terminal-content {
  position: relative;
  flex: 1 1 0%;
  height: 0;
  min-height: 0;
  padding: 0;
  overflow: hidden;
  overflow-anchor: none;
  contain: layout paint;
  box-sizing: border-box;
}

.terminal-page .terminal-output {
  position: absolute;
  inset: 0;
}

.terminal-page .terminal-content.connecting :global(.xterm) {
  visibility: hidden;
}

.terminal-page .connection-pending {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
}

.terminal-page .terminal-content :global(.xterm) {
  width: 100%;
  height: 100%;
}

.terminal-page .terminal-content :global(.xterm),
.terminal-page .terminal-content :global(.xterm-screen),
.terminal-page .terminal-content :global(.xterm-viewport) {
  height: 100%;
}

/* The terminal stays dark in both themes, so the kit's scrollbar fallback keeps a dark track here. */
.terminal-page .terminal-content :global(.xterm-viewport) {
  --scrollbar-track: var(--terminal-bg);

  overflow-anchor: none;
}

.terminal-page .spinner {
  width: 1.25rem;
  height: 1.25rem;
  border-radius: 624.9375rem;
  border: 2px solid var(--terminal-border);
  border-top-color: var(--terminal-accent);
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
