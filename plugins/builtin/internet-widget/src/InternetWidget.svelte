<script lang="ts">
import {onMount} from 'svelte';
import type {PluginContext} from '@mndw/sdk';
import {createInterfaces} from '@mndw/sdk/interfaces';
import {createTranslator} from '@mndw/sdk/svelte';
import ConnectionCard from './components/ConnectionCard.svelte';
import {type WanConnection, buildConnections} from './model/connections.js';
import {
  type ToggleNotice,
  type ToggleResult,
  confirmToggle as defaultConfirmToggle,
  toggleConnection,
} from './model/toggle.js';

interface Props {
  context: PluginContext;
  /** Asked before a connection is switched; the default resolves `true` at once. */
  confirmToggle?: (connection: WanConnection, next: boolean) => Promise<boolean>;
}

const POLL_INTERVAL_MS = 5000;
const POLL_MAX_AGE_MS = POLL_INTERVAL_MS - 500;
const UPTIME_TICK_MS = 1000;

let {context, confirmToggle = defaultConfirmToggle}: Props = $props();
// svelte-ignore state_referenced_locally
const translator = createTranslator(context.i18n);
// svelte-ignore state_referenced_locally
const interfaces = createInterfaces(context);

let connectionList = $state<WanConnection[] | null>(null);
let firstReadFailed = $state(false);
let stale = $state(false);
let refreshing = $state(false);
let pendingId = $state<string | null>(null);
let notices = $state<Readonly<Record<string, ToggleNotice>>>({});
let now = $state(Date.now());
let snapshotReadAt = $state(0);
let disposed = false;
let lastRefreshAt = 0;

function applyCollection(collection: Parameters<typeof buildConnections>[0]): void {
  connectionList = buildConnections(collection);
  snapshotReadAt = interfaces.source.replies?.readAt ?? now;
  firstReadFailed = false;
  stale = false;
}

async function refresh(maxAgeMs?: number): Promise<void> {
  if (disposed || refreshing) {
    return;
  }

  refreshing = true;
  lastRefreshAt = Date.now();

  try {
    const options = maxAgeMs === undefined
      ? {signal: context.signal}
      : {maxAgeMs, signal: context.signal};

    await interfaces.source.refresh(options);

    if (!disposed) {
      firstReadFailed = false;
      stale = false;
    }
  } catch {
    if (!disposed) {
      if (connectionList === null) {
        firstReadFailed = true;
      } else {
        stale = true;
      }
    }
  } finally {
    refreshing = false;
  }
}

// A read that bypasses the shared snapshot: the outcome of a write is not known from a cached one.
function readAgain(): void {
  void interfaces.source.refresh({signal: context.signal}).catch(() => undefined);
}

function setNotice(id: string, notice: ToggleNotice | null): void {
  const {[id]: _dropped, ...rest} = notices;

  notices = notice === null ? rest : {...rest, [id]: notice};
}

function showResult(id: string, result: ToggleResult): void {
  switch (result.kind) {
    case 'rejected':
      setNotice(id, {kind: 'rejected', message: result.message});

      return;
    case 'unknown':
      setNotice(id, {kind: 'unknown', message: null});
      readAgain();

      return;
    case 'saved-not-reread':
      context.toast.success($translator.t('toggle.saved'), {key: 'connection-saved'});
      readAgain();

      return;
    case 'gone':
      readAgain();

      return;
    default:
      return;
  }
}

async function switchConnection(connection: WanConnection, next: boolean): Promise<void> {
  if (pendingId !== null || disposed) {
    return;
  }

  pendingId = connection.id;
  setNotice(connection.id, null);

  try {
    const result = await toggleConnection(connection, next, {
      // Taken from the collection of this moment, never from the one the card was rendered with.
      currentEntity: (id) => interfaces.collection?.get(id) ?? null,
      apply: (queries) => interfaces.source.apply(queries, {signal: context.signal}),
      confirm: confirmToggle,
    });

    if (!disposed) {
      showResult(connection.id, result);
    }
  } finally {
    pendingId = null;
  }
}

function retryRead(): void {
  void refresh();
}

onMount(() => {
  const collections = interfaces.collection$.subscribe(applyCollection);
  const ticker = context.timers.createTicker();
  const ticks = ticker.tick$.subscribe(() => {
    const wallTime = Date.now();

    now = wallTime;

    if (wallTime - lastRefreshAt >= POLL_INTERVAL_MS) {
      void refresh(POLL_MAX_AGE_MS);
    }
  });

  ticker.start(UPTIME_TICK_MS);
  void refresh();

  return () => {
    disposed = true;
    collections.unsubscribe();
    ticks.unsubscribe();
    ticker.destroy();
  };
});
</script>

<section
  class="internet-widget"
  aria-label={$translator.t('title')}
>
  <mndw-scroll-area class="internet-widget__scroll">
    <div class="internet-widget__content">
      {#if stale}
        <mndw-status-notice
          class="internet-widget__stale"
          tone="warning"
        >
          {$translator.t('stale')}
        </mndw-status-notice>
      {/if}

      {#if connectionList === null}
        {#if firstReadFailed}
          <div
            class="internet-widget__error mndw-alert mndw-alert--danger"
            role="alert"
          >
            <p>{$translator.t('read-failed')}</p>
            <mndw-button
              class="internet-widget__retry"
              disabled={refreshing}
              aria-busy={refreshing ? 'true' : null}
              onclick={retryRead}
            >
              {$translator.t('retry')}
            </mndw-button>
          </div>
        {:else}
          <p
            class="internet-widget__loading"
            role="status"
          >
            <span
              class="mndw-spinner"
              aria-hidden="true"
            ></span>
            {$translator.t('loading')}
          </p>
        {/if}
      {:else if connectionList.length === 0}
        <p
          class="internet-widget__empty mndw-empty"
          role="status"
        >
          {$translator.t('empty')}
        </p>
      {:else}
        <div class="internet-widget__connections">
          {#each connectionList as connection, index (connection.id)}
            {#if index > 0}
              <hr
                class="internet-widget__divider"
                aria-hidden="true"
              />
            {/if}
            <ConnectionCard
              {connection}
              translator={$translator}
              now={now}
              readAt={snapshotReadAt}
              switchesDisabled={pendingId !== null}
              switching={pendingId === connection.id}
              notice={notices[connection.id] ?? null}
              onToggle={switchConnection}
            />
          {/each}
        </div>
      {/if}
    </div>
  </mndw-scroll-area>
</section>

<style>
.internet-widget {
  container-type: inline-size;
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.internet-widget .internet-widget__scroll {
  flex: 1;
  min-width: 0;
  min-height: 0;
}

.internet-widget .internet-widget__content {
  display: flex;
  flex-direction: column;
  gap: var(--mndw-space-2);
  padding: var(--mndw-space-2);
}

.internet-widget .internet-widget__connections {
  display: flex;
  flex-direction: column;
}

.internet-widget .internet-widget__divider {
  width: 100%;
  margin: 0;
  border: 0;
  border-block-start: var(--mndw-border-w) solid var(--mndw-border);
}

.internet-widget .internet-widget__error {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--mndw-space-2);
}

.internet-widget .internet-widget__error p,
.internet-widget .internet-widget__loading,
.internet-widget .internet-widget__empty {
  margin: 0;
}

.internet-widget .internet-widget__loading {
  display: flex;
  align-items: center;
  gap: var(--mndw-space-2);
}

.internet-widget .internet-widget__stale {
  display: block;
}
</style>
