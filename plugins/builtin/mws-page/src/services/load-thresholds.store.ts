import {Injectable, type Signal, inject, signal} from '@angular/core';
import type {PluginStorage} from '@mndw/sdk';
import type {LoadSettings} from '../domain/mws/airtime-load';
import {SHARED_PLUGIN_STORAGE} from '../tokens';

export const LOAD_THRESHOLDS_KEY = 'mws-load-thresholds';
export const LOAD_THRESHOLD_MIN = 1;
export const LOAD_THRESHOLD_MAX = 99;
export const LOAD_INTERVAL_MINUTES = [1, 2, 3, 5, 10, 15, 30, 60] as const;

export type LoadBandMode = 'higher' | 'each';

/** The map's channel-load settings and what it draws. */
export interface MapSettings extends LoadSettings {
  readonly showSpeed: boolean;
  readonly showLoad: boolean;
  readonly bandMode: LoadBandMode;
}

const STORAGE_VERSION = 3;
const SWITCH_STORAGE_VERSION = 2;
const LEGACY_STORAGE_VERSION = 1;
const DEFAULT_SETTINGS: MapSettings = {
  showSpeed: true,
  showLoad: false,
  threshold: 70,
  intervalMinutes: 3,
  bandMode: 'higher',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function inRange(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= LOAD_THRESHOLD_MIN
    && value <= LOAD_THRESHOLD_MAX;
}

function isInterval(value: unknown): value is (typeof LOAD_INTERVAL_MINUTES)[number] {
  return LOAD_INTERVAL_MINUTES.some((interval) => interval === value);
}

function isLoadSettings(value: unknown): value is LoadSettings {
  return isRecord(value) && inRange(value.threshold) && isInterval(value.intervalMinutes);
}

function isBandMode(value: unknown): value is LoadBandMode {
  return value === 'higher' || value === 'each';
}

function defaults(): MapSettings {
  return {...DEFAULT_SETTINGS};
}

@Injectable()
export class LoadThresholdsStore {
  private readonly storage = inject<PluginStorage>(SHARED_PLUGIN_STORAGE);
  private readonly settingsSignal = signal<MapSettings>(defaults());
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private pending: Partial<MapSettings> | null = null;

  public readonly settings: Signal<MapSettings> = this.settingsSignal.asReadonly();

  public load(): Promise<void> {
    if (this.loadPromise !== null) {
      return this.loadPromise;
    }

    this.loadPromise = this.read().finally(() => {
      this.loadPromise = null;
      this.pending = null;
    });

    return this.loadPromise;
  }

  public setShowSpeed(showSpeed: boolean): void {
    this.update({showSpeed});
  }

  public setShowLoad(showLoad: boolean): void {
    this.update({showLoad});
  }

  public setBandMode(bandMode: LoadBandMode): void {
    if (!isBandMode(bandMode)) {
      return;
    }

    this.update({bandMode});
  }

  public setThresholds(value: LoadSettings): void {
    if (!isLoadSettings(value)) {
      return;
    }

    const current = this.settingsSignal();
    const patch = {
      ...(value.threshold === current.threshold ? {} : {threshold: value.threshold}),
      ...(value.intervalMinutes === current.intervalMinutes ? {} : {intervalMinutes: value.intervalMinutes}),
    };

    if (Object.keys(patch).length === 0) {
      return;
    }

    this.update(patch);
  }

  public flush(): Promise<void> {
    return this.writeChain;
  }

  private update(patch: Partial<MapSettings>): void {
    const next: MapSettings = {...this.settingsSignal(), ...patch};

    this.settingsSignal.set(next);

    if (this.loadPromise !== null) {
      this.pending = this.pending === null ? patch : {...this.pending, ...patch};
    }

    this.writeChain = this.writeChain
      .then(() => this.writePatch(patch))
      .catch(() => undefined);
  }

  private async writePatch(patch: Partial<MapSettings>): Promise<void> {
    const saved = this.parse(await this.storage.get(LOAD_THRESHOLDS_KEY));
    const envelope = JSON.stringify({version: STORAGE_VERSION, settings: {...saved, ...patch}});

    void this.storage.set(LOAD_THRESHOLDS_KEY, envelope).catch(() => undefined);
  }

  private async read(): Promise<void> {
    let raw: string | null;

    try {
      raw = await this.storage.get(LOAD_THRESHOLDS_KEY);
    } catch {
      return;
    }

    const parsed = this.parse(raw);
    const pending = this.pending;

    this.settingsSignal.set(pending === null ? parsed : {...parsed, ...pending});
  }

  private parse(raw: string | null): MapSettings {
    if (raw === null) {
      return defaults();
    }

    try {
      const value: unknown = JSON.parse(raw);

      if (!isRecord(value) || !isRecord(value.settings)) {
        return defaults();
      }

      if (value.version === LEGACY_STORAGE_VERSION) {
        return this.parseLegacy(value.settings);
      }

      if (value.version === SWITCH_STORAGE_VERSION) {
        const settings = this.parseSwitchSettings(value.settings);

        return settings === null ? defaults() : {...settings, bandMode: 'higher'};
      }

      if (value.version !== STORAGE_VERSION) {
        return defaults();
      }

      const settings = this.parseSwitchSettings(value.settings);

      if (settings === null || !isBandMode(value.settings.bandMode)) {
        return defaults();
      }

      return {...settings, bandMode: value.settings.bandMode};
    } catch {
      return defaults();
    }
  }

  private parseSwitchSettings(settings: Record<string, unknown>): Omit<MapSettings, 'bandMode'> | null {
    const {showSpeed, showLoad, threshold, intervalMinutes} = settings;

    if (
      typeof showSpeed !== 'boolean'
      || typeof showLoad !== 'boolean'
      || !inRange(threshold)
      || !isInterval(intervalMinutes)
    ) {
      return null;
    }

    return {showSpeed, showLoad, threshold, intervalMinutes};
  }

  private parseLegacy(settings: Record<string, unknown>): MapSettings {
    const {threshold, intervalMinutes, mode} = settings;

    if (!inRange(threshold) || !isInterval(intervalMinutes) || (mode !== 'signal' && mode !== 'load')) {
      return defaults();
    }

    return {
      showSpeed: true,
      showLoad: mode === 'load',
      threshold,
      intervalMinutes,
      bandMode: 'higher',
    };
  }
}
