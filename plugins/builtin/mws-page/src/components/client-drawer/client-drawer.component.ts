import {CUSTOM_ELEMENTS_SCHEMA, Component, type OnDestroy, effect, inject, input, signal} from '@angular/core';
import {type OverlayService, type PluginRciManager, RciResponseHelper, type Translator} from '@mndw/sdk';
import type {MndwInput} from '@mndw/ui';
import {
  type Ipv4Network,
  ipv4NetworkLabel,
  ipv4Number,
  isIpv4InNetwork,
  isIpv4UsableHost,
  parseIpv4Network,
} from '../../api/ipv4';
import {nodeEditInterfaceEntries, parseClientStaticIp} from '../../api/node-edit-state';
import {validateNodeName} from '../../api/node-name';
import type {ClientDetails} from '../../client-details-source';
import {DASH, formatUptime} from '../../format';
import {MwsDataService} from '../../services/mws-data.service';
import {type ClientSettingsChanges, type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {OVERLAY, RCI_MANAGER, TRANSLATOR} from '../../tokens';

type ClientSettingsLoadState = 'loading' | 'ready' | 'error';
interface BridgeLan {
  id: string;
  network: Ipv4Network;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function responseMessage(value: unknown): string | null {
  const source = record(value);

  for (const error of Object.values(RciResponseHelper.getErrors(source))) {
    if (error.message.trim() !== '') {
      return error.message;
    }
  }

  return null;
}

function writeMessage(result: MwsWriteResult): string | null {
  for (const step of result.steps) {
    if (step.ok) {
      continue;
    }

    for (const status of step.status) {
      if (status.message.trim() !== '') {
        return status.message;
      }
    }
  }

  return null;
}

@Component({
  selector: 'mws-map-client-drawer',
  standalone: true,
  templateUrl: './client-drawer.component.html',
  styleUrls: ['./client-drawer.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class ClientDrawerComponent implements OnDestroy {
  private readonly translator = inject<Translator>(TRANSLATOR);
  private readonly rci = inject<PluginRciManager>(RCI_MANAGER);
  private readonly overlay = inject<OverlayService>(OVERLAY);
  private readonly data = inject(MwsDataService);
  private readonly write = inject(MwsWriteService);
  private settingsMac: string | null = null;
  private settingsGeneration = 0;
  private settingsAbortController: AbortController | null = null;
  private baselineName = '';
  private baselineStaticIp = '';
  private lanNetworks: BridgeLan[] = [];
  private destroyed = false;

  public readonly details = input<ClientDetails | null>(null);
  protected nameDraft = '';
  protected staticIpDraft = '';
  protected readonly loadState = signal<ClientSettingsLoadState>('loading');
  protected loadError = '';
  protected readonly nameError = signal('');
  protected readonly staticIpError = signal('');
  protected readonly saveError = signal('');
  protected readonly saveSuccess = signal(false);
  protected readonly pending = signal(false);

  public constructor() {
    effect(() => {
      this.observeDetails(this.details());
    });
  }

  public ngOnDestroy(): void {
    this.destroyed = true;
    this.cancelSettingsLoad();
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected uptime(seconds: number | null): string {
    return formatUptime(this.translator, seconds);
  }

  protected lastSeen(seconds: number | null): string {
    const duration = formatUptime(this.translator, seconds);

    return duration === DASH ? DASH : this.t('drawer.last-seen-value', {duration});
  }

  protected value(value: string | null): string {
    return value ?? DASH;
  }

  protected onNameInput(event: Event): void {
    this.nameDraft = (event.currentTarget as MndwInput).value;
    this.nameError.set('');
    this.saveError.set('');
    this.saveSuccess.set(false);
  }

  protected onStaticIpInput(event: Event): void {
    this.staticIpDraft = (event.currentTarget as MndwInput).value;
    this.staticIpError.set('');
    this.saveError.set('');
    this.saveSuccess.set(false);
  }

  protected saveDisabled(): boolean {
    return this.pending()
      || this.loadState() !== 'ready'
      || (this.nameDraft.trim() === this.baselineName && this.staticIpDraft.trim() === this.baselineStaticIp);
  }

  protected cancelChanges(): void {
    if (this.pending() || this.loadState() !== 'ready') {
      return;
    }

    this.nameDraft = this.baselineName;
    this.staticIpDraft = this.baselineStaticIp;
    this.nameError.set('');
    this.staticIpError.set('');
    this.saveError.set('');
    this.saveSuccess.set(false);
  }

  protected retrySettings(): void {
    const mac = this.settingsMac;

    if (mac !== null && !this.pending()) {
      this.startSettingsLoad(mac);
    }
  }

  public async saveSettings(): Promise<void> {
    const current = this.details();

    if (current === null || this.saveDisabled()) {
      return;
    }

    const name = this.nameDraft.trim();
    const ip = this.staticIpDraft.trim();

    if (name !== '') {
      const validation = validateNodeName(name);

      if (validation.value === null) {
        this.nameError.set(this.t('drawer.client-name-too-long'));

        return;
      }
    }

    if (ip !== '') {
      const networks = this.allowedNetworks(current);

      if (networks.length === 0) {
        this.staticIpError.set(this.t('drawer.client-static-ip-network-unavailable'));

        return;
      }

      if (!networks.some(({network}) => isIpv4UsableHost(ip, network))) {
        this.staticIpError.set(this.t('drawer.client-static-ip-invalid', {
          network: networks.map(({network}) => ipv4NetworkLabel(network)).join(', '),
        }));

        return;
      }
    }

    const changes: ClientSettingsChanges = {};

    if (name !== this.baselineName) {
      changes.name = name === '' ? null : name;
    }

    if (ip !== this.baselineStaticIp) {
      changes.staticIp = ip === '' ? null : ip;
    }

    this.pending.set(true);
    this.saveError.set('');
    this.saveSuccess.set(false);

    try {
      if (changes.name === null) {
        const confirmed = await this.overlay.confirm({
          title: this.t('drawer.client-clear-name-title'),
          message: this.t('drawer.client-clear-name-message'),
          confirmLabel: this.t('drawer.client-clear-name-confirm'),
          cancelLabel: this.t('drawer.cancel'),
          danger: true,
        });

        if (!confirmed || this.destroyed) {
          return;
        }
      }

      let result: MwsWriteResult;

      try {
        result = await this.write.setClientSettings(current.client.mac, changes);
      } finally {
        this.data.refreshNow();
      }

      if (!result.ok) {
        throw new Error(writeMessage(result) ?? this.t('drawer.client-settings-save-failed'));
      }

      if (this.destroyed) {
        return;
      }

      this.baselineName = name;
      this.baselineStaticIp = ip;
      this.nameDraft = name;
      this.staticIpDraft = ip;
      this.nameError.set('');
      this.staticIpError.set('');
      this.saveSuccess.set(true);
      this.startSettingsLoad(current.client.mac);
    } catch (error: unknown) {
      if (!this.destroyed) {
        this.saveError.set(error instanceof Error ? error.message : this.t('drawer.client-settings-save-failed'));
      }
    } finally {
      if (!this.destroyed) {
        this.pending.set(false);
      }
    }
  }

  private observeDetails(details: ClientDetails | null): void {
    if (details === null || this.settingsMac === details.client.mac) {
      return;
    }

    this.settingsMac = details.client.mac;
    this.baselineName = details.client.registered === true ? details.client.name : '';
    this.nameDraft = this.baselineName;
    this.startSettingsLoad(details.client.mac);
  }

  private startSettingsLoad(mac: string): void {
    if (this.destroyed) {
      return;
    }

    this.cancelSettingsLoad();

    const controller = new AbortController();
    const generation = this.settingsGeneration;

    this.settingsAbortController = controller;
    this.loadState.set('loading');
    this.loadError = '';
    void this.loadSettings(mac, generation, controller.signal);
  }

  private async loadSettings(mac: string, generation: number, abortSignal: AbortSignal): Promise<void> {
    try {
      const responses = await this.rci.query([
        {path: 'show.sc.ip.dhcp.host'},
        {path: 'show.interface'},
      ], {signal: abortSignal});

      if (!this.isCurrentSettings(generation, abortSignal)) {
        return;
      }

      if (!Array.isArray(responses) || responses.length < 2) {
        throw new Error(this.t('drawer.client-settings-load-failed'));
      }

      const dhcp = responses[0];
      const bridge = responses[1];

      if (
        dhcp === undefined
        || bridge === undefined
        || RciResponseHelper.hasErrors(dhcp)
        || RciResponseHelper.hasErrors(bridge)
      ) {
        throw new Error(
          responseMessage(dhcp) ?? responseMessage(bridge) ?? this.t('drawer.client-settings-load-failed'),
        );
      }

      const lanNetworks = nodeEditInterfaceEntries(bridge)
        .filter(({source}) => source.type === 'Bridge')
        .flatMap(({id, source}) => {
          const network = parseIpv4Network(source.address, source.mask);

          return network === null ? [] : [{id, network}];
        });

      if (lanNetworks.length === 0) {
        throw new Error(this.t('drawer.client-settings-load-failed'));
      }

      this.baselineStaticIp = parseClientStaticIp(dhcp, mac) ?? '';
      this.staticIpDraft = this.baselineStaticIp;
      this.lanNetworks = lanNetworks;
      this.loadState.set('ready');
    } catch (error: unknown) {
      if (this.isCurrentSettings(generation, abortSignal)) {
        this.loadError = error instanceof Error ? error.message : this.t('drawer.client-settings-load-failed');
        this.loadState.set('error');
      }
    }
  }

  private allowedNetworks(details: ClientDetails): BridgeLan[] {
    const currentIp = details.client.ip;

    if (!details.connected || currentIp === null || ipv4Number(currentIp) === null || currentIp === '0.0.0.0') {
      return this.lanNetworks;
    }

    return this.lanNetworks.filter(({network}) => isIpv4InNetwork(currentIp, network));
  }

  private isCurrentSettings(generation: number, abortSignal: AbortSignal): boolean {
    return generation === this.settingsGeneration
      && this.settingsAbortController?.signal === abortSignal
      && !abortSignal.aborted;
  }

  private cancelSettingsLoad(): void {
    this.settingsGeneration += 1;
    this.settingsAbortController?.abort();
    this.settingsAbortController = null;
  }
}
