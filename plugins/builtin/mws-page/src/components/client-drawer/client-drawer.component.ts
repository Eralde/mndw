import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  type OnDestroy,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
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
import {type ClientLimitsRead, ClientLimitsStore, expectedClientLimits, sameValues} from './client-limits.store';
import {ClientLimitsComponent} from './client-limits.component';
import type {ClientDetails} from '../../client-details-source';
import {connectionLabelKey} from '../../domain/mws/client-connection';
import {DASH, formatUptime} from '../../format';
import {MwsDataService} from '../../services/mws-data.service';
import {type ClientSettingsChanges, type MwsWriteResult, MwsWriteService} from '../../services/mws-write.service';
import {ClientZonesStore} from '../../services/client-zones.store';
import {OVERLAY, RCI_MANAGER, TRANSLATOR} from '../../tokens';

type ClientSettingsLoadState = 'loading' | 'ready' | 'error';
interface BridgeLan {
  id: string;
  network: Ipv4Network;
}

interface ClientSettingsRead {
  staticIp: string;
  lanNetworks: BridgeLan[];
  limits: ClientLimitsRead | null;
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
  imports: [ClientLimitsComponent],
  providers: [ClientLimitsStore],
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
  private readonly clientZones = inject(ClientZonesStore);
  private readonly clientLimits = inject(ClientLimitsStore);
  private settingsMac: string | null = null;
  private settingsGeneration = 0;
  private settingsAbortController: AbortController | null = null;
  private baselineName = '';
  private baselineStaticIp = '';
  private lanNetworks: BridgeLan[] = [];
  private destroyed = false;

  public readonly details = input<ClientDetails | null>(null);
  protected readonly connectionLabelKey = connectionLabelKey;
  protected nameDraft = '';
  protected staticIpDraft = '';
  protected readonly loadState = signal<ClientSettingsLoadState>('loading');
  protected loadError = '';
  protected readonly nameError = signal('');
  protected readonly staticIpError = signal('');
  protected readonly saveError = signal('');
  protected readonly saveSuccess = signal(false);
  protected readonly pending = signal(false);
  protected readonly registered = signal(false);
  protected readonly saveWarning = signal('');
  protected readonly showLimitsSection = computed(() => {
    if (!this.registered()) {
      return false;
    }

    return this.clientLimits.hasMultipleNodes()
      || ((this.clientLimits.state() === 'error' || this.clientLimits.state() === 'loading')
        && this.topologyNodeCount() > 1);
  });
  protected readonly showUnregisteredLine = computed(() => !this.registered() && this.topologyNodeCount() > 1);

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
    this.saveWarning.set('');
    this.saveSuccess.set(false);
  }

  protected onStaticIpInput(event: Event): void {
    this.staticIpDraft = (event.currentTarget as MndwInput).value;

    this.staticIpError.set('');
    this.saveError.set('');
    this.saveWarning.set('');
    this.saveSuccess.set(false);
  }

  protected saveDisabled(): boolean {
    return this.pending()
      || this.loadState() !== 'ready'
      || (this.nameDraft.trim() === this.baselineName
        && this.staticIpDraft.trim() === this.baselineStaticIp
        && !this.clientLimits.hasChanges())
      || this.clientLimits.noNodesSelected();
  }

  protected cancelDisabled(): boolean {
    return this.pending()
      || this.loadState() !== 'ready'
      || (this.nameDraft.trim() === this.baselineName
        && this.staticIpDraft.trim() === this.baselineStaticIp
        && !this.clientLimits.hasChanges());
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
    this.saveWarning.set('');
    this.clientLimits.clearDraftsToSnapshot();
  }

  protected retrySettings(): void {
    const mac = this.settingsMac;

    if (mac !== null && !this.pending()) {
      this.startSettingsLoad(mac, this.registered());
    }
  }

  protected async retryClientLimits(): Promise<void> {
    const mac = this.settingsMac;
    const abortSignal = this.settingsAbortController?.signal;

    if (mac !== null && abortSignal !== undefined && !this.pending()) {
      await this.clientLimits.reload(mac, abortSignal);
    }
  }

  public async saveSettings(): Promise<void> {
    const current = this.details();
    let activeGeneration = this.settingsGeneration;
    const initialAbortSignal = this.settingsAbortController?.signal;

    if (current === null || initialAbortSignal === undefined || this.saveDisabled()) {
      return;
    }

    let activeAbortSignal: AbortSignal = initialAbortSignal;

    const name = this.nameDraft.trim();
    const ip = this.staticIpDraft.trim();
    let writeAccepted = false;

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
        this.staticIpError.set(this.t(
          'drawer.client-static-ip-invalid',
          {
            network: networks.map(({network}) => ipv4NetworkLabel(network)).join(', '),
          },
        ));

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

    if (this.registered() && name !== '') {
      Object.assign(changes, this.clientLimits.changes());
    }

    if (changes.name === undefined && this.clientLimits.hasChanges()) {
      changes.registered = true;
    }

    const hasLimitChanges = changes.zone !== undefined || (changes.bands?.length ?? 0) > 0;

    if (Object.keys(changes).length === 0) {
      return;
    }

    this.pending.set(true);
    this.saveError.set('');
    this.saveWarning.set('');
    this.saveSuccess.set(false);

    try {
      const currentNode = current.connected
        ? this.clientLimits.nodes().find(({mac}) => mac.toLowerCase() === current.node.mac.toLowerCase())
        : undefined;

      if (
        changes.zone !== undefined
        && current.connected
        && current.client.connection !== 'wired'
        && currentNode !== undefined
        && !changes.zone.chosen.includes(currentNode.cid)
      ) {
        const confirmed = await this.overlay.confirm({
          title: this.t('client-limits.confirm-title'),
          message: this.t('client-limits.leaves-current', {node: currentNode.name}),
          confirmLabel: this.t('client-limits.confirm'),
          cancelLabel: this.t('drawer.cancel'),
        });

        if (!confirmed || !this.isCurrentSettings(activeGeneration, activeAbortSignal)) {
          return;
        }
      }

      if (changes.name === null) {
        const confirmed = await this.overlay.confirm({
          title: this.t('drawer.client-clear-name-title'),
          message: this.t('drawer.client-clear-name-message'),
          confirmLabel: this.t('drawer.client-clear-name-confirm'),
          cancelLabel: this.t('drawer.cancel'),
          danger: true,
        });

        if (!confirmed || !this.isCurrentSettings(activeGeneration, activeAbortSignal)) {
          return;
        }
      }

      let result: MwsWriteResult;

      try {
        result = await this.write.setClientSettings(current.client.mac, changes);
      } finally {
        this.data.refreshNow();
      }

      if (!this.isCurrentSettings(activeGeneration, activeAbortSignal)) {
        return;
      }

      const failedStaleDelete = this.clientLimits.failedStaleDelete(result);
      const staleDeleteOnlyFailure = !result.ok && this.clientLimits.staleDeleteOnlyFailure(result);
      const failedNonStaleStep = !result.ok && !staleDeleteOnlyFailure;

      writeAccepted = result.ok || staleDeleteOnlyFailure;

      if (writeAccepted) {
        this.clientZones.refresh();

        this.baselineName = name;
        this.baselineStaticIp = ip;
        this.nameDraft = name;
        this.staticIpDraft = ip;

        this.registered.set(name !== '');
      }

      if (
        failedStaleDelete
        && changes.zone !== undefined
        && sameValues(changes.zone.chosen, changes.zone.nodes)
      ) {
        this.saveWarning.set(this.t('client-limits.zone-clear-failed'));
      }

      const expected = expectedClientLimits(changes);

      activeGeneration = this.startLimitsReconcile(current.client.mac);

      const reconcileAbortSignal = this.settingsAbortController?.signal;

      if (reconcileAbortSignal === undefined) {
        return;
      }

      activeAbortSignal = reconcileAbortSignal;

      let afterSaveRead: ClientSettingsRead;

      try {
        afterSaveRead = await this.readSettings(current.client.mac, this.registered(), activeAbortSignal);
      } catch (error: unknown) {
        if (this.isCurrentSettings(activeGeneration, activeAbortSignal)) {
          this.clientLimits.setError();
        }

        throw error;
      }

      if (!this.isCurrentSettings(activeGeneration, activeAbortSignal)) {
        return;
      }

      if (writeAccepted) {
        this.baselineStaticIp = afterSaveRead.staticIp;
        this.staticIpDraft = afterSaveRead.staticIp;
      }

      this.lanNetworks = afterSaveRead.lanNetworks;

      const reconciled = await this.clientLimits.reloadAfterSave(
        current.client.mac,
        activeAbortSignal,
        expected,
        afterSaveRead.limits,
      );

      if (!this.isCurrentSettings(activeGeneration, activeAbortSignal)) {
        return;
      }

      this.nameError.set('');
      this.staticIpError.set('');

      if (failedNonStaleStep && !hasLimitChanges) {
        this.saveError.set(writeMessage(result) ?? this.t('drawer.client-settings-save-failed'));
      } else if (!reconciled || (hasLimitChanges && failedNonStaleStep)) {
        this.saveError.set(this.t('edit-dialog.save-partial'));
      } else if (writeAccepted) {
        this.saveSuccess.set(true);
      }
    } catch (error: unknown) {
      if (this.isCurrentSettings(activeGeneration, activeAbortSignal)) {
        if (writeAccepted) {
          this.saveError.set('');
          this.saveSuccess.set(true);
        } else {
          this.saveError.set(error instanceof Error ? error.message : this.t('drawer.client-settings-save-failed'));
        }
      }
    } finally {
      if (this.isCurrentSettings(activeGeneration, activeAbortSignal)) {
        this.pending.set(false);
      }
    }
  }

  private observeDetails(details: ClientDetails | null): void {
    if (details === null) {
      return;
    }

    const registered = details.client.registered === true;

    if (this.settingsMac === details.client.mac && untracked(() => this.registered()) === registered) {
      return;
    }

    this.settingsMac = details.client.mac;

    this.registered.set(registered);

    this.baselineName = registered ? details.client.name : '';
    this.nameDraft = this.baselineName;

    this.startSettingsLoad(details.client.mac, registered);
  }

  private startSettingsLoad(mac: string, registered: boolean): void {
    if (this.destroyed) {
      return;
    }

    const generation = this.startSettingsRead(mac, registered);

    void this.loadSettings(mac, registered, generation);
  }

  private startSettingsRead(mac: string, registered: boolean): number {
    this.cancelSettingsLoad();

    const controller = new AbortController();

    this.settingsMac = mac;

    this.registered.set(registered);

    this.settingsAbortController = controller;

    this.loadState.set('loading');
    this.pending.set(false);
    this.clientLimits.setLoading(true);

    this.loadError = '';

    this.nameError.set('');
    this.staticIpError.set('');
    this.saveError.set('');
    this.saveSuccess.set(false);
    this.saveWarning.set('');

    return this.settingsGeneration;
  }

  private startLimitsReconcile(mac: string): number {
    this.cancelSettingsLoad();

    const controller = new AbortController();

    this.settingsMac = mac;
    this.settingsAbortController = controller;

    this.clientLimits.setLoading(false);

    return this.settingsGeneration;
  }

  private async loadSettings(mac: string, registered: boolean, generation: number): Promise<void> {
    const abortSignal = this.settingsAbortController?.signal;

    if (abortSignal === undefined) {
      return;
    }

    try {
      const read = await this.readSettings(mac, registered, abortSignal);

      if (!this.isCurrentSettings(generation, abortSignal)) {
        return;
      }

      this.applySettingsRead(mac, read);
      this.loadState.set('ready');
    } catch (error: unknown) {
      if (this.isCurrentSettings(generation, abortSignal)) {
        this.loadError = error instanceof Error ? error.message : this.t('drawer.client-settings-load-failed');

        this.clientLimits.setError();
        this.loadState.set('error');
      }
    }
  }

  private async readSettings(
    mac: string,
    registered: boolean,
    abortSignal: AbortSignal,
  ): Promise<ClientSettingsRead> {
    const queries: Parameters<PluginRciManager['query']>[0] = [
      {path: 'show.sc.ip.dhcp.host'},
      {path: 'show.interface'},
    ];

    if (registered) {
      queries.push(
        {path: 'show.sc.mws.zone'},
        {path: 'show.sc.interface'},
        {path: 'show.identification'},
      );
    }

    const responses = await this.rci.query(queries, {signal: abortSignal});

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

    return {
      staticIp: parseClientStaticIp(dhcp, mac) ?? '',
      lanNetworks,
      limits: registered ? this.clientLimits.parseInitialRead(responses.slice(2), bridge, mac) : null,
    };
  }

  private applySettingsRead(mac: string, read: ClientSettingsRead): void {
    this.baselineStaticIp = read.staticIp;
    this.staticIpDraft = read.staticIp;
    this.lanNetworks = read.lanNetworks;

    this.clientLimits.applyInitialRead(mac, read.limits);
  }

  private topologyNodeCount(): number {
    const stack = [...this.data.roots()];
    let count = 0;

    while (stack.length > 0) {
      const node = stack.pop();

      if (node === undefined || node.deleted) {
        continue;
      }

      count += 1;

      stack.push(...node.children.map(({node: child}) => child));
    }

    return count;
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
