<script lang="ts">
import {onMount} from 'svelte';
import {InterfaceWriteError, type PluginContext, type RciQuery, type Switchport} from '@mndw/sdk';
import {createInterfaces} from '@mndw/sdk/interfaces';
import {createTranslator} from '@mndw/sdk/svelte';
import {scrollbar} from '@mndw/ui-svelte';
import {
  type InterfaceCollection,
  type InterfaceStat,
  PortEntity,
  interfaceStat,
  portPhy,
  readBatch,
} from '@rci-tools/interfaces';
import PortColumn from './components/PortColumn.svelte';
import {openRenameDialog} from './open-rename-dialog.js';
import {openSettingsDialog} from './open-settings-dialog.js';
import {formatAgo, timeAgo} from './model/ago.js';
import {describePort} from './model/describe-port.js';
import {hasWarning, portWarning} from './model/health.js';
import {type Rates, computeRates} from './model/rates.js';
import {buildRows} from './model/rows.js';
import {DEFAULT_SETTINGS, type WidgetSettings, parseSettings} from './model/settings.js';
import {type LinkInfo, linkFromEntity} from './model/link.js';
import {connectedDevicesQuery} from './rci/connected-devices.js';
import {parseHotspotDevices} from './rci/hotspot.js';

let {context}: {context: PluginContext} = $props();

// svelte-ignore state_referenced_locally
const translator = createTranslator(context.i18n);
// svelte-ignore state_referenced_locally
const inventory = context.device.info.switchports;
// Device inventory describes hardware; firmware component membership decides which ports can be queried.
// svelte-ignore state_referenced_locally
const hasDslComponent = context.device.info.hasComponent('dsl');
// svelte-ignore state_referenced_locally
const tooltipIdPrefix = `ports-tooltip-${context.instanceId}`;
const SETTINGS_KEY = 'line-settings';
const POLL_MS = 5000;
// A little under the poll period: this widget's own last read is about POLL_MS old and is read again on every tick,
// while a read another widget made in the last few seconds is reused.
const MAX_AGE_MS = 4000;
// svelte-ignore state_referenced_locally
const interfaces = createInterfaces(context);

let links = $state<Record<string, LinkInfo>>({});
let counters = $state<Record<string, InterfaceStat>>({});
let rates = $state<Record<string, Rates | null>>({});
let maxSpeeds = $state<Record<string, number>>({});
let descriptions = $state<Record<string, string>>({});
let hotspotDevices = $state<Record<string, string[]>>({});
let settings = $state<WidgetSettings>(DEFAULT_SETTINGS);
let portFocusId = $state<string | null>(null);
let descriptionFocusId = $state<string | null>(null);
let focusedPortId = $state<string | null>(null);
let hoveredPortId = $state<string | null>(null);
let tooltipPortId = $state<string | null>(null);
let stale = $state(false);

const rows = $derived.by(() => buildRows(inventory.layout, inventory.list));
const ports = $derived.by(() => rows.flatMap((row) => row.ports));
const queryablePorts = $derived.by(() => ports.filter((port) => !isUnavailablePort(port)));
const isEmpty = $derived(inventory.list.length === 0);
const positions = $derived.by(() => {
  const list: Array<{port: Switchport; row: number; column: number}> = [];

  rows.forEach((row, rowIndex) => {
    row.ports.forEach((port, column) => {
      list.push({port, row: rowIndex, column});
    });
  });

  return list;
});
const portTooltipCandidate = $derived(focusedPortId ?? hoveredPortId);

let disposed = false;
let polling = false;
let capabilitiesRequested = false;
let hotspotRequest = 0;

function isUnavailablePort(port: Switchport): boolean {
  return port.type === 'dsl' && !hasDslComponent;
}

// The maximum speed only refines the warning, so a failed read is ignored and the read is not repeated: the PHY does
// not change while the widget is open.
function readCapabilities(collection: InterfaceCollection): void {
  const entities = queryablePorts
    .map((port) => collection.get(port.interfaceId))
    .filter((entity): entity is PortEntity => entity instanceof PortEntity);

  if (capabilitiesRequested || entities.length === 0) {
    return;
  }

  capabilitiesRequested = true;

  const batch = readBatch(portPhy, entities);

  void context.device.rci.query(batch.queries)
    .then((replies) => {
      if (disposed) {
        return;
      }

      const results = batch.parse(replies);
      const next = {...maxSpeeds};

      for (const port of queryablePorts) {
        const value = results.get(port.interfaceId)?.value;

        if (value !== null && value !== undefined) {
          next[port.id] = value.maxSpeedMbps;
        }
      }

      maxSpeeds = next;
    })
    .catch(() => undefined);
}

function applyCollection(collection: InterfaceCollection): void {
  const nextLinks: Record<string, LinkInfo> = {};
  const nextDescriptions: Record<string, string> = {};

  for (const port of ports) {
    const entity = collection.get(port.interfaceId);

    if (entity === null) {
      continue;
    }

    const description = entity.description.readConfig().trim();

    if (description !== '') {
      nextDescriptions[port.interfaceId] = description;
    }

    const link = isUnavailablePort(port) ? null : linkFromEntity(entity);

    if (link !== null) {
      nextLinks[port.id] = link;
    }
  }

  links = nextLinks;
  descriptions = nextDescriptions;

  syncTooltip(nextLinks);
  readCapabilities(collection);
}

function loadSettings(): void {
  void context.storage.instance.get(SETTINGS_KEY)
    .then((value) => {
      if (disposed || value === null) {
        return;
      }

      try {
        settings = parseSettings(JSON.parse(value) as unknown);
      } catch {
        settings = DEFAULT_SETTINGS;
      }
    })
    .catch(() => undefined);
}

function updateSettings(next: WidgetSettings): void {
  settings = next;
  void context.storage.instance.set(SETTINGS_KEY, JSON.stringify(next)).catch(
    () => undefined,
  );
}

function openSettings(): void {
  openSettingsDialog(context, settings, $translator, updateSettings);
}

// The device's own text for a refused write, if it gave any.
function deviceMessage(error: InterfaceWriteError): string | null {
  for (const failure of error.errors) {
    for (const rciError of Object.values(failure.errors)) {
      if (rciError.message.trim() !== '') {
        return rciError.message;
      }
    }
  }

  return null;
}

async function saveName(
  port: Switchport,
  value: string | null,
): Promise<string | null> {
  // Taken now, not when the dialog opened: the write is compared with the saved name of this collection.
  const entity = interfaces.collection?.get(port.interfaceId) ?? null;

  if (entity === null) {
    return $translator.t('details.nameFailed');
  }

  try {
    const result = await interfaces.source.apply(
      entity.description.writeConfig(value ?? ''),
      {signal: context.signal},
    );

    if (result.kind === 'unchanged' || disposed) {
      return null;
    }

    context.toast.success($translator.t('details.saved'), {
      key: 'port-name-saved',
    });

    if (result.kind === 'written-not-reread') {
      // The write and the save went through; writing again would change nothing, only a read is missing.
      void interfaces.source.refresh({signal: context.signal}).catch(() => undefined);
    }

    return null;
  } catch (error) {
    return (error instanceof InterfaceWriteError ? deviceMessage(error) : null)
      ?? $translator.t('details.nameFailed');
  }
}

function openRename(port: Switchport): void {
  if (isUnavailablePort(port)) {
    return;
  }

  openRenameDialog(
    context,
    port.label,
    descriptions[port.interfaceId] ?? null,
    $translator,
    (value) => saveName(port, value),
  );
}

function closeTooltip(): void {
  if (tooltipPortId === null) {
    return;
  }

  tooltipPortId = null;
  hotspotDevices = {};
  hotspotRequest += 1;
}

function fetchHotspot(portId: string): void {
  const requestId = ++hotspotRequest;

  void connectedDevicesQuery(context.device.rci)
    .then((query) => context.device.rci.query([query]))
    .then((replies) => {
      if (
        !disposed && tooltipPortId === portId && hotspotRequest === requestId
      ) {
        hotspotDevices = parseHotspotDevices(replies[0]);
      }
    })
    .catch(() => undefined);
}

function showTooltip(portId: string): void {
  if (links[portId]?.status !== 'up' || tooltipPortId === portId) {
    return;
  }

  closeTooltip();
  tooltipPortId = portId;
  fetchHotspot(portId);
}

function syncTooltip(nextLinks: Record<string, LinkInfo>): void {
  const candidate = portTooltipCandidate ?? tooltipPortId;

  if (candidate !== null && nextLinks[candidate]?.status === 'up') {
    showTooltip(candidate);
  } else if (
    tooltipPortId !== null && nextLinks[tooltipPortId]?.status !== 'up'
  ) {
    closeTooltip();
  }
}

async function poll(): Promise<void> {
  if (disposed || polling || queryablePorts.length === 0) {
    return;
  }

  polling = true;

  try {
    const statBatch = inventory.hasPortStats
      ? readBatch(interfaceStat, queryablePorts.map((port) => ({name: port.interfaceId})))
      : null;
    // The probe answer is kept for the session, so only the first read with a tooltip open waits for it.
    const devicesQuery = tooltipPortId === null ? null : await connectedDevicesQuery(context.device.rci);

    if (disposed) {
      return;
    }

    const requests: RciQuery[] = [...(statBatch?.queries ?? [])];
    const hotspotIndex = devicesQuery === null ? null : requests.length;

    if (devicesQuery !== null) {
      requests.push(devicesQuery);
    }

    // Both start in this step, so the host sends them in one request. The link state arrives through the
    // subscription to the collection, not through the result of the refresh.
    const [refreshed, read] = await Promise.allSettled([
      interfaces.source.refresh({maxAgeMs: MAX_AGE_MS, signal: context.signal}),
      requests.length === 0 ? Promise.resolve([]) : context.device.rci.query(requests),
    ]);

    if (disposed) {
      return;
    }

    if (read.status === 'fulfilled') {
      if (statBatch !== null) {
        const results = statBatch.parse(read.value);
        const nextCounters = {...counters};
        const nextRates = {...rates};

        for (const port of queryablePorts) {
          const parsed = results.get(port.interfaceId)?.value ?? null;

          if (parsed !== null) {
            nextRates[port.id] = computeRates(nextCounters[port.id] ?? null, parsed);
            nextCounters[port.id] = parsed;
          }
        }

        counters = nextCounters;
        rates = nextRates;
      }

      if (hotspotIndex !== null && tooltipPortId !== null) {
        hotspotDevices = parseHotspotDevices(read.value[hotspotIndex]);
      }
    }

    stale = refreshed.status === 'rejected' || read.status === 'rejected';
  } finally {
    polling = false;
  }
}

function scrollFocusedElement(element: HTMLElement): void {
  element.scrollIntoView?.({block: 'nearest', inline: 'nearest'});
}

function onPortFocus(port: Switchport, element: HTMLElement): void {
  portFocusId = port.id;
  focusedPortId = port.id;
  scrollFocusedElement(element);
  showTooltip(port.id);
}

function onPortBlur(portId: string): void {
  if (focusedPortId === portId) {
    focusedPortId = null;
  }

  if (hoveredPortId === null) {
    closeTooltip();
  } else {
    showTooltip(hoveredPortId);
  }
}

function onPointerEnter(portId: string): void {
  hoveredPortId = portId;
  showTooltip(portId);
}

function onPointerLeave(portId: string): void {
  if (hoveredPortId === portId) {
    hoveredPortId = null;
  }

  if (focusedPortId === null) {
    closeTooltip();
  } else {
    showTooltip(focusedPortId);
  }
}

function moveFocus(
  event: KeyboardEvent,
  portId: string,
  descriptionRow: boolean,
): void {
  const keys = [
    'ArrowLeft',
    'ArrowRight',
    'ArrowUp',
    'ArrowDown',
    'Home',
    'End',
  ];

  if (!keys.includes(event.key)) {
    return;
  }

  const index = positions.findIndex((position) => position.port.id === portId);

  if (index < 0) {
    return;
  }

  const current = positions[index];
  let targetIndex = index;

  if (event.key === 'Home') {
    targetIndex = 0;
  } else if (event.key === 'End') {
    targetIndex = positions.length - 1;
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
    targetIndex = Math.max(0, index - 1);
  } else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
    targetIndex = Math.min(positions.length - 1, index + 1);
  }

  if (targetIndex === index) {
    return;
  }

  event.preventDefault();
  const target = positions[targetIndex].port;
  const widget = (event.currentTarget as HTMLElement | null)?.closest(
    '[data-ports-widget]',
  );
  const selector = descriptionRow ? '.description' : '.port-trigger';
  const candidates = widget?.querySelectorAll<HTMLElement>(selector) ?? [];

  for (const candidate of candidates) {
    if (
      candidate.closest<HTMLElement>('[data-port-id]')?.dataset.portId
        === target.id
    ) {
      if (descriptionRow) {
        descriptionFocusId = target.id;
      } else {
        portFocusId = target.id;
      }

      candidate.focus();
      scrollFocusedElement(candidate);

      return;
    }
  }
}

onMount(() => {
  if (isEmpty) {
    return;
  }

  const collections = interfaces.collection$.subscribe(applyCollection);

  void poll();
  loadSettings();

  const ticker = context.timers.createTicker();
  const subscription = ticker.tick$.subscribe(() => {
    void poll();
  });

  ticker.start(POLL_MS);

  return () => {
    disposed = true;
    collections.unsubscribe();
    subscription.unsubscribe();
    ticker.stop();
    hotspotRequest += 1;
  };
});
</script>

<div
  class="ports"
  role="group"
  aria-label={$translator.t('title')}
  data-ports-widget=""
>
  {#if !isEmpty}
    <div class="widget-header">
      <button
        type="button"
        class="settings-button"
        aria-label={$translator.t('settings.open')}
        onclick={openSettings}
      >
        <mndw-icon name="settings"></mndw-icon>
      </button>
    </div>
  {/if}
  {#if isEmpty}
    <p
      class="empty"
      role="status"
    >
      {$translator.t('empty')}
    </p>
  {:else}
    <div
      class="rows-scroll"
      {@attach scrollbar()}
    >
      <div
        class="port-grid"
        role="group"
        aria-label={$translator.t('ports')}
        style={`--columns: ${Math.max(...rows.map((row) => row.ports.length), 1)};`}
      >
        {#each rows as row, rowIndex (rowIndex)}
          <div
            class="physical-row"
            data-row={rowIndex}
            style={`--cell-rows: ${settings.rows.length + 1};`}
          >
            {#each row.ports as port, columnIndex (port.id)}
              {@const link = links[port.id] ?? null}
              {@const unavailable = isUnavailablePort(port)}
              {@const maxSpeed = maxSpeeds[port.id] ?? null}
              {@const description = descriptions[port.interfaceId] ?? null}
              {@const warning = hasWarning(portWarning(link, maxSpeed))}
              {@const changed = timeAgo(link?.lastChangeSeconds ?? null)}
              <PortColumn
                {port}
                {unavailable}
                {columnIndex}
                rowKinds={settings.rows}
                status={link?.status ?? 'unknown'}
                {link}
                counters={counters[port.id] ?? null}
                rates={rates[port.id] ?? null}
                {description}
                devices={hotspotDevices[port.label] ?? []}
                showStats={inventory.hasPortStats}
                {warning}
                maxSpeedMbps={maxSpeed}
                name={describePort(
                  port,
                  link,
                  maxSpeed,
                  $translator,
                  description,
                )}
                tooltipOpen={tooltipPortId === port.id}
                tooltipId={`${tooltipIdPrefix}-${port.id}`}
                changedLabel={changed === null ? null : formatAgo(changed, $translator)}
                translator={$translator}
                portTabIndex={port.id === (portFocusId ?? positions[0]?.port.id)
                ? 0
                : -1}
                descriptionTabIndex={port.id === (descriptionFocusId ?? positions[0]?.port.id)
                ? 0
                : -1}
                onportfocus={(element) => onPortFocus(port, element)}
                onportblur={() => onPortBlur(port.id)}
                onportkeydown={(event) => moveFocus(event, port.id, false)}
                onportclick={() => showTooltip(port.id)}
                onpointerenter={() => onPointerEnter(port.id)}
                onpointerleave={() => onPointerLeave(port.id)}
                onrename={() => openRename(port)}
                ondescriptionkeydown={(event) => moveFocus(event, port.id, true)}
              />
            {/each}
          </div>
        {/each}
      </div>
    </div>
    {#if stale}
      <p
        class="stale"
        role="status"
      >
        <mndw-icon name="circle-alert"></mndw-icon>
        {$translator.t('stale')}
      </p>
    {/if}
  {/if}
</div>

<style>
/* The root does not scroll: the rows scroll inside it, and anything else that overflows goes to the tile body, which
   draws the same bar on the tile's edge. */
.ports {
  --ports-gutter: 2rem;

  position: relative;
  display: flex;
  flex-direction: column;
  gap: var(--mndw-space-2);
  height: 100%;
  min-height: 0;
  padding-inline-end: var(--ports-gutter);
  box-sizing: border-box;
  color: var(--mndw-text);
  font-family: var(--mndw-font-sans);
}

.widget-header {
  position: absolute;
  inset-inline-end: 0;
  top: 0;

  /* Above the port columns (0, 2 when focused) and the bar layer (2): an overflowing grid passes under the gear. */
  z-index: 3;
  display: flex;
  height: 1.75rem;
  flex: none;
  justify-content: flex-end;
  border-radius: var(--mndw-radius-sm);
  background: var(--mndw-surface);
}

.settings-button {
  display: inline-flex;
  width: 1.75rem;
  height: 1.75rem;
  align-items: center;
  justify-content: center;
  color: var(--mndw-text-muted);
  background: none;
  border: 0;
  border-radius: var(--mndw-radius-sm);
  cursor: pointer;
}

.settings-button:hover {
  color: var(--mndw-text);
  background: var(--mndw-surface-hover);
}

.settings-button:focus-visible {
  outline: var(--mndw-focus-w) solid var(--mndw-focus-ring);
  outline-offset: 1px;
}

/* The rows run through the settings gutter and the tile body's padding to the tile's edge, so the bar sits there; the
   grid gives that width back, so the ports stay where they were. */
.rows-scroll {
  min-width: 0;
  margin-inline-end: calc(-1 * (var(--ports-gutter) + var(--mndw-tile-inset, 0px)));
  overflow: auto;
}

.port-grid {
  display: inline-grid;
  grid-template-columns: repeat(var(--columns), 1fr);
  gap: var(--mndw-space-3);
  width: max-content;
  padding-inline-end: calc(var(--ports-gutter) + var(--mndw-tile-inset, 0px));
}

.physical-row {
  display: grid;
  grid-column: 1 / -1;
  grid-template-columns: subgrid;
  grid-template-rows: repeat(var(--cell-rows), auto);
}

.empty {
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}

.stale {
  display: flex;
  gap: var(--mndw-space-1);
  align-items: center;
  margin: 0;
  color: var(--mndw-warning);
  font: var(--mndw-type-body);
}
</style>
