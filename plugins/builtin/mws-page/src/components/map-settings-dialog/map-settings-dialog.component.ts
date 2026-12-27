import {CUSTOM_ELEMENTS_SCHEMA, Component, EventEmitter, Output, computed, effect, inject, signal} from '@angular/core';
import type {MndwInput, MndwSegmented, MndwSelect, MndwSwitch} from '@mndw/ui';
import {TRANSLATOR} from '../../tokens';
import {
  LOAD_INTERVAL_MINUTES,
  LOAD_THRESHOLD_MAX,
  LOAD_THRESHOLD_MIN,
  type LoadBandMode,
  LoadThresholdsStore,
} from '../../services/load-thresholds.store';
import {RSSI_THRESHOLD_MAX, RSSI_THRESHOLD_MIN, RssiThresholdsStore} from '../../services/rssi-thresholds.store';

function parseRssiThreshold(value: string): number | null {
  const trimmed = value.trim();

  if (trimmed === '') {
    return null;
  }

  const parsed = Number(trimmed);

  return Number.isInteger(parsed) && parsed >= RSSI_THRESHOLD_MIN && parsed <= RSSI_THRESHOLD_MAX ? parsed : null;
}

function parseLoadThreshold(value: string): number | null {
  const trimmed = value.trim();

  if (trimmed === '') {
    return null;
  }

  const parsed = Number(trimmed);

  return Number.isInteger(parsed) && parsed >= LOAD_THRESHOLD_MIN && parsed <= LOAD_THRESHOLD_MAX ? parsed : null;
}

function parseLoadInterval(value: string): number | null {
  const parsed = Number(value);

  return (LOAD_INTERVAL_MINUTES as readonly number[]).includes(parsed) ? parsed : null;
}

/**
 * The map's own settings form. The host overlay owns the shell, focus trap and
 * Escape handling; this component only edits the two stores that drive the map.
 */
@Component({
  selector: 'mws-map-settings-dialog',
  standalone: true,
  templateUrl: './map-settings-dialog.component.html',
  styleUrls: ['./map-settings-dialog.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class MapSettingsDialogComponent {
  private readonly translator = inject(TRANSLATOR);
  private readonly thresholdsStore = inject(RssiThresholdsStore);
  private readonly settingsStore = inject(LoadThresholdsStore);
  private goodEdited = false;
  private fairEdited = false;
  private loadThresholdEdited = false;
  private loadIntervalEdited = false;

  @Output()
  public readonly closeDialogEvent = new EventEmitter<void>();

  protected readonly settings = this.settingsStore.settings;
  protected readonly thresholdMin = RSSI_THRESHOLD_MIN;
  protected readonly thresholdMax = RSSI_THRESHOLD_MAX;
  protected readonly loadThresholdMin = LOAD_THRESHOLD_MIN;
  protected readonly loadThresholdMax = LOAD_THRESHOLD_MAX;
  protected readonly loadIntervals = LOAD_INTERVAL_MINUTES;
  protected readonly goodDraft = signal(String(this.thresholdsStore.thresholds().good));
  protected readonly fairDraft = signal(String(this.thresholdsStore.thresholds().fair));
  protected readonly loadThresholdDraft = signal(String(this.settingsStore.settings().threshold));
  protected readonly loadIntervalDraft = signal(String(this.settingsStore.settings().intervalMinutes));
  protected readonly goodError = computed(() => {
    void this.translator.locale;

    const good = parseRssiThreshold(this.goodDraft());
    const fair = parseRssiThreshold(this.fairDraft());

    if (good === null) {
      return this.t('graph.rssi-invalid');
    }

    return fair !== null && good <= fair ? this.t('graph.rssi-order') : '';
  });
  protected readonly fairError = computed(() => {
    void this.translator.locale;

    return parseRssiThreshold(this.fairDraft()) === null ? this.t('graph.rssi-invalid') : '';
  });
  protected readonly loadThresholdError = computed(() => {
    void this.translator.locale;

    return parseLoadThreshold(this.loadThresholdDraft()) === null ? this.t('graph.load-invalid') : '';
  });

  public constructor() {
    effect(() => {
      const thresholds = this.thresholdsStore.thresholds();

      if (!this.goodEdited) {
        this.goodDraft.set(String(thresholds.good));
      }

      if (!this.fairEdited) {
        this.fairDraft.set(String(thresholds.fair));
      }
    });
    effect(() => {
      const settings = this.settingsStore.settings();

      if (!this.loadThresholdEdited) {
        this.loadThresholdDraft.set(String(settings.threshold));
      }

      if (!this.loadIntervalEdited) {
        this.loadIntervalDraft.set(String(settings.intervalMinutes));
      }
    });
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected onShowSpeedChange(event: Event): void {
    this.settingsStore.setShowSpeed((event.currentTarget as MndwSwitch).checked);
  }

  protected onShowLoadChange(event: Event): void {
    this.settingsStore.setShowLoad((event.currentTarget as MndwSwitch).checked);
  }

  protected onBandModeChange(event: Event): void {
    const bandMode = (event.currentTarget as MndwSegmented).value;

    if (bandMode === 'higher' || bandMode === 'each') {
      this.settingsStore.setBandMode(bandMode as LoadBandMode);
    }
  }

  protected onThresholdInput(field: 'good' | 'fair', event: Event): void {
    const value = (event.currentTarget as MndwInput).value;

    if (field === 'good') {
      this.goodEdited = true;

      this.goodDraft.set(value);
    } else {
      this.fairEdited = true;

      this.fairDraft.set(value);
    }

    this.saveThresholds();
  }

  protected onLoadThresholdInput(event: Event): void {
    this.loadThresholdEdited = true;

    this.loadThresholdDraft.set((event.currentTarget as MndwInput).value);

    const threshold = parseLoadThreshold(this.loadThresholdDraft());

    if (threshold === null) {
      return;
    }

    this.settingsStore.setThresholds({threshold, intervalMinutes: this.settings().intervalMinutes});
  }

  protected onLoadIntervalChange(event: Event): void {
    this.loadIntervalEdited = true;

    this.loadIntervalDraft.set((event.currentTarget as MndwSelect).value);

    const intervalMinutes = parseLoadInterval(this.loadIntervalDraft());

    if (intervalMinutes === null) {
      return;
    }

    this.settingsStore.setThresholds({threshold: this.settings().threshold, intervalMinutes});
  }

  private saveThresholds(): void {
    const good = parseRssiThreshold(this.goodDraft());
    const fair = parseRssiThreshold(this.fairDraft());

    if (good === null || fair === null || good <= fair) {
      return;
    }

    this.thresholdsStore.setThresholds({good, fair});
  }
}
