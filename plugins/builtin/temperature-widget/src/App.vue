<script setup lang="ts">
import {computed, onMounted, onUnmounted, provide, ref, watchEffect} from 'vue';
import type {PluginContext, ProjectedSnapshot, ProjectRange, RefreshLoop} from '@mndw/sdk';
import {historyStatus} from '@mndw/sdk';
import {bindLocale} from '@mndw/sdk/bind-locale';
import {useTileSize, useTranslator} from '@mndw/sdk/vue';
import {vMndwScrollbar} from '@mndw/ui-vue';
import TemperatureLegend from './components/TemperatureLegend.vue';
import TelemetryNote from './components/TelemetryNote.vue';
import {openSettingsDialog} from './services/open-settings-dialog.js';
import {
  chartBands,
  formatLegendValue,
  isOutdated,
  lastKnownValue,
  parseHiddenSeries,
  pointsSpan,
  type SeriesId,
  shownSeries,
  supportedSeries,
  unionValueDomain,
} from './series.js';

const props = defineProps<{ctx: PluginContext}>();
provide('mndw:plugin-i18n', props.ctx.i18n);
const translator = useTranslator(props.ctx.i18n);
const t = (key: string, values?: Record<string, unknown>): string => translator.t(key, values);
const unsubscribeLocale = bindLocale(props.ctx.i18n, () => {
  if (props.ctx.kind === 'widget') {
    props.ctx.tile.setTitle(t('title'));
  }
});

const RANGES: readonly {key: ProjectRange; label: string}[] = [
  {key: '1h', label: 'range-1h'},
  {key: '3h', label: 'range-3h'},
  {key: '1d', label: 'range-1d'},
  {key: '7d', label: 'range-7d'},
  {key: '30d', label: 'range-30d'},
];

// The five-segment strip is about 13.2rem wide in English and Russian, and the widget pads 1rem on each side. Below
// this tile width the strip would run past the tile, so the range becomes a select. The margin keeps a rounding
// step from flipping the control at the edge.
const RANGE_STRIP_MIN_WIDTH_REM = 15.5;
const DEFAULT_ROOT_FONT_PX = 16;
const HIDDEN_SERIES_KEY = 'hidden-series';
// One slot of the daemon's history grid: the legend shows the newest value, so data cannot change faster.
const REFRESH_INTERVAL_MS = 3 * 60_000;

const tileSize = props.ctx.kind === 'widget' ? useTileSize(props.ctx) : null;
const rangeAsSelect = computed(() => {
  const width = tileSize?.value.width;

  if (width === undefined) {
    return false;
  }

  const rootFontPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);

  return width < RANGE_STRIP_MIN_WIDTH_REM * (Number.isFinite(rootFontPx) ? rootFontPx : DEFAULT_ROOT_FONT_PX);
});

const selectedRange = ref<ProjectRange>('1d');
const snapshot = ref<ProjectedSnapshot | null>(null);
const loadedRange = ref<ProjectRange | null>(null);
const lastSuccessAt = ref<number | null>(null);
const refreshAttemptAt = ref(Date.now());
const loading = ref(true);
const error = ref(false);
const refreshFailed = ref(false);
const requestInFlight = ref(false);
const gatheringFromStream = ref<boolean | null>(null);

let refreshLoop: RefreshLoop | null = null;
let gatheringSubscription: {unsubscribe(): void} | null = null;

const activeSnapshot = computed(() => loadedRange.value === selectedRange.value ? snapshot.value : null);
const stale = computed(() => refreshFailed.value && lastSuccessAt.value !== null && activeSnapshot.value !== null);
const lastSuccessTime = computed(() => {
  const updatedAt = lastSuccessAt.value;

  if (updatedAt === null) {
    return '';
  }

  const date = new Date(updatedAt);
  const now = new Date(refreshAttemptAt.value);
  const isToday = date.getFullYear() === now.getFullYear()
    && date.getMonth() === now.getMonth()
    && date.getDate() === now.getDate();
  const timeOptions: Intl.DateTimeFormatOptions = {hour: '2-digit', minute: '2-digit', hourCycle: 'h23'};

  return translator.formatDate(date, isToday
    ? timeOptions
    : {...timeOptions, year: 'numeric', month: 'short', day: 'numeric'});
});
const supported = computed(() => supportedSeries(snapshot.value));
const hiddenSeries = ref<SeriesId[]>([]);
const shown = computed(() => shownSeries(supported.value, hiddenSeries.value));
const gatheringEnabled = computed(() => {
  return gatheringFromStream.value ?? activeSnapshot.value?.gathering.enabled ?? true;
});
const sessionConfigured = computed(() => {
  return activeSnapshot.value?.sessionConfigured ?? snapshot.value?.sessionConfigured ?? true;
});
const hasData = computed(() => shown.value.some(({data}) => data.segments.length > 0));
const sessionRequired = computed(() => {
  return (selectedRange.value === '7d' || selectedRange.value === '30d') && activeSnapshot.value != null && !activeSnapshot.value.sessionConfigured;
});

const timeDomain = computed(() => pointsSpan(shown.value));
const valueDomain = computed(() => unionValueDomain(shown.value));
const bands = computed(() => chartBands(shown.value));
const chartSeries = computed(() => {
  return shown.value.map((item) => ({
    id: item.id,
    label: t(item.labelKey),
    data: item.data.points,
    segments: item.data.segments,
    color: item.color,
  }));
});
const legendItems = computed(() => {
  const clock = snapshot.value?.clock;

  return shown.value.map((item) => ({
    id: item.id,
    label: t(item.labelKey),
    color: item.color,
    value: formatLegendValue(lastKnownValue(item.data)),
    outdated: isOutdated(item.data, clock),
  }));
});

const valueFormatter = (value: number): string => `${value.toFixed(1)}°C`;

const DATED_RANGES: ReadonlySet<ProjectRange> = new Set(['1d', '7d', '30d']);

const pad = (value: number): string => String(value).padStart(2, '0');

// Day-scale ranges span midnight, so the tooltip and axis need the date as well as the time.
const timeFormatter = computed(() => {
  const dated = DATED_RANGES.has(selectedRange.value);

  return (epochMs: number): string => {
    const date = new Date(epochMs);
    const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;

    return dated ? `${pad(date.getDate())}.${pad(date.getMonth() + 1)} ${time}` : `${time}:${pad(date.getSeconds())}`;
  };
});

const lastPointTime = computed(() => {
  const end = timeDomain.value?.end;

  return end === undefined ? null : timeFormatter.value(end);
});
const showTelemetryNote = computed(() => sessionRequired.value || !gatheringEnabled.value);

const stopLoop = (): void => {
  refreshLoop?.stop();
  refreshLoop = null;
};

const startLoop = (range: ProjectRange): void => {
  const preserveCurrentRange = loadedRange.value === range;
  stopLoop();
  if (!preserveCurrentRange) {
    loadedRange.value = null;
    lastSuccessAt.value = null;
    refreshFailed.value = false;
  }
  loading.value = true;
  error.value = false;
  requestInFlight.value = false;
  refreshLoop = props.ctx.timers.createRefreshLoop({
    load: (signal) => {
      requestInFlight.value = true;
      refreshAttemptAt.value = Date.now();

      return props.ctx.telemetry.fetchProjected(range, {signal});
    },
    intervalMs: REFRESH_INTERVAL_MS,
    onSuccess: (result: ProjectedSnapshot) => {
      snapshot.value = result;
      loadedRange.value = range;
      lastSuccessAt.value = Date.now();
      loading.value = false;
      error.value = false;
      refreshFailed.value = false;
      requestInFlight.value = false;
    },
    onError: (err: unknown) => {
      console.error('[temperature-widget] fetch failed', err);
      refreshAttemptAt.value = Date.now();
      loading.value = false;
      error.value = true;
      refreshFailed.value = lastSuccessAt.value !== null;
      requestInFlight.value = false;
    },
  });
  refreshLoop.start();
};

const retry = (): void => {
  if (requestInFlight.value) {
    return;
  }

  loading.value = true;
  refreshLoop?.stop();
  refreshLoop?.start();
};

// Keep this status visible when the chart shows non-current history.
const historyStatusLabel = computed((): string | null => {
  const status = historyStatus(activeSnapshot.value?.clock);

  if (status === 'legacy' || status === 'current' || status === 'empty') {
    return null;
  }

  return t(status === 'catching-up' ? 'history-catching-up' : 'history-historical');
});

const setRange = (range: ProjectRange): void => {
  selectedRange.value = range;
  startLoop(range);
};

const onRangeChange = (event: Event): void => {
  const requestedRange = (event.currentTarget as HTMLElement & {value: string}).value;
  const range = RANGES.find((option) => option.key === requestedRange)?.key;

  if (range !== undefined) {
    setRange(range);
  }
};

let hiddenChanged = false;

const onHiddenChange = (hidden: SeriesId[]): void => {
  hiddenChanged = true;
  hiddenSeries.value = hidden;
  void props.ctx.storage.instance.set(HIDDEN_SERIES_KEY, JSON.stringify(hidden)).catch((caught: unknown) => {
    console.warn('[temperature-widget] could not persist', HIDDEN_SERIES_KEY, caught);
  });
};

const openSettings = (): void => {
  openSettingsDialog(props.ctx, {
    supported: supported.value.map((item) => item.id),
    hidden: hiddenSeries.value,
    onHiddenChange,
    translator,
  });
};

// With a single series the dialog would hold one disabled box and offer nothing.
const canChoose = computed(() => supported.value.length >= 2);

// The translator is reactive, so the action label follows the locale.
watchEffect(() => {
  if (props.ctx.kind === 'widget') {
    props.ctx.tile.setActions(
      canChoose.value ? [{id: 'settings', icon: 'settings', label: t('settings'), onClick: openSettings}] : [],
    );
  }
});

onMounted(() => {
  void props.ctx.storage.instance.get(HIDDEN_SERIES_KEY).then((raw) => {
    if (!hiddenChanged) {
      hiddenSeries.value = parseHiddenSeries(raw);
    }
  }).catch((caught: unknown) => {
    console.warn('[temperature-widget] could not read', HIDDEN_SERIES_KEY, caught);
  });

  let started = false;
  gatheringSubscription = props.ctx.telemetry.gathering$.subscribe((state) => {
    gatheringFromStream.value = state.enabled;

    if (started) {
      startLoop(selectedRange.value);
    }
  });
  startLoop(selectedRange.value);
  started = true;
});

onUnmounted(() => {
  unsubscribeLocale();
  gatheringSubscription?.unsubscribe();
  gatheringSubscription = null;
});
</script>

<template>
  <div class="app">
    <mndw-select
      v-if="rangeAsSelect"
      class="range-select"
      size="sm"
      :label="t('history-range')"
      :value.prop="selectedRange"
      @change="onRangeChange"
    >
      <mndw-option v-for="range in RANGES" :key="range.key" :value="range.key">{{ t(range.label) }}</mndw-option>
    </mndw-select>
    <div v-else v-mndw-scrollbar class="range-scroll">
      <mndw-segmented size="sm" :label="t('history-range')" :value.prop="selectedRange" @change="onRangeChange">
        <mndw-segment v-for="range in RANGES" :key="range.key" :value="range.key">
          {{ t(range.label) }}
        </mndw-segment>
      </mndw-segmented>
    </div>
    <mndw-status-notice v-if="stale" class="app__stale" tone="warning">
      {{ t('stale.message', {time: lastSuccessTime}) }}
      <mndw-button
        slot="actions"
        class="app__stale-retry"
        size="sm"
        variant="ghost"
        :disabled="requestInFlight"
        :aria-busy="requestInFlight ? 'true' : null"
        @click="retry"
      >{{ t('stale.retry') }}</mndw-button>
    </mndw-status-notice>
    <TelemetryNote
      v-if="showTelemetryNote"
      :session-configured="sessionConfigured"
      :last-point-time="lastPointTime"
      :navigation="props.ctx.navigation"
    />
    <span v-if="historyStatusLabel !== null" class="app__history-status" data-testid="history-status">
      {{ historyStatusLabel }}
    </span>
    <template v-if="!sessionRequired">
      <div v-if="loading && !error && supported.length === 0" class="app__message" role="status">
        {{ t('loading') }}
      </div>
      <div v-else-if="error && !activeSnapshot" class="app__error mndw-alert mndw-alert--danger" role="alert">
        <span>{{ t('error') }}</span>
        <mndw-button
          class="app__stale-retry"
          size="sm"
          variant="ghost"
          :disabled="requestInFlight"
          :aria-busy="requestInFlight ? 'true' : null"
          @click="retry"
        >{{ t('stale.retry') }}</mndw-button>
      </div>
      <div v-else-if="!loading && snapshot !== null && supported.length === 0" class="app__message" role="status">
        {{ t('unsupported') }}
      </div>
      <template v-else-if="shown.length > 0">
        <div class="chart-wrapper" :aria-busy="loading">
          <span v-if="loading" class="app__sr-only" role="status">{{ t('loading') }}</span>
          <span v-if="!hasData" class="app__message">{{ t('empty') }}</span>
          <div class="chart-box" :class="{'chart-box--loading': loading}">
            <mndw-line-chart
              :series.prop="chartSeries"
              :bands.prop="bands"
              :domain.prop="timeDomain"
              :valueDomain.prop="valueDomain"
              :value-label="t('title')"
              :valueFormatter.prop="valueFormatter"
              :timeFormatter.prop="timeFormatter"
              :empty-label="t('empty')"
              :aria-label="t('title')"
            />
          </div>
          <TemperatureLegend :items="legendItems" />
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.app {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  padding: 0.5rem 1rem;
  color: var(--mndw-text);
  font: var(--mndw-type-body);
}

.app__history-status {
  font-weight: var(--mndw-weight-normal);
}

.app__message {
  color: var(--mndw-text-subtle);
}

.app__error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--mndw-space-2);
  min-width: 0;
  font: var(--mndw-type-body);
}

.app__stale-retry {
  flex: 0 0 auto;
  font: var(--mndw-type-caption);
}

/* The drawn bar overlays the segments when the range overflows, so the strip reserves its height below them, taken
   out of the margin so nothing moves when the range fits. */
.range-scroll {
  flex: none;
  min-width: 0;
  overflow-x: auto;
  margin-block-end: calc(0.5rem - var(--mndw-scrollbar-gutter, 0px));
  padding-block-end: calc(0.25rem + var(--mndw-scrollbar-gutter, 0px));
}

.range-select {
  flex: none;
  min-width: 0;
  margin-block-end: 0.5rem;
}

.chart-wrapper {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}

/* The chart takes what range strip and legend leave: its box is the flexible part, and the chart is laid over it, so
   the chart's own height can never push the legend out of the tile. The basis is the height a tile of auto height
   (the mobile list) gets; a fixed-height tile shrinks the box down to the floor. */
.chart-box {
  position: relative;
  flex: 1 1 7.5rem;
  min-width: 0;
  min-height: 4rem;
}

mndw-line-chart {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  min-height: 0;
}

.chart-box--loading > mndw-line-chart {
  opacity: 0.55;
}

.app__sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* The chart's frame asks for 7.5rem by itself, which in a short tile would run over the legend. */
mndw-line-chart::part(container),
mndw-line-chart::part(empty) {
  min-height: 0;
}
</style>
