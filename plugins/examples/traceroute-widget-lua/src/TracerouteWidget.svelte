<script lang="ts">
import {onMount} from 'svelte';
import type {WidgetPluginContext} from '@mndw/sdk';
import {createTranslator} from '@mndw/sdk/svelte';
import type {MndwInput} from '@mndw/ui';
import HopList from './components/HopList.svelte';
import {formatSeconds} from './model/format.js';
import type {ErrorCode, ServerMessage} from './model/trace.js';
import {applyDisconnect, applyLast, applyMessage, initialTraceState} from './model/trace-state.js';
import {TraceClient} from './services/trace-client.js';

const ERROR_KEYS: Readonly<Record<ErrorCode, string>> = {
  INVALID_INPUT: 'error.invalidInput',
  BUSY: 'error.busy',
  MISSING_TOOL: 'error.missingTool',
};

let {context}: {context: WidgetPluginContext} = $props();
// svelte-ignore state_referenced_locally
const translator = createTranslator(context.i18n);
// svelte-ignore state_referenced_locally
const client = new TraceClient(context.backend);
let state = $state(initialTraceState());
let hostValue = $state('');
// Set from the Start click until the backend answers it, so a socket that closes in between is not silent.
let startPending = false;
const trimmedHost = $derived(hostValue.trim());
const running = $derived(state.phase === 'running');
const statusText = $derived.by(() => {
  const t = (key: string, values?: Record<string, unknown>): string => $translator.t(key, values);
  const hops = state.hops.length;

  switch (state.phase) {
    case 'idle':
      return '';
    case 'running':
      return t('status.running', {seconds: Math.floor(state.elapsedMs / 1000)});
    case 'completed':
      return t('status.completed', {hops, seconds: formatSeconds(state.durationMs ?? 0)});
    case 'stopped':
      return t('status.stopped', {hops});
    case 'timeout':
      return t('status.timeout', {hops});
    case 'failed':
      return t('status.failed', {message: state.message ?? ''});
    case 'disconnected':
      return t('status.disconnected');
    case 'refused':
      return state.errorCode === null ? '' : t(ERROR_KEYS[state.errorCode]);
  }
});

// Keep tile metadata synchronized with locale changes.
$effect(() => {
  context.tile.setTitle($translator.t('title'));
});

function handleMessage(message: ServerMessage): void {
  if (message.type === 'started' || message.type === 'error' || message.type === 'done') {
    startPending = false;
  }

  state = applyMessage(state, message);
}

function handleDisconnect(): void {
  state = applyDisconnect(state, startPending);
  startPending = false;
}

function start(): void {
  if (running || trimmedHost === '') {
    return;
  }

  client.start(trimmedHost);

  // After `start`: a replaced socket's disconnect is reported inside it and must not count against this start.
  startPending = true;
}

function toggle(): void {
  if (running) {
    client.stop();
  } else {
    start();
  }
}

function updateHost(event: Event): void {
  hostValue = (event.currentTarget as MndwInput).value;
}

function startOnEnter(event: KeyboardEvent): void {
  if (event.key === 'Enter') {
    start();
  }
}

onMount(() => {
  const unsubscribe = client.subscribe(handleMessage, handleDisconnect);

  void client.loadLast(context.signal).then((last) => {
    if (context.signal.aborted) {
      return;
    }

    const next = applyLast(state, last);

    if (next !== state && trimmedHost === '') {
      hostValue = next.host;
    }

    state = next;
  });

  return () => {
    unsubscribe();
    client.close();
  };
});
</script>

<section
  class="traceroute-widget"
  aria-label={$translator.t('title')}
>
  <div class="controls">
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <!-- The custom element is the text box: Enter inside it reaches this handler through the shadow root. -->
    <mndw-input
      class="host"
      name="host"
      autocomplete="off"
      aria-label={$translator.t('host.label')}
      placeholder={$translator.t('host.placeholder')}
      value={hostValue}
      disabled={running}
      oninput={updateHost}
      onkeydown={startOnEnter}
    ></mndw-input>
    <mndw-button
      type="button"
      variant={running ? undefined : 'primary'}
      data-testid="action"
      disabled={!running && trimmedHost === ''}
      onclick={toggle}
    >{$translator.t(running ? 'action.stop' : 'action.start')}</mndw-button>
  </div>

  <mndw-scroll-area class="hops-area">
    <HopList
      hops={state.hops}
      unit={$translator.t('unit.ms')}
    />
  </mndw-scroll-area>

  <p
    class="status"
    data-testid="status"
    aria-live="polite"
  >
    {statusText}
  </p>
</section>

<style>
.traceroute-widget {
  display: flex;
  flex-direction: column;
  gap: var(--mndw-space-2);
  min-inline-size: 0;
  block-size: 100%;
  min-block-size: 0;
  color: var(--mndw-text);
}

.traceroute-widget .controls {
  display: flex;
  flex: 0 0 auto;
  gap: var(--mndw-space-2);
  align-items: center;
  min-inline-size: 0;
}

.traceroute-widget .host {
  flex: 1 1 auto;
  min-inline-size: 0;
}

.traceroute-widget .hops-area {
  flex: 1 1 0;
  min-block-size: 0;

  /* The scrollbar is an overlay where it is drawn: leave room for it there only. */
  padding-inline-end: calc(var(--mndw-space-1) + var(--mndw-scrollbar-gutter, 0px));
}

.traceroute-widget .status {
  flex: 0 0 auto;
  min-block-size: 1.25rem;
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-caption);
}
</style>
