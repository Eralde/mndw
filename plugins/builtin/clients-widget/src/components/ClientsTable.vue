<script setup lang="ts">
import {computed} from 'vue';
import type {Translator} from '@mndw/sdk';
import type {MndwRowActivateDetail} from '@mndw/ui';
import type {ClientRecord} from '../services/clients.js';
import {buildColumns} from './columns.js';
import type {NodeNames} from './remembered-link.js';
import type {RssiThresholds} from './rssi.js';

interface Props {
  clients: ClientRecord[];
  columnVisibility: Record<string, boolean>;
  error: string | null;
  loading: boolean;
  /** Names of the mesh nodes, for the node of a remembered connection. */
  nodeNames: NodeNames;
  rssiThresholds: RssiThresholds;
  showOffline: boolean;
  translator: Translator;
  /** MACs with a wake-up request in flight. */
  wakeSending?: readonly string[];
  /** Opens client settings when the host provides the settings API. */
  openClient?: (client: ClientRecord) => void;
}

const HIDEABLE_COLUMNS = ['address', 'connection', 'uptime', 'lastSeen'] as const;

const props = defineProps<Props>();
const emit = defineEmits<{wake: [client: ClientRecord]}>();

const columns = computed(() =>
  buildColumns(
    props.translator,
    props.rssiThresholds,
    props.nodeNames,
    {
      // The getter reads the prop when the cell renders. Reading it here would make every press rebuild the columns.
      isSending: (mac) => props.wakeSending?.includes(mac) ?? false,
      onWake: (client) => emit('wake', client),
    },
    props.openClient === undefined ? undefined : {onOpen: (client) => props.openClient?.(client)},
  )
);

function onRowActivate(event: Event): void {
  const open = props.openClient;

  if (open === undefined) {
    return;
  }

  const {key} = (event as CustomEvent<MndwRowActivateDetail>).detail;
  const client = props.clients.find((candidate) => candidate.mac === key);

  if (client !== undefined) {
    open(client);
  }
}
const hiddenColumns = computed(() =>
  HIDEABLE_COLUMNS.filter((key) => props.columnVisibility[key] === false)
);
const emptyMessage = computed(() =>
  props.showOffline ? props.translator.t('empty.found') : props.translator.t('empty.connected')
);
</script>

<template>
  <p v-if="loading && clients.length === 0" class="clients-table__status" role="status">
    {{ props.translator.t('loading') }}
  </p>
  <div v-else-if="error !== null" class="mndw-alert mndw-alert--danger" role="alert">
    {{ props.translator.t('error') }}: {{ error }}
  </div>
  <p v-else-if="clients.length === 0" class="clients-table__status" role="status">
    {{ emptyMessage }}
  </p>
  <mndw-table
    v-else
    class="clients-table"
    layout="auto"
    min-width="max(36rem, 100%)"
    sticky-header
    tabindex="-1"
    :activateOn.prop="props.openClient === undefined ? 'none' : 'row'"
    :columns.prop="columns"
    :rows.prop="clients"
    :rowKey.prop="'mac'"
    :hiddenColumns.prop="hiddenColumns"
    :columnMenu.prop="false"
    @mndwrowactivate="onRowActivate"
  />
</template>

<style scoped>
.clients-table__status {
  margin: 0;
  color: var(--mndw-text-muted);
  font: var(--mndw-type-body);
}

/* The bordered viewport hugs its rows and scrolls only once they outgrow the widget. A viewport that fills the
   widget leaves an empty strip below the last row whenever the rows are shorter than the widget (the widget height
   is quantized to grid rows, so the leftover is anything up to a row). The host is a column flex box so the
   viewport can shrink below its content height to the host's max-height; `align-self: start` stops the grid from
   stretching the host back to the full track. Capping the height also gives the built-in `sticky-header` a bounded
   viewport to scroll within. The sticky header comes from the `sticky-header` attribute (not ::part), which
   also bumps the pinned header corner to the correct z-index; a manual
   ::part(header-cell){z-index} rule would win over the internal .pinned z-index
   in the parts cascade and mis-stack the top-left corner during scroll. The
   sticky-left name column and its border separator come from the column's
   sticky: 'start'; there is no per-column part, so no box-shadow hook. */
.clients-table {
  display: flex;
  flex-direction: column;
  align-self: start;
  max-height: 100%;
  min-width: 0;
  min-height: 0;
  /* The viewport has its own border below, so the last row's line would sit next to it and read as a double line. */
  --mndw-table-last-row-border: 0;
}

.clients-table::part(viewport) {
  flex: 0 1 auto;
  min-height: 0;
  border: 1px solid var(--mndw-border);
  border-radius: var(--mndw-radius-lg);
}
</style>
