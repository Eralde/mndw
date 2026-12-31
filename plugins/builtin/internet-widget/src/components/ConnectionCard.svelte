<script lang="ts">
import {untrack} from 'svelte';
import {ENTITY_STATUS, type InterfaceStat} from '@rci-tools/interfaces';
import type {Translator} from '@mndw/sdk/svelte';
import type {MndwBeforeChangeEvent} from '@mndw/ui';
import {buildDetails} from '../details/index.js';
import type {WanConnection} from '../model/connections.js';
import type {DetailsColumns} from '../model/settings.js';
import {connectionName, entityTypeLabel, statusKey, statusTone} from '../model/labels.js';
import type {ToggleNotice} from '../model/toggle.js';
import type {NameServer} from '../rci/name-servers.js';
import type {Route} from '../rci/routes.js';
import type {ClockSample, InterfaceTraffic, TrafficProblem} from '../rci/traffic.js';
import ConnectionChart from './ConnectionChart.svelte';
import DetailsGrid from './DetailsGrid.svelte';

interface Props {
  connection: WanConnection;
  translator: Translator;
  monotonicNow: number;
  sampledAt: number;
  /** Every switch of the widget is disabled while one write runs. */
  switchesDisabled: boolean;
  /** This card's write is the one running. */
  switching: boolean;
  notice: ToggleNotice | null;
  onToggle: (connection: WanConnection, next: boolean) => void;
  chartShown: boolean;
  traffic: InterfaceTraffic | null;
  trafficProblem: TrafficProblem | null;
  clock: ClockSample | null;
  onToggleChart: (connection: WanConnection, next: boolean) => void;
  detailsShown: boolean;
  detailsColumns: DetailsColumns;
  stat: InterfaceStat | null;
  routes: readonly Route[] | null;
  nameServers: readonly NameServer[] | null;
  onToggleDetails: (connection: WanConnection, next: boolean) => void;
}

let {
  connection,
  translator,
  monotonicNow,
  sampledAt,
  switchesDisabled,
  switching,
  notice,
  onToggle,
  chartShown,
  traffic,
  trafficProblem,
  clock,
  onToggleChart,
  detailsShown,
  detailsColumns,
  stat,
  routes,
  nameServers,
  onToggleDetails,
}: Props = $props();

const status = $derived(connection.root.getStatus(true));
const connected = $derived(
  status.status === ENTITY_STATUS.CONNECTED || status.status === ENTITY_STATUS.CONNECTED_TO_IPV6,
);
const tone = $derived(statusTone(status.type));
const badgeClass = $derived(
  tone === 'success' ? 'mndw-badge--success' : tone === 'danger' ? 'mndw-badge--danger' : '',
);
const name = $derived(connectionName(connection, translator.t));
const type = $derived(entityTypeLabel(connection.root, translator.t));
const enabled = $derived(connection.root.up.readConfig());
const noticeText = $derived.by(() => {
  if (notice === null) {
    return null;
  }

  return notice.kind === 'rejected'
    ? (notice.message ?? translator.t('toggle.rejected'))
    : translator.t('toggle.unknown');
});
// Read only while the block is shown: a hidden block builds nothing.
const detailRows = $derived.by(() => {
  if (!detailsShown) {
    return [];
  }

  return buildDetails({conn: connection, stat, routes, nameServers, format: translator});
});
const statusText = $derived(translator.t(statusKey(status.status)));
interface UptimeAnchor {
  deviceSeconds: number;
  monotonicAt: number;
}

let uptimeAnchor = $state<UptimeAnchor | null>(null);
let wasConnected = false;

$effect(() => {
  const isConnected = connected;
  const deviceSeconds = connection.root.getCurrentUptime();
  const sampleTime = sampledAt;

  if (!isConnected || deviceSeconds === null || !Number.isFinite(sampleTime)) {
    wasConnected = false;
    uptimeAnchor = null;

    return;
  }

  const anchor = untrack(() => uptimeAnchor);

  if (!wasConnected || anchor === null) {
    uptimeAnchor = {deviceSeconds, monotonicAt: sampleTime};
    wasConnected = true;

    return;
  }

  const predicted = anchor.deviceSeconds + Math.max(0, Math.floor((sampleTime - anchor.monotonicAt) / 1000));

  if (Math.abs(deviceSeconds - predicted) > 1) {
    uptimeAnchor = {deviceSeconds, monotonicAt: sampleTime};
  }

  wasConnected = true;
});

const uptimeSeconds = $derived.by(() => {
  if (!connected || uptimeAnchor === null) {
    return null;
  }

  const seconds = uptimeAnchor.deviceSeconds
    + Math.max(0, Math.floor((monotonicNow - uptimeAnchor.monotonicAt) / 1000));

  return seconds > 0 ? seconds : null;
});
const uptimeText = $derived(
  uptimeSeconds === null ? null : translator.formatDuration(uptimeSeconds, {style: 'short'}),
);

// The switch never moves by itself: it follows the saved configuration once the device has answered.
function beforeChange(event: Event): void {
  event.preventDefault();
  onToggle(connection, (event as MndwBeforeChangeEvent).checked);
}

function toggleChart(): void {
  onToggleChart(connection, !chartShown);
}

function toggleDetails(): void {
  onToggleDetails(connection, !detailsShown);
}
</script>

<article
  class="connection-card"
  data-connection-id={connection.id}
>
  <div class="connection-card__heading">
    <span class="connection-card__switch">
      <mndw-switch
        checked={enabled}
        disabled={switchesDisabled}
        aria-busy={switching ? 'true' : null}
        aria-label={translator.t('toggle.aria', {name})}
        onmndwbeforechange={beforeChange}
      ></mndw-switch>
      {#if switching}
        <mndw-spinner
          class="connection-card__spinner"
          aria-hidden="true"
        ></mndw-spinner>
      {/if}
    </span>
    <div class="connection-card__identity">
      <h3 class="connection-card__name mndw-type-heading-3">{name}</h3>
      <p class="connection-card__type mndw-type-caption">{type}</p>
    </div>
    <span class="connection-card__status mndw-badge {badgeClass}">
      <span>{statusText}</span>
      {#if uptimeText !== null}
        <span class="connection-card__uptime">{uptimeText}</span>
      {/if}
    </span>
    <span class="connection-card__actions">
      <mndw-button
        class="connection-card__chart-toggle"
        variant="raised"
        aria-pressed={chartShown ? 'true' : 'false'}
        aria-label={translator.t('chart.toggle', {name})}
        title={translator.t('chart.toggle', {name})}
        onclick={toggleChart}
      >
        <mndw-icon name="activity"></mndw-icon>
      </mndw-button>
      <mndw-button
        class="connection-card__details-toggle"
        variant="raised"
        aria-pressed={detailsShown ? 'true' : 'false'}
        aria-label={translator.t('details.toggle', {name})}
        title={translator.t('details.toggle', {name})}
        onclick={toggleDetails}
      >
        <mndw-icon name="info"></mndw-icon>
      </mndw-button>
    </span>
  </div>
  {#if noticeText !== null}
    <mndw-status-notice
      class="connection-card__notice"
      tone={notice?.kind === 'rejected' ? 'error' : 'warning'}
    >
      {noticeText}
    </mndw-status-notice>
  {/if}
  {#if chartShown}
    <div class="connection-card__chart">
      <ConnectionChart
        {name}
        {translator}
        {traffic}
        {clock}
        problem={trafficProblem}
      />
    </div>
  {/if}
  {#if detailsShown}
    <div class="connection-card__details">
      <DetailsGrid
        {name}
        {translator}
        rows={detailRows}
        columns={detailsColumns}
      />
    </div>
  {/if}
</article>

<style>
:global(.internet-widget) .connection-card {
  min-width: 0;
  padding-block: var(--mndw-space-2);
}

:global(.internet-widget) .connection-card__heading {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  /* The first track matches the name line; controls stay there as the identity grows into a second track. */
  grid-template-rows: var(--mndw-type-heading-3-line-height) auto;
  align-items: center;
  column-gap: var(--mndw-space-2);
  row-gap: 0;
}

:global(.internet-widget) .connection-card__switch {
  position: relative;
  display: inline-flex;
  align-items: center;
}

:global(.internet-widget) .connection-card__spinner {
  position: absolute;
  inset: 0;
  margin: auto;
  pointer-events: none;
}

:global(.internet-widget) .connection-card__spinner::part(label) {
  display: none;
}

:global(.internet-widget) .connection-card__notice {
  display: block;
  margin-block-start: var(--mndw-space-1);
}

:global(.internet-widget) .connection-card__identity {
  min-width: 0;
  grid-column: 2;
  grid-row: 1 / span 2;

  /* The status stands on the baseline of the name, not on the middle of its line. */
  align-self: baseline;
}

:global(.internet-widget) .connection-card__name {
  margin: 0;
  overflow-wrap: anywhere;
}

:global(.internet-widget) .connection-card__type {
  margin: var(--mndw-space-1) 0 0;
  color: var(--mndw-text-muted);
}

:global(.internet-widget) .connection-card__status {
  justify-self: end;
  align-self: baseline;
  white-space: normal;
}

:global(.internet-widget) .connection-card__actions {
  display: inline-flex;
  align-items: center;
  gap: var(--mndw-space-1);
}

:global(.internet-widget) .connection-card__chart {
  margin-block-start: var(--mndw-space-2);
}

:global(.internet-widget) .connection-card__details {
  margin-block-start: var(--mndw-space-3);
}

:global(.internet-widget) .connection-card__uptime::before {
  content: '·';
  padding-inline: var(--mndw-space-1);
}

:global(.internet-widget) .connection-card__uptime {
  font-variant-numeric: tabular-nums;
}

@container mndw-tile (max-width: 22.5rem) {
  :global(.internet-widget) .connection-card__heading {
    grid-template-columns: auto minmax(0, 1fr) auto;
    grid-template-rows: var(--mndw-type-heading-3-line-height) auto auto;
  }

  :global(.internet-widget) .connection-card__identity {
    grid-row: 1 / span 2;
  }

  :global(.internet-widget) .connection-card__status {
    grid-column: 2 / -1;
    grid-row: 3;
    justify-self: start;
    margin-block-start: var(--mndw-space-2);
  }
}
</style>
