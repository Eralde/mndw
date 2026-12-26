<script lang="ts">
import {onMount} from 'svelte';
import type {PluginContext, RefreshLoop} from '@mndw/sdk';
import {createInterfaces} from '@mndw/sdk/interfaces';
import {createTranslator} from '@mndw/sdk/svelte';
import type {InterfaceStat} from '@rci-tools/interfaces';
import ConnectionCard from './components/ConnectionCard.svelte';
import {openSettingsDialog} from './open-settings-dialog.js';
import {type WanConnection, buildConnections} from './model/connections.js';
import {connectionName} from './model/labels.js';
import {
  CONNECTIONS_KEY,
  type ConnectionViews,
  DEFAULT_SETTINGS,
  NO_VIEWS,
  SETTINGS_KEY,
  type WidgetSettings,
  parseSettings,
  parseStoredViews,
  viewOf,
  withChart,
  withDetails,
} from './model/settings.js';
import {
  type ToggleNotice,
  type ToggleResult,
  confirmToggle as defaultConfirmToggle,
  toggleConnection,
} from './model/toggle.js';
import {type DetailsRead, createDetailsRead} from './rci/details.js';
import type {NameServer} from './rci/name-servers.js';
import type {Route} from './rci/routes.js';
import {
  CLOCK_INTERVAL_MS,
  type ClockSample,
  type InterfaceTraffic,
  type TrafficProblem,
  createTrafficRead,
} from './rci/traffic.js';

interface Props {
  context: PluginContext;
  /** Optional confirmation override; by default the widget uses its overlay. */
  confirmToggle?: (connection: WanConnection, next: boolean) => Promise<boolean>;
}

const POLL_INTERVAL_MS = 3000;
const POLL_MAX_AGE_MS = POLL_INTERVAL_MS - 500;
const UPTIME_TICK_MS = 1000;

let {context, confirmToggle}: Props = $props();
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
let monotonicNow = $state(performance.now());
let snapshotSampledAt = $state(0);
let views = $state<ConnectionViews>(NO_VIEWS);
let viewsLoaded = $state(false);
let settings = $state<WidgetSettings>(DEFAULT_SETTINGS);
let trafficByName = $state<Readonly<Record<string, InterfaceTraffic>>>({});
let problemsByName = $state<Readonly<Record<string, TrafficProblem>>>({});
let statsByName = $state<Readonly<Record<string, InterfaceStat>>>({});
let routes = $state<readonly Route[] | null>(null);
let nameServers = $state<readonly NameServer[] | null>(null);
let clock = $state<ClockSample | null>(null);
let disposed = false;
let viewsTouched = false;
let settingsTouched = false;
let settingsReady: Promise<void> = Promise.resolve();
let clockReadAt = 0;
// What the last started read asked for (`chart:<id>`, `details:<id>`): a block shown for another connection starts a
// read at once.
let requested = new Set<string>();
let loop: RefreshLoop | null = null;

function applyCollection(collection: Parameters<typeof buildConnections>[0]): void {
  connectionList = buildConnections(collection);
  snapshotSampledAt = performance.now();
  firstReadFailed = false;
  stale = false;
  // Not from inside the read that delivers the collection: the host is still answering it.
  void Promise.resolve().then(startReadForNewViews);
}

function chartShown(id: string): boolean {
  return viewsLoaded && viewOf(views, id).chart;
}

function chartTargets(): string[] {
  return (connectionList ?? []).map((connection) => connection.id).filter(chartShown);
}

function detailsShown(id: string): boolean {
  return viewsLoaded && viewOf(views, id).details;
}

function detailTargets(): string[] {
  return (connectionList ?? []).map((connection) => connection.id).filter(detailsShown);
}

function wantedKeys(): string[] {
  return [...chartTargets().map((id) => `chart:${id}`), ...detailTargets().map((id) => `details:${id}`)];
}

/**
 * One tick: the shared snapshot, the traffic of the shown charts and the counters, routes and name servers of the
 * shown details, started in the same step so that the host sends them as one request. A hidden block asks nothing.
 * The device clock joins now and then.
 */
async function load(signal: AbortSignal): Promise<void> {
  const names = chartTargets();
  const detailNames = detailTargets();
  const withClock = names.length > 0 && (clock === null || Date.now() - clockReadAt >= CLOCK_INTERVAL_MS);
  const read = names.length === 0 ? null : createTrafficRead(names, {withClock});
  const detailsRead = detailNames.length === 0 ? null : createDetailsRead(detailNames);
  const queries = [...(read?.queries ?? []), ...(detailsRead?.queries ?? [])];

  requested = new Set(wantedKeys());

  const snapshot = interfaces.source.refresh({maxAgeMs: POLL_MAX_AGE_MS, signal});
  const request = queries.length === 0 ? null : context.device.rci.query(queries, {signal});
  const [snapshotOutcome, requestOutcome] = await Promise.allSettled([snapshot, request]);

  if (disposed || signal.aborted) {
    return;
  }

  if (requestOutcome.status === 'fulfilled') {
    const replies: readonly unknown[] = Array.isArray(requestOutcome.value) ? requestOutcome.value : [];

    if (read !== null) {
      showTraffic(names, replies, read);
    }

    if (detailsRead !== null) {
      showDetails(detailsRead, replies.slice(read?.queries.length ?? 0));
    }
  }

  // A request that did not come back changes nothing on the cards: the last data stays and the loop shows its one
  // "last known state" notice, whichever of the two reads failed.
  if (snapshotOutcome.status === 'rejected') {
    throw snapshotOutcome.reason;
  }

  if (requestOutcome.status === 'rejected') {
    throw requestOutcome.reason;
  }
}

function showDetails(read: DetailsRead, replies: readonly unknown[]): void {
  const result = read.parse(replies);

  statsByName = {...statsByName, ...Object.fromEntries(result.stats)};
  routes = result.routes ?? routes;
  nameServers = result.nameServers ?? nameServers;
}

function showTraffic(
  names: readonly string[],
  replies: readonly unknown[],
  read: ReturnType<typeof createTrafficRead>,
): void {
  const nextTraffic = {...trafficByName};
  const nextProblems = {...problemsByName};
  const result = read.parse(replies);

  for (const name of names) {
    const problem = result.problems.get(name);
    const value = result.traffic.get(name);

    if (value !== undefined) {
      nextTraffic[name] = value;
      delete nextProblems[name];
    } else if (problem !== undefined) {
      nextProblems[name] = problem;
    }
  }

  if (result.clock !== null) {
    clock = result.clock;
    clockReadAt = Date.now();
  }

  trafficByName = nextTraffic;
  problemsByName = nextProblems;
}

function startReadForNewViews(): void {
  if (disposed || loop === null || wantedKeys().every((key) => requested.has(key))) {
    return;
  }

  // A new run now, with the new set of blocks, instead of the next tick: a block should not wait three seconds.
  loop.stop();
  loop.start();
}

function saveViews(next: ConnectionViews): void {
  viewsTouched = true;
  views = next;

  void context.storage.instance.set(CONNECTIONS_KEY, JSON.stringify(views)).catch(() => undefined);
}

function updateSettings(next: WidgetSettings): void {
  settingsTouched = true;
  settings = next;

  void context.storage.instance.set(SETTINGS_KEY, JSON.stringify(next)).catch(() => undefined);
}

function loadSettings(): Promise<void> {
  return context.storage.instance.get(SETTINGS_KEY)
    .then((text) => {
      if (!settingsTouched && text !== null) {
        try {
          settings = parseSettings(JSON.parse(text) as unknown);
        } catch {
          settings = DEFAULT_SETTINGS;
        }
      }
    })
    .catch(() => undefined);
}

function openSettings(): void {
  void settingsReady.then(() => {
    if (!disposed) {
      openSettingsDialog(context, settings, $translator, updateSettings);
    }
  });
}

$effect(() => {
  const currentTranslator = $translator;

  if (context.kind === 'widget') {
    const tile = context.tile;

    tile.setActions([
      {
        id: 'settings',
        icon: 'settings',
        label: currentTranslator.t('settings.open'),
        onClick: openSettings,
      },
      {
        id: 'fit-height',
        icon: 'unfold-vertical',
        label: currentTranslator.t('fit-height'),
        onClick: () => tile.fitHeight(),
      },
    ]);
  }
});

function showChart(connection: WanConnection, next: boolean): void {
  saveViews(withChart(views, connection.id, next));

  if (next) {
    startReadForNewViews();

    return;
  }

  const {[connection.id]: _traffic, ...restTraffic} = trafficByName;
  const {[connection.id]: _problem, ...restProblems} = problemsByName;

  trafficByName = restTraffic;
  problemsByName = restProblems;
}

function showConnectionDetails(connection: WanConnection, next: boolean): void {
  saveViews(withDetails(views, connection.id, next));

  if (next) {
    startReadForNewViews();

    return;
  }

  const {[connection.id]: _stat, ...restStats} = statsByName;

  statsByName = restStats;

  // The routes and the name servers are read for the shown blocks only: with none shown they are dropped.
  if (detailTargets().length === 0) {
    routes = null;
    nameServers = null;
  }
}

function loadViews(): Promise<void> {
  return context.storage.instance.get(CONNECTIONS_KEY)
    .then((text) => {
      if (!viewsTouched) {
        views = parseStoredViews(text);
      }
    })
    .catch(() => undefined)
    .then(() => {
      viewsLoaded = true;
    });
}

// A read on request (the retry button): it does not wait for the next tick.
async function readNow(): Promise<void> {
  if (disposed || refreshing) {
    return;
  }

  refreshing = true;

  try {
    await interfaces.source.refresh({signal: context.signal});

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
    const result = await toggleConnection(
      connection,
      next,
      {
        // Taken from the collection of this moment, never from the one the card was rendered with.
        currentEntity: (id) => interfaces.collection?.get(id) ?? null,
        apply: (queries) => interfaces.source.apply(queries, {signal: context.signal}),
        confirm: (candidate, wantedState) => {
          if (confirmToggle !== undefined) {
            return confirmToggle(candidate, wantedState);
          }

          const name = connectionName(candidate, (key) => $translator.t(key));

          return defaultConfirmToggle(wantedState, settings, context.overlay, $translator, name);
        },
      },
    );

    if (!disposed) {
      showResult(connection.id, result);
    }
  } finally {
    pendingId = null;
  }
}

function retryRead(): void {
  void readNow();
}

onMount(() => {
  settingsReady = loadSettings();
  const collections = interfaces.collection$.subscribe(applyCollection);
  const ticker = context.timers.createTicker();
  const ticks = ticker.tick$.subscribe(({timestamp}) => {
    monotonicNow = timestamp;
  });
  const refreshLoop = context.timers.createRefreshLoop<void>({
    intervalMs: POLL_INTERVAL_MS,
    load,
    onSuccess: () => {
      firstReadFailed = false;
      stale = false;
    },
    onError: () => {
      if (connectionList === null) {
        firstReadFailed = true;
      } else {
        stale = true;
      }
    },
  });

  ticker.start(UPTIME_TICK_MS);

  // The loop starts once the saved choice of charts is known: a hidden chart must not be read even once.
  void loadViews().then(() => {
    if (!disposed) {
      loop = refreshLoop;

      refreshLoop.start();
    }
  });

  return () => {
    disposed = true;

    collections.unsubscribe();
    ticks.unsubscribe();
    ticker.destroy();
    refreshLoop.stop();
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
          <mndw-spinner
            class="internet-widget__loading"
            label={$translator.t('loading')}
          ></mndw-spinner>
        {/if}
      {:else if connectionList.length === 0}
        <mndw-empty-state
          class="internet-widget__empty"
          compact
          icon="activity"
          heading={$translator.t('empty')}
          heading-level="3"
        ></mndw-empty-state>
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
              monotonicNow={monotonicNow}
              sampledAt={snapshotSampledAt}
              switchesDisabled={pendingId !== null}
              switching={pendingId === connection.id}
              notice={notices[connection.id] ?? null}
              onToggle={switchConnection}
              chartShown={chartShown(connection.id)}
              detailsColumns={settings.detailsColumns}
              traffic={trafficByName[connection.id] ?? null}
              trafficProblem={problemsByName[connection.id] ?? null}
              {clock}
              onToggleChart={showChart}
              detailsShown={detailsShown(connection.id)}
              stat={statsByName[connection.id] ?? null}
              {routes}
              {nameServers}
              onToggleDetails={showConnectionDetails}
            />
          {/each}
        </div>
      {/if}
    </div>
  </mndw-scroll-area>
</section>

<style>
.internet-widget {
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
  padding-inline-end: calc(var(--mndw-space-2) + var(--mndw-scrollbar-gutter, 0px));
}

.internet-widget .internet-widget__connections {
  display: flex;
  flex-direction: column;
}

.internet-widget .internet-widget__divider {
  width: 100%;
  margin-block: var(--mndw-space-1) var(--mndw-space-4);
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
