<script lang="ts">
import {scrollbar} from '@mndw/ui-svelte';
import {appState} from '../state/app.svelte.js';
import {hostT} from '../services/host-i18n.svelte.js';
import {getHostServices} from '../host-services-context.js';
import ItemIcon from '../components/item-icon/ItemIcon.svelte';
import {pluginIconSource} from '../runtime/plugin-icons.js';
import {getPluginManifestPresentation} from '../services/plugin-catalog.service.js';

interface Props {
  onAddWidget: (pluginName: string) => void;
  close: (result: undefined) => void;
}

let {onAddWidget, close}: Props = $props();
const registry = getHostServices().registry;

// Copy before sorting so registry ordering is never mutated. Labels and descriptions
// resolve from the startup catalog before a widget has mounted.
let availableWidgets = $derived.by(() => {
  const locale = appState.locale;

  return registry.getWidgets().map((widget) => ({
    widget,
    ...getPluginManifestPresentation(widget.entry, widget.catalog, locale),
  })).sort((a, b) =>
    a.label.localeCompare(b.label)
    || a.widget.entry.name.localeCompare(b.widget.entry.name)
  );
});

function addWidget(pluginName: string): void {
  onAddWidget(pluginName);
  close(undefined);
}

function getWidgetAccessibleName(label: string, description: string | undefined): string {
  return [label, description]
    .filter((part): part is string => part !== undefined && part !== '')
    .join(' ');
}
</script>

<div
  class="mndw-floating-panel"
  {@attach scrollbar({overscroll: 'contain'})}
>
  {#if availableWidgets.length === 0}
    <mndw-empty-state
      compact
      icon="layout-dashboard"
      heading={hostT('dashboard.no-widgets')}
      text={hostT('dashboard.empty-no-plugins')}
    ></mndw-empty-state>
  {:else}
    {#each availableWidgets as item (item.widget.entry.name)}
      {@const widget = item.widget}
      <mndw-button
        variant="secondary"
        aria-label={getWidgetAccessibleName(item.label, item.description)}
        onclick={() => addWidget(widget.entry.name)}
      >
        <span class="mndw-floating-panel__label">
          <ItemIcon
            id="plugin:{widget.entry.name}"
            source={pluginIconSource(widget.entry)}
          />
          {item.label}
        </span>
        {#if item.description}
          <span class="mndw-floating-panel__description">{item.description}</span>
        {/if}
      </mndw-button>
    {/each}
  {/if}
</div>
