import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  DestroyRef,
  ElementRef,
  type OnDestroy,
  type OnInit,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import type {WidgetTile} from '@mndw/sdk';
import {takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {CommonModule} from '@angular/common';
import {type Observable, Subscription, catchError, exhaustMap, map, of, timeout, timer} from 'rxjs';
import {type MndwSelect, getSpeedUpperLimit} from '@mndw/ui';
import type {RrdTick} from '@mndw/sdk/rrd';
import type {ClockDate, NetworkInterface} from '../types/rci.types';
import {RciService} from '../services/rci.service';
import {PLUGIN_INTERFACES, PLUGIN_STORAGE, TRANSLATOR} from '../tokens';
import type {OpenSettingsFn} from '../open-settings-dialog';
import {getMostRecentRrdTimestamp, toTxRxChartData} from '../utils/chart-data.utils';
import {toInterfaceList} from '../utils/interface-list.utils';
import {DEFAULT_REFRESH_MS, normalizeRefreshMs} from '../utils/refresh.utils';

const STORAGE_KEY = 'tx-rx-rrd-chart-interface';
const STORAGE_REFRESH = 'tx-rx-rrd-chart-refresh';
const DEVICE_TIME_INTERVAL = 30000;
const REQUEST_TIMEOUT_FLOOR_MS = 10000;
// The picker needs which interfaces exist and their saved names, which change rarely: a reply set another widget
// read within the last minute is good enough when the widget opens.
const INTERFACE_LIST_MAX_AGE_MS = 60_000;
// Opening the settings and looking for a vanished interface want a current list, but not a device read per click.
const INTERFACE_RECHECK_MAX_AGE_MS = 10_000;
// The widest Russian speed label plus tick and gap takes up to 85 px left of the plot and the right margin 40 px,
// leaving the 80 px floor at about 205 px chart width in Chromium; keep a reserve for wider platform fonts and
// frame narrower charts to use their full width instead.
const FRAMED_CHART_MAX_WIDTH_PX = 220;

type PollResult<T> = {ok: true; data: T} | {ok: false; error: unknown};

@Component({
  selector: 'tx-rx-app',
  standalone: true,
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.scss'],
  imports: [CommonModule],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class AppComponent implements OnInit, OnDestroy {
  public readonly openSettings = input.required<OpenSettingsFn>();
  public readonly tile = input.required<WidgetTile>();

  private readonly rciService = inject(RciService);
  private readonly storage = inject(PLUGIN_STORAGE);
  private readonly interfaces = inject(PLUGIN_INTERFACES);
  private readonly destroyRef = inject(DestroyRef);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly translator = inject(TRANSLATOR);

  protected readonly interfaceList = signal<NetworkInterface[]>([]);
  protected readonly selectedInterface = signal<string>('');
  protected readonly txData = signal<RrdTick[]>([]);
  protected readonly rxData = signal<RrdTick[]>([]);
  protected readonly clockTime = signal<Date | null>(null);
  protected readonly deviceTimeRrdTimestamp = signal<number | null>(null);
  private readonly interfaceError = signal('');
  private readonly interfaceMissing = signal(false);
  private readonly trafficError = signal('');
  private readonly deviceTimeError = signal('');
  protected readonly storageWarning = signal('');
  protected readonly error = computed(
    () =>
      this.interfaceError()
      || (this.interfaceMissing() ? this.t('error.interface-missing') : '')
      || this.trafficError()
      || this.deviceTimeError(),
  );
  protected readonly loadingInterfaces = signal(true);
  protected readonly refresh = signal(DEFAULT_REFRESH_MS);
  protected readonly awaitingFirstTick = signal(false);
  protected readonly framedChart = signal(false);

  protected readonly chartData = computed(() => {
    return toTxRxChartData(
      this.txData(),
      this.rxData(),
      this.clockTime(),
      this.deviceTimeRrdTimestamp(),
    );
  });
  // A new function per locale: the chart redraws its axis and tooltip only when the formatter reference changes.
  protected readonly valueFormatter = computed(() => {
    void this.translator.locale;

    return (value: number): string => this.translator.formatSpeed(value);
  });
  protected readonly valueDomain = computed(() => {
    const values = this.chartData().series.flatMap((series) => series.data.map((point) => point.value));
    const max = Math.max(...values, 0);

    return {min: 0, max: getSpeedUpperLimit(max)};
  });

  private pollingSub: Subscription | null = null;
  private deviceTimeSub: Subscription | null = null;
  private widthObserver: ResizeObserver | null = null;
  private pollingGeneration = 0;
  private readonly lifetime = new AbortController();
  private recheckingInterface = false;
  private lastRecheckAt = Number.NEGATIVE_INFINITY;
  private openingSettings = false;

  protected readonly activeInterfaceName = computed(() => {
    const found = this.interfaceList().find((i) => i.id === this.selectedInterface());

    return found ? (found.description || found.id) : '';
  });

  public constructor() {
    effect(() => {
      const title = this.activeInterfaceName() || this.t('title');

      this.tile().setTitle(title);
    });

    // The settings button lives in the tile header, only while the chart view (not the interface picker) is up.
    effect(() => {
      const chartView = !this.loadingInterfaces() && this.selectedInterface() !== '';

      this.tile().setActions(
        chartView
          ? [{
            id: 'settings',
            icon: 'settings',
            label: this.t('action.settings'),
            onClick: () => void this.openSettingsDialog(),
          }]
          : [],
      );
    });
  }

  public ngOnInit(): Promise<void> {
    this.observeChartWidth();

    return this.loadInterfaces();
  }

  public ngOnDestroy(): void {
    this.widthObserver?.disconnect();

    this.widthObserver = null;

    this.stopPolling();
    this.lifetime.abort();
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected retryLoad(): void {
    this.interfaceError.set('');
    this.trafficError.set('');
    this.deviceTimeError.set('');
    this.interfaceMissing.set(false);
    void this.loadInterfaces();
  }

  protected async openSettingsDialog(): Promise<void> {
    if (this.openingSettings) { return; }

    this.openingSettings = true;

    try {
      // A list that cannot be read keeps the one the widget already has.
      this.applyInterfaceList(await this.readInterfaceList(INTERFACE_RECHECK_MAX_AGE_MS));
    } catch (ex) {
      if (!this.lifetime.signal.aborted) {
        console.error('[tx-rx-rrd-chart] Failed to refresh interfaces', ex);
      }
    } finally {
      this.openingSettings = false;
    }

    if (this.lifetime.signal.aborted) { return; }

    this.openSettings()({
      title: this.t('action.settings'),
      interfaces: this.interfaceList(),
      selectedInterface: this.selectedInterface(),
      refresh: this.refresh(),
      onInterfaceChange: (interfaceId) => this.onSettingsInterfaceChange(interfaceId),
      onRefreshChange: (refresh) => this.onRefreshChange(refresh),
    });
  }

  protected onInterfaceChange(event: Event): void {
    this.selectInterface((event.currentTarget as MndwSelect).value);
  }

  protected onSettingsInterfaceChange(interfaceId: string): void {
    this.selectInterface(interfaceId);
  }

  private selectInterface(interfaceId: string): void {
    const interfaceChanged = interfaceId !== this.selectedInterface();

    this.selectedInterface.set(interfaceId);
    this.interfaceMissing.set(false);

    if (interfaceChanged) {
      this.resetChartData();
    }

    if (interfaceId) {
      void this.saveSetting(STORAGE_KEY, interfaceId);
      this.startPolling();
    } else {
      void this.saveSetting(STORAGE_KEY, null);
      this.stopPolling();
      this.awaitingFirstTick.set(false);
    }
  }

  protected onRefreshChange(newRefresh: number): void {
    this.refresh.set(newRefresh);
    void this.saveSetting(STORAGE_REFRESH, String(newRefresh));

    if (this.selectedInterface()) {
      this.startPolling();
    }
  }

  private resetChartData(): void {
    this.txData.set([]);
    this.rxData.set([]);
    this.deviceTimeRrdTimestamp.set(null);
    this.trafficError.set('');
    this.awaitingFirstTick.set(this.selectedInterface() !== '');
  }

  private stopPolling(): void {
    this.pollingGeneration += 1;

    if (this.pollingSub) {
      this.pollingSub.unsubscribe();
      this.pollingSub = null;
    }

    if (this.deviceTimeSub) {
      this.deviceTimeSub.unsubscribe();
      this.deviceTimeSub = null;
    }
  }

  private isCurrentPoll(interfaceId: string, generation: number): boolean {
    return this.pollingGeneration === generation && this.selectedInterface() === interfaceId;
  }

  private pollRequest<T>(request: Observable<T>, timeoutMs: number): Observable<PollResult<T>> {
    return request.pipe(
      timeout(timeoutMs),
      map((data) => ({ok: true as const, data})),
      catchError((error: unknown) => of({ok: false as const, error})),
    );
  }

  private startPolling(): void {
    this.stopPolling();

    const interfaceId = this.selectedInterface();

    if (!interfaceId) { return; }

    const generation = this.pollingGeneration;
    const trafficTimeout = Math.max(this.refresh(), REQUEST_TIMEOUT_FLOOR_MS);
    const deviceTimeTimeout = Math.max(DEVICE_TIME_INTERVAL, REQUEST_TIMEOUT_FLOOR_MS);

    if (this.txData().length === 0 && this.rxData().length === 0) {
      this.awaitingFirstTick.set(true);
    }

    this.pollingSub = timer(0, this.refresh()).pipe(
      exhaustMap(() => this.pollRequest(this.rciService.getInterfaceTraffic(interfaceId), trafficTimeout)),
      takeUntilDestroyed(this.destroyRef),
    )
      .subscribe((result) => {
        if (!this.isCurrentPoll(interfaceId, generation)) { return; }

        this.awaitingFirstTick.set(false);

        if (!result.ok) {
          this.trafficError.set(this.t('error.load-traffic'));
          console.error('[tx-rx-rrd-chart] Failed to load RRD data', result.error);
          void this.recheckInterface(interfaceId, generation);

          return;
        }

        const {tx, rx} = result.data;
        const mostRecentTimestamp = getMostRecentRrdTimestamp(tx, rx);

        if (this.deviceTimeRrdTimestamp() === null && this.clockTime() !== null && mostRecentTimestamp !== null) {
          this.deviceTimeRrdTimestamp.set(mostRecentTimestamp);
        }

        this.txData.set(tx);
        this.rxData.set(rx);
        this.trafficError.set('');
      });

    this.deviceTimeSub = timer(0, DEVICE_TIME_INTERVAL).pipe(
      exhaustMap(() => this.pollRequest(this.rciService.getDeviceTime(), deviceTimeTimeout)),
      takeUntilDestroyed(this.destroyRef),
    )
      .subscribe((result) => {
        if (!this.isCurrentPoll(interfaceId, generation)) { return; }

        if (!result.ok) {
          this.deviceTimeError.set(this.t('error.load-device-time'));
          console.error('[tx-rx-rrd-chart] Failed to load device time', result.error);

          return;
        }

        this.deviceTimeError.set('');
        this.setDeviceTime(result.data);
      });
  }

  private observeChartWidth(): void {
    const host = this.host.nativeElement;
    const update = (width: number): void => {
      if (width > 0) {
        this.framedChart.set(width < FRAMED_CHART_MAX_WIDTH_PX);
      }
    };

    update(host.getBoundingClientRect().width);

    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    this.widthObserver?.disconnect();

    this.widthObserver = new ResizeObserver((entries) => {
      update(entries[0]?.contentRect.width ?? 0);
    });

    this.widthObserver.observe(host);
  }

  private async loadInterfaces(): Promise<void> {
    let savedInterface: string | null = null;
    let savedRefresh: string | null = null;

    try {
      savedInterface = await this.storage.get(STORAGE_KEY);
      savedRefresh = await this.storage.get(STORAGE_REFRESH);
      this.storageWarning.set('');
    } catch (ex) {
      this.storageWarning.set(this.t('warning.storage-unavailable'));
      console.error('[tx-rx-rrd-chart] Failed to read settings', ex);
    }

    if (savedRefresh) {
      this.refresh.set(normalizeRefreshMs(savedRefresh));
    }

    try {
      const list = await this.readInterfaceList(INTERFACE_LIST_MAX_AGE_MS);

      if (this.lifetime.signal.aborted) { return; }

      this.loadingInterfaces.set(false);

      // A saved interface that is not in the list stays saved: the device may only be missing it for a moment.
      if (savedInterface) {
        this.selectedInterface.set(savedInterface);
      }

      this.applyInterfaceList(list);

      if (savedInterface && !this.interfaceMissing()) {
        this.startPolling();
      }
    } catch (ex) {
      if (this.lifetime.signal.aborted) { return; }

      this.loadingInterfaces.set(false);
      this.interfaceError.set(this.t('error.load-interfaces'));
      console.error('[tx-rx-rrd-chart]', ex);
    }

    this.loadDeviceTime();
  }

  private async readInterfaceList(maxAgeMs: number): Promise<NetworkInterface[]> {
    await this.interfaces.source.refresh({maxAgeMs, signal: this.lifetime.signal});

    const collection = this.interfaces.collection;

    return collection === null ? [] : toInterfaceList(collection);
  }

  /** Takes a newer list in and follows the selected interface: it stops the chart when it left the list. */
  private applyInterfaceList(list: NetworkInterface[]): void {
    this.interfaceList.set(list);

    const selected = this.selectedInterface();

    if (!selected) { return; }

    const missing = !list.some((i) => i.id === selected);
    const wasMissing = this.interfaceMissing();

    this.interfaceMissing.set(missing);

    if (missing && !wasMissing) {
      this.stopPolling();
      this.trafficError.set('');
      this.awaitingFirstTick.set(false);
    } else if (!missing && wasMissing) {
      this.startPolling();
    }
  }

  /**
   * A failed traffic read may mean the interface was deleted on the device: look at a current list. One attempt per
   * window whatever its outcome, so an unanswered read does not start another at every failed poll.
   */
  private async recheckInterface(interfaceId: string, generation: number): Promise<void> {
    const now = Date.now();

    if (this.recheckingInterface || now - this.lastRecheckAt < INTERFACE_RECHECK_MAX_AGE_MS) { return; }

    this.recheckingInterface = true;
    this.lastRecheckAt = now;

    try {
      const list = await this.readInterfaceList(INTERFACE_RECHECK_MAX_AGE_MS);

      if (this.isCurrentPoll(interfaceId, generation)) {
        this.applyInterfaceList(list);
      }
    } catch (ex) {
      if (!this.lifetime.signal.aborted) {
        console.error('[tx-rx-rrd-chart] Failed to refresh interfaces', ex);
      }
    } finally {
      this.recheckingInterface = false;
    }
  }

  private async saveSetting(key: string, value: string | null): Promise<void> {
    try {
      if (value === null) {
        await this.storage.delete(key);
      } else {
        await this.storage.set(key, value);
      }
    } catch (ex) {
      this.storageWarning.set(this.t('warning.storage-unavailable'));
      console.error('[tx-rx-rrd-chart] Failed to save settings', ex);
    }
  }

  private loadDeviceTime(): void {
    this.rciService.getDeviceTime().pipe(
      takeUntilDestroyed(this.destroyRef),
    )
      .subscribe({
        next: (d) => {
          this.deviceTimeError.set('');
          this.setDeviceTime(d);
        },
        error: (ex) => {
          this.deviceTimeError.set(this.t('error.load-device-time'));
          console.error('[tx-rx-rrd-chart] Failed to load device time', ex);
        },
      });
  }

  private setDeviceTime(deviceTime: ClockDate): void {
    this.deviceTimeRrdTimestamp.set(getMostRecentRrdTimestamp(this.txData(), this.rxData()));
    this.clockTime.set(
      new Date(
        deviceTime.year,
        deviceTime.month - 1,
        deviceTime.day,
        deviceTime.hour,
        deviceTime.min,
        deviceTime.sec,
        deviceTime.msec,
      ),
    );
  }
}
