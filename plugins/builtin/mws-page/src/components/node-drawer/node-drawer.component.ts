import {type PluginRciManager, RciResponseHelper} from '@mndw/sdk';
import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  ElementRef,
  type OnDestroy,
  computed,
  effect,
  inject,
  input,
  output,
  viewChild,
} from '@angular/core';
import type {MndwChartSample, MndwInput, MndwSlider} from '@mndw/ui';
import {MndwScrollbarDirective} from '@mndw/ui-angular';
import {normalizeBridgeSegments, parseNodeEditState} from '../../api/node-edit-state';
import {type BandLoadResult, type LoadSettings, isAboveThreshold} from '../../domain/mws/airtime-load';
import {connectionLabelKey} from '../../domain/mws/client-connection';
import type {MwsNode, MwsRadioPower, MwsUtilSeries} from '../../domain/mws/mws.types';
import {alertDetailText} from '../../domain/mws/node-alert-text';
import {type NodeAlert, computeNodeAlerts} from '../../domain/mws/node-alerts';
import {DASH, formatCpuLoad, formatMemory, formatRssi, formatUptime} from '../../format';
import {LoadThresholdsStore} from '../../services/load-thresholds.store';
import {MwsDataService} from '../../services/mws-data.service';
import {NodeLoadService} from '../../services/node-load.service';
import {WlanConfigStore} from '../../services/wlan-config.store';
import {backhaulLinkValues, backhaulRadio, isWirelessBackhaul} from '../mws-graph/link-quality';
import {NodeSettingsComponent} from '../node-settings/node-settings.component';
import {NodeActionsComponent} from './node-actions.component';
import {NodeHistoryComponent} from './node-history.component';
import {buildSettingsNetworks} from '../node-settings/settings-networks';
import {NodeSettingsStore} from '../../services/node-settings.store';
import {type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {MWS_MOCK_OPTIONS, MWS_RENAME_API, type MwsRenameApi, RCI_MANAGER, TRANSLATOR} from '../../tokens';
import {type NodeNameValidationErrorCode, validateNodeName} from '../../api/node-name';
import {type NodeStatusLabels, getNodeStatusLabels, getPowerDisabledHint} from '../../status-labels';

export type MwsWifiInterface = 'WifiMaster0' | 'WifiMaster1';

/** How a metric's history is drawn: magnitude bars (CPU/RAM) or a color heatmap (Wi-Fi). */
export type UtilizationChartKind = 'bars' | 'heat';

/** One labeled row in the drawer's live-telemetry panel. */
export interface UtilizationMetric {
  readonly key: string;
  readonly label: string;
  readonly percent: number | null;
  readonly valueText: string;
  readonly points: readonly MndwChartSample[];
  readonly kind: UtilizationChartKind;
  readonly note?: string;
  readonly noteAboveThreshold?: boolean;
}

interface PowerControlState {
  lastObserved: MwsRadioPower;
  baseline: MwsRadioPower | null;
  optimistic: number | null;
  pending: boolean;
}

const UNAVAILABLE_POWER: MwsRadioPower = {value: null, available: false};
const POWER_FALLBACK = 100;
/** The re-read after a save waits this long before it looks again, when `show sc` does not yet hold what was sent. */
export const RECONCILE_RETRY_DELAY_MS = 2000;

function responseRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function responseErrorMessage(value: unknown): string | null {
  const source = responseRecord(value);

  if (source === null) {
    return null;
  }

  for (const error of Object.values(RciResponseHelper.getErrors(source))) {
    if (error.message.trim() !== '') {
      return error.message;
    }
  }

  return null;
}

function hasResponseShape(value: unknown, keys: readonly string[]): boolean {
  if (Array.isArray(value)) {
    return true;
  }

  const source = responseRecord(value);

  if (source === null || keys.some((key) => key in source)) {
    return source !== null;
  }

  return Object.values(source).every((entry) => responseRecord(entry) !== null);
}

type ErrorTranslationKey =
  | 'error.invalid-name'
  | 'error.name-empty'
  | 'error.name-too-long'
  | 'error.rename-failed';

const NODE_NAME_ERROR_KEYS: Record<NodeNameValidationErrorCode, Exclude<ErrorTranslationKey, 'error.invalid-name'>> = {
  'empty': 'error.name-empty',
  'too-long': 'error.name-too-long',
};

@Component({
  selector: 'mws-map-node-drawer',
  standalone: true,
  templateUrl: './node-drawer.component.html',
  styleUrls: ['./node-drawer.component.scss'],
  imports: [MndwScrollbarDirective, NodeActionsComponent, NodeHistoryComponent, NodeSettingsComponent],
  providers: [NodeSettingsStore],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class NodeDrawerComponent implements OnDestroy {
  private readonly translator = inject(TRANSLATOR);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly renameApi = inject<MwsRenameApi>(MWS_RENAME_API);
  private readonly data = inject(MwsDataService);
  private readonly nodeLoad = inject(NodeLoadService);
  private readonly loadThresholds = inject(LoadThresholdsStore);
  private readonly write = inject(MwsWriteService);
  private readonly rci = inject<PluginRciManager>(RCI_MANAGER);
  private readonly wlanConfig = inject(WlanConfigStore);
  /** Mock extenders have no recorded history, so the drawer leaves the section out (and reads nothing). */
  protected readonly connectionLabelKey = connectionLabelKey;
  protected readonly showHistory = inject(MWS_MOCK_OPTIONS).mode === 'live';
  protected readonly settingsStore = inject(NodeSettingsStore);
  private readonly nodeSettings = viewChild(NodeSettingsComponent);

  private observedMac: string | null = null;
  private settingsMac: string | null = null;
  private settingsGeneration = 0;
  private settingsAbortController: AbortController | null = null;
  private readonly powerState: Record<MwsWifiInterface, PowerControlState> = {
    WifiMaster0: this.newPowerControl(),
    WifiMaster1: this.newPowerControl(),
  };
  protected readonly wifi24PowerFormatter = (value: number): string => {
    return this.formatPowerValue(value, 'WifiMaster0');
  };
  protected readonly wifi5PowerFormatter = (value: number): string => {
    return this.formatPowerValue(value, 'WifiMaster1');
  };

  public readonly node = input<MwsNode | null>(null);
  public readonly renamed = output<string>();
  /** The extender was removed, so there is nothing left to show: the host closes the drawer. */
  public readonly closeRequested = output<void>();
  protected readonly alerts = computed<readonly NodeAlert[]>(() => {
    const node = this.node();

    return node === null ? [] : computeNodeAlerts(node, this.wlanConfig.security());
  });
  /** The Wi-Fi security alerts could not be worked out because the networks could not be read. */
  protected readonly securityUnknown = computed(() => this.wlanConfig.state() === 'unknown');
  private observedNode: MwsNode | null | undefined;
  private renamedName: string | null = null;

  protected selectedTab = 'status';
  protected editing = false;
  protected draft = '';
  protected pending = false;
  protected error = '';
  protected powerError = '';
  protected webPanelPending = false;
  protected webPanelError = '';
  private renameErrorKey: ErrorTranslationKey | null = null;
  private powerErrorKey: 'error.tx-power-failed' | null = null;
  private renameStartName: string | null = null;
  private pendingFocus: number | null = null;

  public constructor() {
    effect(() => {
      this.observeSettings(this.node());
    });
  }

  protected currentNode(): MwsNode | null {
    const node = this.node();

    if (this.observedNode === node) {
      return node;
    }

    if (this.observedMac !== node?.mac) {
      this.resetPowerControls();

      this.observedMac = node?.mac ?? null;
      this.renamedName = null;
    } else if (this.renamedName !== null && node?.name !== this.observedNode?.name) {
      this.renamedName = null;
    }

    this.observedNode = node;

    this.observePower(node);

    return node;
  }

  protected onTabChanged(event: CustomEvent<{value?: string}>): void {
    const value = event.detail?.value;

    if (value === 'status' || value === 'settings' || value === 'clients') {
      this.selectedTab = value;
    }
  }

  protected displayName(node: MwsNode): string {
    return this.renamedName
      ?? (node.isController ? node.name : this.settingsStore.draft()?.name ?? node.name);
  }

  private observeSettings(node: MwsNode | null): void {
    if (node === null || node.isController) {
      if (this.settingsMac !== node?.mac) {
        this.cancelSettingsLoad();

        this.settingsMac = node?.mac ?? null;
        this.selectedTab = 'status';
      }

      return;
    }

    if (this.settingsMac !== node.mac) {
      this.startSettingsLoad(node);
    }
  }

  private startSettingsLoad(node: MwsNode): void {
    this.cancelSettingsLoad();

    this.settingsMac = node.mac;
    this.selectedTab = 'status';

    this.settingsStore.beginLoad();

    const controller = new AbortController();
    const generation = this.settingsGeneration;

    this.settingsAbortController = controller;
    void this.loadSettings(node, generation, controller.signal, false);
  }

  private async loadSettings(
    node: MwsNode,
    generation: number,
    signal: AbortSignal,
    reconciliation: boolean,
    retried = false,
  ): Promise<void> {
    try {
      const responses = await this.rci.query(
        [
          {path: 'show.sc.ip.dhcp.host'},
          {path: 'show.sc.mws.member'},
          {path: 'show.sc.interface'},
          {path: 'show.interface'},
          {path: 'show.sc.mws.wlan'},
          {path: 'show.mws.wlan'},
        ],
        {signal},
      );

      if (!this.isCurrentSettings(node, generation, signal)) {
        return;
      }

      if (!Array.isArray(responses) || responses.length < 4) {
        throw new Error(this.t('edit-dialog.segments-error'));
      }

      const dhcp = responses[0];
      const member = responses[1];
      const interfaceConfig = responses[2];
      const showInterfaces = responses[3];

      if (
        dhcp === undefined
        || member === undefined
        || interfaceConfig === undefined
        || showInterfaces === undefined
        || RciResponseHelper.hasErrors(dhcp)
        || RciResponseHelper.hasErrors(member)
        || RciResponseHelper.hasErrors(interfaceConfig)
        || RciResponseHelper.hasErrors(showInterfaces)
      ) {
        throw new Error(
          responseErrorMessage(dhcp) ?? responseErrorMessage(member) ?? responseErrorMessage(interfaceConfig)
            ?? responseErrorMessage(showInterfaces)
            ?? this.t('edit-dialog.segments-error'),
        );
      }

      if (
        !hasResponseShape(dhcp, ['host'])
        || !hasResponseShape(member, ['member'])
        || !hasResponseShape(interfaceConfig, ['interface'])
        || !hasResponseShape(showInterfaces, ['interface', 'id', 'type'])
      ) {
        throw new Error(this.t('edit-dialog.segments-error'));
      }

      const state = parseNodeEditState(dhcp, member, node.mac);
      const segments = normalizeBridgeSegments(interfaceConfig, showInterfaces);
      // The Wi-Fi networks are read in the same batch, but a refused read must not fail the other fields.
      const networks = buildSettingsNetworks(responses[4], responses[5]);

      if (reconciliation && !retried && !this.settingsStore.confirms(node.name, state)) {
        // `show sc` may lag behind the running config: look once more before reporting a mismatch.
        await this.pause(RECONCILE_RETRY_DELAY_MS, signal);

        if (!this.isCurrentSettings(node, generation, signal)) {
          return;
        }

        return this.loadSettings(node, generation, signal, true, true);
      }

      if (reconciliation) {
        this.settingsStore.reconcile(node.name, state, segments, networks);
      } else {
        this.settingsStore.initialize(node.name, state, segments, networks);

        if (this.editing) {
          this.settingsStore.setName(this.draft);
        }
      }

      this.settingsAbortController = null;
    } catch (error: unknown) {
      if (!this.isCurrentSettings(node, generation, signal)) {
        return;
      }

      const message = error instanceof Error ? error.message : this.t('edit-dialog.segments-error');

      if (reconciliation) {
        this.settingsStore.endReconciliation(message);
      } else {
        this.settingsStore.failLoad(message);
      }
    }
  }

  protected retryNetworks(): void {
    const node = this.node();

    if (node === null || node.isController || this.settingsStore.reconciliation() !== 'idle') {
      return;
    }

    this.cancelSettingsLoad();
    this.settingsStore.beginNetworksLoad();

    const controller = new AbortController();
    const generation = this.settingsGeneration;

    this.settingsAbortController = controller;
    void this.loadNetworks(node, generation, controller.signal);
  }

  /** Reads only the Wi-Fi networks again: the other fields, and what the user typed in them, stay as they are. */
  private async loadNetworks(node: MwsNode, generation: number, signal: AbortSignal): Promise<void> {
    try {
      const responses = await this.rci.query(
        [
          {path: 'show.sc.mws.wlan'},
          {path: 'show.mws.wlan'},
        ],
        {signal},
      );

      if (!this.isCurrentSettings(node, generation, signal)) {
        return;
      }

      const answers: unknown[] = Array.isArray(responses) ? responses : [];

      this.settingsStore.setNetworks(buildSettingsNetworks(answers[0], answers[1]));

      this.settingsAbortController = null;
    } catch {
      if (this.isCurrentSettings(node, generation, signal)) {
        this.settingsStore.setNetworks({state: 'error', networks: []});
      }
    }
  }

  private pause(milliseconds: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = (): void => {
        if (timer !== null) {
          clearTimeout(timer);
        }

        signal.removeEventListener('abort', finish);
        resolve();
      };

      timer = setTimeout(finish, milliseconds);

      signal.addEventListener('abort', finish);
    });
  }

  private isCurrentSettings(node: MwsNode, generation: number, signal: AbortSignal): boolean {
    return generation === this.settingsGeneration
      && !signal.aborted
      && this.settingsMac === node.mac
      && this.node()?.mac === node.mac
      && this.node()?.isController === false;
  }

  protected beginRename(): void {
    const node = this.node();

    if (node === null || this.pending) {
      return;
    }

    this.draft = node.isController ? node.name : this.settingsStore.draft()?.name ?? node.name;
    this.renameStartName = this.draft;

    if (!node.isController && this.settingsStore.draft() !== null) {
      this.settingsStore.setName(this.draft);
    }

    this.clearRenameError();

    this.editing = true;

    this.focusAfterRender('mndw-input');
  }

  protected cancelRename(): void {
    if (this.pending) {
      return;
    }

    if (!this.node()?.isController && this.renameStartName !== null) {
      this.settingsStore.setName(this.renameStartName);
    }

    this.editing = false;
    this.renameStartName = null;

    this.clearRenameError();
    this.focusAfterRender('[data-action="edit-name"]');
  }

  protected onNameInput(event: Event): void {
    this.draft = (event.currentTarget as MndwInput).value;

    if (!this.node()?.isController) {
      this.settingsStore.setName(this.draft);
    }

    this.clearRenameError();
  }

  protected onNameKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancelRename();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      this.saveRename();
    }
  }

  protected saveRename(): void {
    const node = this.node();

    if (this.pending || node === null) {
      return;
    }

    const validation = validateNodeName(this.draft);

    if (validation.value === null) {
      this.error = '';
      this.renameErrorKey = validation.errorCode === null
        ? 'error.invalid-name'
        : NODE_NAME_ERROR_KEYS[validation.errorCode];

      return;
    }

    const name = validation.value;

    this.pending = true;

    this.clearRenameError();

    if (node.isController) {
      this.renameApi.renameNode(node.mac, true, name).subscribe({
        next: () => this.completeRename(name),
        error: (error: unknown) => this.failRename(error),
      });

      return;
    }

    void this.write.setName(node.mac, name)
      .then((result) => {
        if (!result.ok) {
          throw new Error(this.writeError(result) ?? this.t('error.rename-failed'));
        }

        this.completeRename(name);
      })
      .catch((error: unknown) => this.failRename(error));
  }

  protected alertText(alert: NodeAlert): string {
    return alertDetailText(alert, (key, values) => this.t(key, values));
  }

  /** An extender's settings were saved: the controller's Wi-Fi networks may have changed with them. */
  protected onSettingsSaved(): void {
    this.wlanConfig.refresh();
  }

  protected retrySettings(): void {
    const node = this.node();

    if (node !== null && !node.isController) {
      this.startSettingsLoad(node);
    }
  }

  protected settingsSaveDisabled(): boolean {
    return this.nodeSettings()?.saveDisabled() ?? true;
  }

  /** A settings save or re-read is running; the actions wait for it. */
  protected actionsBusy(): boolean {
    return this.settingsSaving() || this.settingsStore.reconciliation() !== 'idle';
  }

  protected hasFixedIp(): boolean {
    return this.settingsStore.baseline()?.staticIpEnabled === true;
  }

  protected onNodeRemoved(): void {
    this.closeRequested.emit();
  }

  protected settingsSaving(): boolean {
    return this.nodeSettings()?.isSaving() ?? false;
  }

  protected saveSettings(): void {
    this.nodeSettings()?.saveChanges();
  }

  protected cancelSettings(): void {
    this.nodeSettings()?.cancelChanges();
  }

  protected reconcileSettings(): void {
    const node = this.node();

    if (node === null || node.isController) {
      return;
    }

    this.cancelSettingsLoad();

    const controller = new AbortController();
    const generation = this.settingsGeneration;

    this.settingsAbortController = controller;
    void this.loadSettings(node, generation, controller.signal, true);
  }

  private completeRename(name: string): void {
    this.pending = false;
    this.editing = false;
    this.renameStartName = null;
    this.renamedName = name;

    if (!this.node()?.isController && this.settingsStore.baseline() !== null) {
      this.settingsStore.setName(name);
      this.settingsStore.commit('name');
    }

    this.renamed.emit(name);
    this.data.refreshNow();
    this.focusAfterRender('[data-action="edit-name"]');
  }

  private focusAfterRender(selector: string): void {
    if (this.pendingFocus !== null) {
      window.clearTimeout(this.pendingFocus);
    }

    this.pendingFocus = window.setTimeout(
      () => {
        this.pendingFocus = null;

        const target = this.host.nativeElement.querySelector<HTMLElement>(selector);

        if (target === null || !this.host.nativeElement.isConnected) {
          return;
        }

        const interactive = target.shadowRoot?.querySelector<HTMLElement>('input, button');

        (interactive ?? target).focus({preventScroll: true});
      },
      0,
    );
  }

  private failRename(error: unknown): void {
    this.pending = false;

    if (error instanceof Error) {
      this.error = error.message;
      this.renameErrorKey = null;
    } else {
      this.error = '';
      this.renameErrorKey = 'error.rename-failed';
    }
  }

  protected renameErrorMessage(): string {
    return this.renameErrorKey === null ? this.error : this.t(this.renameErrorKey);
  }

  protected canOpenWebPanel(node: MwsNode): boolean {
    return !node.isController && node.isOnline && node.cid !== null;
  }

  protected openWebPanel(node: MwsNode): void {
    if (!this.canOpenWebPanel(node) || this.webPanelPending || node.cid === null) {
      return;
    }

    const popup = window.open('about:blank', '_blank');

    if (popup === null) {
      this.webPanelError = this.t('drawer.popup-blocked');

      return;
    }

    popup.opener = null;
    this.webPanelPending = true;
    this.webPanelError = '';

    void this.renameApi.getAuthUrl(node.cid)
      .then((url) => {
        if (!popup.closed) {
          popup.location.href = url;
        }
      })
      .catch((error: unknown) => {
        if (!popup.closed) {
          popup.close();
        }

        this.webPanelError = error instanceof Error ? error.message : this.t('drawer.open-web-panel-failed');
      })
      .finally(() => {
        this.webPanelPending = false;
      });
  }

  protected dash(value: string | number | null | undefined): string {
    return value === null || value === undefined || value === '' ? '—' : String(value);
  }

  protected memory(node: MwsNode): string {
    return formatMemory(this.translator, node.system?.memoryUsed, node.system?.memoryTotal);
  }

  protected showUtilization(node: MwsNode): boolean {
    // Extenders show live telemetry once their persistent session is up; the
    // controller has no session but carries telemetry from direct RCI calls.
    return node.liveTelemetry !== undefined || (!node.isController && node.persistentSession === true);
  }

  protected extraFeaturesOff(): boolean {
    return this.data.extraFeaturesAvailability() !== 'active';
  }

  protected parentName(node: MwsNode): string {
    return node.parent?.node.name ?? DASH;
  }

  /** What the link is made of: "Cable · 100 Mbit/s · full · 0", or the band, rate, standard and signal for Wi-Fi. */
  protected linkSummary(node: MwsNode): string {
    const backhaul = node.backhaul;

    if (backhaul === null) {
      return this.t('drawer.offline-backhaul');
    }

    const values = backhaulLinkValues(this.translator, backhaul);

    if (!isWirelessBackhaul(backhaul)) {
      return [this.t(connectionLabelKey('wired', true)), ...values].join(' · ');
    }

    const radio = backhaulRadio(backhaul);
    const band = radio === 'WifiMaster1'
      ? this.t('drawer.util-wifi-5')
      : radio === 'WifiMaster0'
      ? this.t('drawer.util-wifi-24')
      : this.t('drawer.wireless');
    const signal = backhaul.rssi === null ? [] : [this.rssi(backhaul.rssi)];

    return [band, ...values, ...signal].join(' · ');
  }

  protected utilizationMetrics(node: MwsNode): UtilizationMetric[] {
    const telemetry = node.liveTelemetry;
    const loadSettings = this.loadThresholds.settings();
    const load = this.nodeLoad.forNode(node.id);
    const metrics: UtilizationMetric[] = [
      this.metric('cpu', this.t('drawer.util-cpu'), 'bars', this.clampPercent(node.system?.cpuload), telemetry?.cpu),
      this.metric('ram', this.t('drawer.util-ram'), 'bars', this.memoryPercent(node), telemetry?.memory),
      this.metric(
        'wifi24',
        this.t('drawer.util-wifi-24'),
        'heat',
        this.lastValue(telemetry?.wifi24.values),
        telemetry?.wifi24,
        this.loadNote(load.wifi24, loadSettings),
        isAboveThreshold(load.wifi24, loadSettings.threshold),
      ),
    ];

    if (node.dualBand || (telemetry?.wifi5.values.length ?? 0) > 0) {
      metrics.push(
        this.metric(
          'wifi5',
          this.t('drawer.util-wifi-5'),
          'heat',
          this.lastValue(telemetry?.wifi5.values),
          telemetry?.wifi5,
          this.loadNote(load.wifi5, loadSettings),
          isAboveThreshold(load.wifi5, loadSettings.threshold),
        ),
      );
    }

    return metrics;
  }

  private metric(
    key: string,
    label: string,
    kind: UtilizationChartKind,
    percent: number | null,
    series: MwsUtilSeries | undefined,
    note?: string,
    noteAboveThreshold = false,
  ): UtilizationMetric {
    return {
      key,
      label,
      kind,
      percent,
      valueText: percent === null ? '—' : `${Math.round(percent)}%`,
      points: (series?.values ?? []).map((value, index) => {
        const time = series?.times[index];

        return time !== undefined && Number.isFinite(time) ? {time, value} : {value};
      }),
      ...(note === undefined ? {} : {note, noteAboveThreshold}),
    };
  }

  private loadNote(result: BandLoadResult, settings: LoadSettings): string | undefined {
    if (result.kind === 'no-data') {
      return undefined;
    }

    if (result.kind === 'too-little') {
      return this.t('drawer.load-too-little', {coverage: Math.round(result.coverage * 100)});
    }

    const interval = this.translator.formatDuration(settings.intervalMinutes * 60, {style: 'short', maxUnits: 2});
    const values = {interval, percent: Math.round(result.average), threshold: settings.threshold};

    if (result.secondsAbove === 0) {
      return this.t('drawer.load-average-never-above', values);
    }

    return this.t(
      'drawer.load-average',
      {
        ...values,
        duration: this.translator.formatDuration(result.secondsAbove, {style: 'short', maxUnits: 2}),
      },
    );
  }

  private memoryPercent(node: MwsNode): number | null {
    const used = node.system?.memoryUsed;
    const total = node.system?.memoryTotal;

    if (typeof used !== 'number' || typeof total !== 'number' || total <= 0) {
      return null;
    }

    return this.clampPercent((used / total) * 100);
  }

  private lastValue(history: readonly number[] | undefined): number | null {
    if (history === undefined || history.length === 0) {
      return null;
    }

    return this.clampPercent(history[history.length - 1]);
  }

  private clampPercent(value: number | null | undefined): number | null {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return null;
    }

    return Math.min(Math.max(value, 0), 100);
  }

  protected statusLabels(node: MwsNode): NodeStatusLabels {
    return getNodeStatusLabels(node, (key, values) => this.t(key, values));
  }

  protected telemetryLastTelemetry(node: MwsNode): string | null {
    const lastTelemetryAt = node.mwsdStatus?.lastTelemetryAt;

    if (lastTelemetryAt === null || lastTelemetryAt === undefined) {
      return null;
    }

    const now = this.data.freshnessNow?.() ?? Date.now();
    const seconds = Math.max(0, Math.floor((now - lastTelemetryAt) / 1000));

    return this.t('drawer.telemetry-last-telemetry', {seconds});
  }

  protected uptime(value: number | null | undefined): string {
    return formatUptime(this.translator, value);
  }

  protected cpuLoad(value: number | null | undefined): string {
    return formatCpuLoad(value);
  }

  protected rssi(value: number | null | undefined): string {
    return formatRssi(this.translator, value);
  }

  protected powerValue(node: MwsNode, interfaceName: MwsWifiInterface): number {
    const state = this.powerState[interfaceName];

    return state.optimistic ?? this.powerFor(node, interfaceName).value ?? POWER_FALLBACK;
  }

  private formatPowerValue(value: number, interfaceName: MwsWifiInterface): string {
    const power = this.powerFor(this.node(), interfaceName);

    if (!power.available) {
      return this.t('drawer.unavailable');
    }

    const untouched = power.value === null
      && this.powerState[interfaceName].optimistic === null
      && value === POWER_FALLBACK;

    return untouched ? this.t('drawer.unknown') : String(value);
  }

  protected powerDisabled(node: MwsNode, interfaceName: MwsWifiInterface): boolean {
    const power = this.powerFor(node, interfaceName);
    const state = this.powerState[interfaceName];

    return this.data.extraFeaturesAvailability() !== 'active'
      || !power.available || state.pending || node.persistentSession !== true || node.connectionState === 'rebooting';
  }

  protected powerDisabledHint(node: MwsNode, interfaceName: MwsWifiInterface): string | null {
    const power = this.powerFor(node, interfaceName);
    const state = this.powerState[interfaceName];

    return getPowerDisabledHint(
      this.data.extraFeaturesAvailability() === 'active',
      node,
      power.available,
      state.pending,
      (key, values) => this.t(key, values),
    );
  }

  protected onPowerChange(node: MwsNode, interfaceName: MwsWifiInterface, event: Event): void {
    const slider = event.currentTarget as MndwSlider;
    const value = slider.value;
    const power = this.powerFor(node, interfaceName);
    const state = this.powerState[interfaceName];
    const cid = node.cid;

    if (
      this.data.extraFeaturesAvailability() !== 'active'
      || node.isController || cid === null || node.persistentSession !== true || node.connectionState === 'rebooting'
      || !power.available || state.pending
    ) {
      return;
    }

    state.baseline = this.copyPower(state.lastObserved);
    state.optimistic = value;
    state.pending = true;

    this.clearPowerError();

    void this.write.setPower(cid, interfaceName, value, true)
      .then((result) => {
        if (!result.ok) {
          const message = this.writeError(result);

          this.failPowerWrite(
            interfaceName,
            message ?? '',
            message === null ? 'error.tx-power-failed' : null,
          );

          slider.value = this.powerValue(node, interfaceName);

          return;
        }

        state.pending = false;
      })
      .then(
        undefined,
        (error: unknown) => {
          if (error instanceof Error) {
            this.failPowerWrite(interfaceName, error.message);
          } else {
            this.failPowerWrite(interfaceName, '', 'error.tx-power-failed');
          }

          slider.value = this.powerValue(node, interfaceName);
        },
      );
  }

  private newPowerControl(): PowerControlState {
    return {lastObserved: this.copyPower(UNAVAILABLE_POWER), baseline: null, optimistic: null, pending: false};
  }

  private resetPowerControls(): void {
    this.powerState.WifiMaster0 = this.newPowerControl();
    this.powerState.WifiMaster1 = this.newPowerControl();

    this.clearPowerError();
  }

  private observePower(node: MwsNode | null): void {
    for (const interfaceName of ['WifiMaster0', 'WifiMaster1'] as const) {
      const state = this.powerState[interfaceName];
      const incoming = this.powerFor(node, interfaceName);

      state.lastObserved = this.copyPower(incoming);

      if (state.optimistic === null || state.pending || !incoming.available) {
        continue;
      }

      if (incoming.value === state.optimistic || !this.samePower(incoming, state.baseline)) {
        state.optimistic = null;
        state.baseline = null;
      }
    }
  }

  private powerFor(node: MwsNode | null, interfaceName: MwsWifiInterface): MwsRadioPower {
    const power = node?.wifiPower?.[interfaceName === 'WifiMaster0' ? 'power2g' : 'power5g'];

    return power === undefined ? UNAVAILABLE_POWER : power;
  }

  private failPowerWrite(
    interfaceName: MwsWifiInterface,
    message: string,
    errorKey: 'error.tx-power-failed' | null = null,
  ): void {
    const state = this.powerState[interfaceName];

    state.pending = false;
    state.optimistic = null;
    state.baseline = null;
    this.powerError = message;
    this.powerErrorKey = errorKey;
  }

  protected powerErrorMessage(): string {
    return this.powerErrorKey === null ? this.powerError : this.t(this.powerErrorKey);
  }

  private writeError(result: MwsWriteResult): string | null {
    for (const step of result.steps) {
      for (const status of step.status) {
        if (status.message !== '') {
          return status.message;
        }
      }
    }

    return null;
  }

  private clearRenameError(): void {
    this.error = '';
    this.renameErrorKey = null;
  }

  private clearPowerError(): void {
    this.powerError = '';
    this.powerErrorKey = null;
  }

  private copyPower(power: MwsRadioPower): MwsRadioPower {
    return {value: power.value, available: power.available};
  }

  private samePower(left: MwsRadioPower | null, right: MwsRadioPower | null): boolean {
    return left?.value === right?.value && left?.available === right?.available;
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  public ngOnDestroy(): void {
    if (this.pendingFocus !== null) {
      window.clearTimeout(this.pendingFocus);

      this.pendingFocus = null;
    }

    this.cancelSettingsLoad();
  }

  private cancelSettingsLoad(): void {
    this.settingsGeneration += 1;

    this.settingsAbortController?.abort();

    this.settingsAbortController = null;
  }
}
