import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  ElementRef,
  Injector,
  type OnDestroy,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import {
  type ClientApplyResult,
  type ClientChange,
  type ClientIssue,
  type ClientSettings,
  ClientWriteError,
  type OverlayService,
  type PluginClients,
  type PluginToasts,
  type Translator,
} from '@mndw/sdk';
import type {MndwInput} from '@mndw/ui';
import {ClientLimitsComponent} from './client-limits.component';
import {ClientLimitsStore} from './client-limits.store';
import type {ClientDetails} from '../../client-details-source';
import {connectionLabelKey} from '../../domain/mws/client-connection';
import {DASH, formatUptime} from '../../format';
import {ClientZonesStore} from '../../services/client-zones.store';
import {MwsDataService} from '../../services/mws-data.service';
import {DEVICE_CLIENTS, OVERLAY, PLUGIN_TOASTS, TRANSLATOR} from '../../tokens';

type ClientSettingsLoadState = 'loading' | 'ready' | 'error';
type Tone = 'success' | 'warning' | 'error';

type ClientSaveResult =
  | {kind: 'none'}
  | {kind: 'unconfirmed'; fields: readonly string[]}
  | {kind: 'refused'; partial: boolean; staleNodes: boolean; deviceText: string}
  | {kind: 'no-answer'};

/** The text of a refusal the host wrote itself, not the device. */
const HOST_CHANGE_FALLBACK = 'The device refused this change.';

/** Entries are left and none is a node of the Wi-Fi System: the client may be allowed nowhere. */
function leavesNoNode(settings: ClientSettings | null): boolean {
  const wifi = settings?.wifi ?? null;

  if (wifi === null || wifi.nodes.length === 0) {
    return false;
  }

  const live = new Set(wifi.availableNodes.map(({cid}) => cid.toLowerCase()));

  return wifi.nodes.every((cid) => !live.has(cid.toLowerCase()));
}

function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as {name?: unknown}).name === 'AbortError';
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
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly injector = inject(Injector);
  private readonly translator = inject<Translator>(TRANSLATOR);
  private readonly overlay = inject<OverlayService>(OVERLAY);
  private readonly clients = inject<PluginClients>(DEVICE_CLIENTS);
  private readonly toasts = inject<PluginToasts>(PLUGIN_TOASTS);
  private readonly data = inject(MwsDataService);
  private readonly clientZones = inject(ClientZonesStore);
  private readonly limits = inject(ClientLimitsStore);
  private mac: string | null = null;
  private generation = 0;
  private loading: AbortController | null = null;
  private destroyed = false;
  /** A write got no answer, so the device may or may not hold it. */
  protected readonly uncertain = signal(false);

  public readonly details = input<ClientDetails | null>(null);
  protected readonly connectionLabelKey = connectionLabelKey;
  protected readonly loadState = signal<ClientSettingsLoadState>('loading');
  protected readonly settings = signal<ClientSettings | null>(null);
  protected readonly nameDraft = signal('');
  protected readonly staticIpDraft = signal('');
  protected readonly pending = signal(false);
  protected readonly saveSuccess = signal(false);
  /** The writes are in but the device did not save them: they are lost at the next restart. */
  protected readonly notSaved = signal(false);
  protected readonly result = signal<ClientSaveResult>({kind: 'none'});
  protected readonly registered = computed(() => (this.settings()?.name ?? null) !== null);
  protected readonly fieldChanges = computed<readonly {field: 'name' | 'fixed-ip' | 'wifi'; change: ClientChange}[]>(
    () => {
      const settings = this.settings();

      if (settings === null) {
        return [];
      }

      const name = this.nameDraft().trim();
      const ip = this.staticIpDraft().trim();
      const list: {field: 'name' | 'fixed-ip' | 'wifi'; change: ClientChange}[] = [];

      if (name !== (settings.name ?? '').trim()) {
        list.push({field: 'name', change: {kind: 'name', name: name === '' ? null : name}});
      }

      if (ip !== (settings.fixedIp ?? '').trim()) {
        list.push({field: 'fixed-ip', change: {kind: 'fixed-ip', ip: ip === '' ? null : ip}});
      }

      // A client without a name has no Wi-Fi limits, so a name being removed takes the limits with it.
      if (name !== '') {
        list.push(...this.limits.changes().map((change) => ({field: 'wifi' as const, change})));
      }

      return list;
    },
  );
  protected readonly issues = computed<readonly ClientIssue[]>(() => {
    const settings = this.settings();
    const changes = this.fieldChanges().map(({change}) => change);

    return settings === null || this.mac === null || changes.length === 0
      ? []
      : this.clients.validate(this.mac, changes, settings);
  });
  protected readonly nameError = computed(() => {
    const code = this.issueFor('name')?.code;

    return code === undefined ? '' : this.t('drawer.client-name-too-long');
  });
  protected readonly staticIpError = computed(() => {
    const issue = this.issueFor('fixed-ip');

    if (issue === undefined) {
      return '';
    }

    const networks = issue.networks ?? this.settings()?.lanNetworks.map(({network}) => network) ?? [];

    return networks.length === 0
      ? this.t('drawer.client-static-ip-network-unavailable')
      : this.t('drawer.client-static-ip-invalid', {network: networks.join(', ')});
  });
  protected readonly noNodesSelected = computed(() => this.issues().some(({code}) => code === 'NO_NODES'));
  protected readonly canSave = computed(() =>
    this.loadState() === 'ready'
    && !this.pending()
    && this.fieldChanges().length > 0
    && this.issues().length === 0
  );
  protected readonly message = computed(() => this.messageOf(this.result()));
  protected readonly showLimitsSection = computed(() =>
    this.registered()
    && (this.limits.hasMultipleNodes() || (this.limits.state() !== 'ready' && this.topologyNodeCount() > 1))
  );
  protected readonly showUnregisteredLine = computed(() => !this.registered() && this.topologyNodeCount() > 1);

  public constructor() {
    effect(() => {
      this.observeDetails(this.details());
    });
  }

  public ngOnDestroy(): void {
    this.destroyed = true;

    this.loading?.abort();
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
    this.nameDraft.set((event.currentTarget as MndwInput).value);
    this.forgetOutcome();
  }

  protected onStaticIpInput(event: Event): void {
    this.staticIpDraft.set((event.currentTarget as MndwInput).value);
    this.forgetOutcome();
  }

  protected cancelDisabled(): boolean {
    return this.pending() || this.loadState() !== 'ready' || this.fieldChanges().length === 0;
  }

  protected cancelChanges(): void {
    const settings = this.settings();

    if (settings === null || this.cancelDisabled()) {
      return;
    }

    this.nameDraft.set(settings.name ?? '');
    this.staticIpDraft.set(settings.fixedIp ?? '');
    this.limits.clearDraftsToSnapshot();
    this.forgetOutcome();
  }

  protected retrySettings(): void {
    if (this.mac !== null && !this.pending()) {
      this.load(this.mac, false);
    }
  }

  protected retryClientLimits(): void {
    if (this.mac !== null && !this.pending()) {
      this.load(this.mac, true);
    }
  }

  public async saveSettings(): Promise<void> {
    const current = this.details();
    const settings = this.settings();

    if (current === null || settings === null || !this.canSave()) {
      return;
    }

    const mac = current.client.mac;
    const generation = this.generation;
    const changes = this.fieldChanges().map(({change}) => change);

    this.pending.set(true);

    try {
      if (!(await this.confirmChanges(changes, current)) || generation !== this.generation) {
        return;
      }

      this.forgetOutcome();

      let applied: ClientApplyResult;

      try {
        // No signal: closing the drawer must not drop the answer of a write that is already on its way.
        applied = await this.clients.apply(mac, changes);
      } catch (error: unknown) {
        this.data.refreshNow();
        this.handleError(error, mac, generation, changes);

        return;
      }

      this.data.refreshNow();

      await this.handleApplied(applied, mac, generation);
    } finally {
      if (generation === this.generation) {
        this.pending.set(false);
      }
    }
  }

  protected async saveAgain(): Promise<void> {
    const mac = this.mac;
    const generation = this.generation;

    if (mac === null || this.pending()) {
      return;
    }

    this.pending.set(true);

    try {
      const hadFocus = document.activeElement === this.host.querySelector('[data-action="save-again"]');

      if (await this.saveOnly(mac, generation)) {
        this.savedOutcome(mac, generation);

        if (hadFocus) {
          this.focusSave(generation);
        }
      }
    } finally {
      if (generation === this.generation) {
        this.pending.set(false);
      }
    }
  }

  private issueFor(field: 'name' | 'fixed-ip'): ClientIssue | undefined {
    const index = this.fieldChanges().findIndex((entry) => entry.field === field);

    return index === -1 ? undefined : this.issues().find((issue) => issue.change === index);
  }

  private fieldLabel(field: string): string {
    return field === 'name' ? this.t('drawer.client-name-field') : field;
  }

  private messageOf(result: ClientSaveResult): string {
    switch (result.kind) {
      case 'unconfirmed':
        return this.t(
          'drawer.client-unconfirmed',
          {fields: result.fields.map((field) => this.fieldLabel(field)).join(', ')},
        );
      case 'refused': {
        const base = this.t(
          result.staleNodes
            ? 'client-limits.zone-clear-failed'
            : result.partial
            ? 'edit-dialog.save-partial'
            : 'drawer.client-settings-save-failed',
        );

        return result.deviceText === '' ? base : `${base} ${result.deviceText}`;
      }
      case 'no-answer':
        return this.t('drawer.client-no-answer');
      default:
        return '';
    }
  }

  private forgetOutcome(): void {
    this.saveSuccess.set(false);
    this.result.set({kind: 'none'});
  }

  private async confirmChanges(changes: readonly ClientChange[], current: ClientDetails): Promise<boolean> {
    const nodes = changes.find((change) => change.kind === 'wifi-nodes')?.nodes;
    const here = current.connected
      ? this.limits.nodes().find(({mac}) => mac === current.node.mac.toLowerCase())
      : undefined;

    if (
      nodes !== undefined
      && nodes !== 'all'
      && here !== undefined
      && current.client.connection !== 'wired'
      && !nodes.includes(here.cid)
    ) {
      const confirmed = await this.overlay.confirm({
        title: this.t('client-limits.confirm-title'),
        message: this.t('client-limits.leaves-current', {node: here.name}),
        confirmLabel: this.t('client-limits.confirm'),
        cancelLabel: this.t('drawer.cancel'),
      });

      if (!confirmed) {
        return false;
      }
    }

    if (changes.some((change) => change.kind === 'name' && change.name === null)) {
      return await this.overlay.confirm({
        title: this.t('drawer.client-clear-name-title'),
        message: this.t('drawer.client-clear-name-message'),
        confirmLabel: this.t('drawer.client-clear-name-confirm'),
        cancelLabel: this.t('drawer.cancel'),
        danger: true,
      });
    }

    return true;
  }

  private async handleApplied(applied: ClientApplyResult, mac: string, generation: number): Promise<void> {
    if (applied.kind === 'unchanged') {
      // The device already holds these values. Whatever an earlier write left unsaved is saved first.
      if ((this.uncertain() || this.notSaved()) && !(await this.saveOnly(mac, generation))) {
        return;
      }

      await this.adoptDeviceSettings(mac, generation);
      this.savedOutcome(mac, generation);

      return;
    }

    this.takeSettings(applied.settings, mac, generation, 'written');

    if (applied.kind === 'written-not-reread' || applied.unconfirmed.length === 0) {
      this.savedOutcome(mac, generation);

      return;
    }

    const result: ClientSaveResult = {kind: 'unconfirmed', fields: applied.unconfirmed.flatMap(({fields}) => fields)};

    this.conclude(
      mac,
      generation,
      'warning',
      this.messageOf(result),
      () => {
        this.configurationSaved();
        this.result.set(result);
      },
    );
  }

  /** What the device has now: after an answer of `unchanged` the drawer shows it, as it does after a write. */
  private async adoptDeviceSettings(mac: string, generation: number): Promise<void> {
    try {
      this.takeSettings(await this.clients.settings(mac), mac, generation, 'written');
    } catch {
      // The drawer keeps what it shows; the device holds these values anyway.
    }
  }

  /** Saves the configuration alone; true when the device did. */
  private async saveOnly(mac: string, generation: number): Promise<boolean> {
    try {
      await this.clients.save();

      return true;
    } catch (error: unknown) {
      this.handleError(error, mac, generation);

      return false;
    }
  }

  private savedOutcome(mac: string, generation: number): void {
    this.conclude(
      mac,
      generation,
      'success',
      this.t('drawer.client-settings-saved'),
      () => {
        this.configurationSaved();
        this.result.set({kind: 'none'});
        this.saveSuccess.set(true);
      },
    );
  }

  /** The device saved its configuration: nothing written before is waiting any more. */
  private configurationSaved(): void {
    this.uncertain.set(false);
    this.notSaved.set(false);
  }

  /** `sent`: the changes of the failed apply; absent for a save alone. */
  private handleError(error: unknown, mac: string, generation: number, sent?: readonly ClientChange[]): void {
    if (!(error instanceof ClientWriteError) || error.code === 'NO_ANSWER') {
      // The session ended, or the request failed, before the write was answered: the device may hold it.
      if (error instanceof ClientWriteError && error.settings !== null) {
        this.takeSettings(error.settings, mac, generation, 'unknown');
      }

      this.conclude(
        mac,
        generation,
        'error',
        this.t('drawer.client-no-answer'),
        () => {
          this.uncertain.update((value) => value || sent !== undefined);

          this.notSaved.update((value) => value || sent === undefined);
          this.result.set({kind: 'no-answer'});
        },
      );

      return;
    }

    if (error.code === 'NOT_SAVED') {
      if (error.settings !== null) {
        this.takeSettings(error.settings, mac, generation, 'written');
      }

      this.conclude(
        mac,
        generation,
        'warning',
        this.t('drawer.client-not-saved'),
        () => {
          this.notSaved.set(true);
          this.result.set({kind: 'none'});
        },
      );

      return;
    }

    if (error.settings !== null) {
      this.takeSettings(error.settings, mac, generation, error.code === 'REFUSED' ? 'refused' : 'rejected');
    }

    this.refused(error, mac, generation, sent);
  }

  private refused(
    error: ClientWriteError,
    mac: string,
    generation: number,
    sent: readonly ClientChange[] | undefined,
  ): void {
    const saveFailed = error.failures.some(({change}) => change === 'save');
    const failures = error.failures.filter(({change}) => change !== 'save');
    const nodesRefused = failures.some(({change}) => sent?.[Number(change)]?.kind === 'wifi-nodes');
    const partial = error.code === 'REFUSED' && sent !== undefined
      && (sent.length > new Set(failures.map(({change}) => change)).size || nodesRefused);
    const deviceText = [
      ...new Set(
        failures
          .map(({message}) => message.trim())
          .filter((message) => message !== '' && message !== HOST_CHANGE_FALLBACK),
      ),
    ].join(' ');
    const result: ClientSaveResult = {kind: 'refused', partial,
      staleNodes: nodesRefused && leavesNoNode(error.settings), deviceText};
    const text = this.messageOf(result);

    this.conclude(
      mac,
      generation,
      'error',
      partial && saveFailed ? `${text} ${this.t('drawer.client-not-saved')}` : text,
      () => {
        if (error.code === 'REFUSED' && !saveFailed) {
          this.configurationSaved();
        } else if (partial && saveFailed) {
          this.notSaved.set(true);
        }

        this.result.set(result);
      },
    );
  }

  /**
   * The settings of a write. `written`: the device took everything; the drawer shows them as they are. `refused`: the
   * device took a part; fields the person did not touch follow the settings, the typed ones stay. `unknown`: no answer,
   * the settings are from before the write and the table reads again. `rejected`: nothing was sent. The table is given
   * the nodes of `written` and `refused`; with no Wi-Fi part the client's mark goes without a read, because the device
   * clears what is left of the client a little after its answer.
   */
  private takeSettings(
    next: ClientSettings,
    mac: string,
    generation: number,
    kind: 'written' | 'refused' | 'unknown' | 'rejected',
  ): void {
    if (kind === 'unknown') {
      this.clientZones.refresh();
    } else if (kind !== 'rejected') {
      this.clientZones.remember(mac, next.wifi?.nodes ?? []);
    }

    if (this.isCurrent(generation)) {
      this.useSettings(next, kind === 'written');
    }
  }

  /** `replace`: every field takes the device's value, the controls were locked during the write. */
  private useSettings(next: ClientSettings, replace: boolean): void {
    const previous = this.settings();

    if (replace || previous === null || this.nameDraft().trim() === (previous.name ?? '').trim()) {
      this.nameDraft.set(next.name ?? '');
    }

    if (replace || previous === null || this.staticIpDraft().trim() === (previous.fixedIp ?? '').trim()) {
      this.staticIpDraft.set(next.fixedIp ?? '');
    }

    this.settings.set(next);
    this.limits.use(next, previous !== null && !replace);
    this.readSegmentLabels();
  }

  /** The names of the segments are not in the client's own networks; they come with the first two segments. */
  private readSegmentLabels(): void {
    if (this.limits.needsSegmentLabels()) {
      void this.limits.readSegmentLabels((this.loading ?? new AbortController()).signal);
    }
  }

  /** Shows the outcome in the drawer; when the drawer has moved on or closed, tells it in a toast instead. */
  private conclude(mac: string, generation: number, tone: Tone, message: string, show: () => void): void {
    if (this.isCurrent(generation)) {
      show();
    } else {
      this.toasts[tone](message, {key: `client-settings-${mac}`});
    }
  }

  /** After "Save again" worked its button is gone and the focus, if it was there, would fall to the page: Save takes it. */
  private focusSave(generation: number): void {
    if (!this.isCurrent(generation)) {
      return;
    }

    afterNextRender(
      () => {
        const active = document.activeElement;

        if (active === null || active === document.body) {
          this.host.querySelector<HTMLElement>('[data-action="save-settings"]')?.focus();
        }
      },
      {injector: this.injector},
    );
  }

  private isCurrent(generation: number): boolean {
    return generation === this.generation && !this.destroyed;
  }

  private observeDetails(details: ClientDetails | null): void {
    if (details === null || this.mac === details.client.mac) {
      return;
    }

    untracked(() => this.load(details.client.mac, false));
  }

  private load(mac: string, keepDrafts: boolean): void {
    if (this.destroyed) {
      return;
    }

    this.loading?.abort();

    const controller = new AbortController();

    this.loading = controller;

    this.limits.setLoading();

    if (!keepDrafts) {
      this.generation += 1;
      this.mac = mac;

      this.settings.set(null);
      this.nameDraft.set('');
      this.staticIpDraft.set('');
      this.pending.set(false);
      this.notSaved.set(false);

      this.uncertain.set(false);

      this.forgetOutcome();
      this.loadState.set('loading');
    }

    void this.read(mac, controller, keepDrafts);
  }

  private async read(mac: string, controller: AbortController, keepDrafts: boolean): Promise<void> {
    try {
      const settings = await this.clients.settings(mac, {signal: controller.signal});

      if (controller.signal.aborted) {
        return;
      }

      this.useSettings(settings, false);
      this.loadState.set('ready');
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        return;
      }

      if (!isAbortError(error)) {
        console.warn('[mws-page] client settings read failed', error);
      }

      this.limits.setError();

      if (!keepDrafts) {
        this.loadState.set('error');
      }
    }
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
}
