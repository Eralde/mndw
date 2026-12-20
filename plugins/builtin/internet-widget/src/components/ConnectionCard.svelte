<script lang="ts">
import {ENTITY_STATUS} from '@rci-tools/interfaces';
import type {Translator} from '@mndw/sdk/svelte';
import type {WanConnection} from '../model/connections.js';
import {entityTypeLabel, statusKey, statusTone} from '../model/labels.js';

interface Props {
  connection: WanConnection;
  translator: Translator;
  now: number;
  readAt: number;
}

let {connection, translator, now, readAt}: Props = $props();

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
</script>

<article
  class="connection-card"
  data-connection-id={connection.id}
>
  <div class="connection-card__heading">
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
  </div>
</article>

<style>
:global(.internet-widget) .connection-card {
  min-width: 0;
  padding-block: var(--mndw-space-2);
}

:global(.internet-widget) .connection-card__heading {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--mndw-space-2);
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

:global(.internet-widget) .connection-card__uptime::before {
  content: '·';
  padding-inline: var(--mndw-space-1);
}

@container (max-width: 22.5rem) {
  :global(.internet-widget) .connection-card__heading {
    grid-template-columns: minmax(0, 1fr);
    align-items: start;
  }

  :global(.internet-widget) .connection-card__status {
    justify-self: start;
  }
}
</style>
