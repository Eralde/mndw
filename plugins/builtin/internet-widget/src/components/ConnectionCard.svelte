<script lang="ts">
import {ENTITY_STATUS, type InterfaceStat} from '@rci-tools/interfaces';
import type {Translator} from '@mndw/sdk/svelte';
import type {MndwBeforeChangeEvent} from '@mndw/ui';
import {buildDetails} from '../details/index.js';
import type {WanConnection} from '../model/connections.js';
import {entityTypeLabel, statusKey, statusTone} from '../model/labels.js';
import type {ToggleNotice} from '../model/toggle.js';
import type {NameServer} from '../rci/name-servers.js';
import type {Route} from '../rci/routes.js';
import type {ClockSample, InterfaceTraffic, TrafficProblem} from '../rci/traffic.js';
import type {DetailsColumns} from '../model/settings.js';
import ConnectionChart from './ConnectionChart.svelte';
import DetailsGrid from './DetailsGrid.svelte';

interface Props {
  connection: WanConnection;
  translator: Translator;
  now: number;
  readAt: number;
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
  now,
  readAt,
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
const tone = $derived(statusTone(status.type));
const badgeClass = $derived(
  tone === 'success' ? 'mndw-badge--success' : tone === 'danger' ? 'mndw-badge--danger' : '',
);
const name = $derived.by(() => {
  const savedName = connection.root.description.readConfig().trim();

  return savedName === '' ? entityTypeLabel(connection.root, translator.t) : savedName;
});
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
const uptimeSeconds = $derived.by(() => {
  if (
    status.status !== ENTITY_STATUS.CONNECTED
    && status.status !== ENTITY_STATUS.CONNECTED_TO_IPV6
  ) {
    return null;
  }

  const seconds = connection.root.getUptime() + Math.max(0, Math.floor((now - readAt) / 1000));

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
        <span
          class="connection-card__spinner mndw-spinner"
          aria-hidden="true"
        ></span>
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
        variant="ghost"
        aria-pressed={chartShown ? 'true' : 'false'}
        aria-label={translator.t('chart.toggle', {name})}
        title={translator.t('chart.toggle', {name})}
        onclick={toggleChart}
      >
        <mndw-icon name="activity"></mndw-icon>
      </mndw-button>
      <mndw-button
        class="connection-card__details-toggle"
        variant="ghost"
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
  align-items: center;
  gap: var(--mndw-space-2);
}

:global(.internet-widget) .connection-card__switch {
  display: inline-flex;
  align-items: center;
  gap: var(--mndw-space-1);
}

:global(.internet-widget) .connection-card__notice {
  display: block;
  margin-block-start: var(--mndw-space-1);
}

:global(.internet-widget) .connection-card__identity {
  min-width: 0;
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
  gap: var(--mndw-space-1);
  white-space: normal;
}

:global(.internet-widget) .connection-card__actions {
  display: inline-flex;
  align-items: center;
}

:global(.internet-widget) .connection-card__chart {
  margin-block-start: var(--mndw-space-2);
}

:global(.internet-widget) .connection-card__details {
  margin-block-start: var(--mndw-space-2);
}

:global(.internet-widget) .connection-card__uptime::before {
  content: '·';
  padding-inline: var(--mndw-space-1);
}

@container (max-width: 22.5rem) {
  :global(.internet-widget) .connection-card__heading {
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: start;
  }

  :global(.internet-widget) .connection-card__status {
    grid-column: 2 / -1;
    grid-row: 2;
    justify-self: start;
  }
}
</style>
