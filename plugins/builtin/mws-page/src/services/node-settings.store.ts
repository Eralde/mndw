import {Injectable, signal} from '@angular/core';
import {type MwsPortRole, sortedBands} from '../api/mws-rci-write';
import type {
  NodeEditNetworkBands,
  NodeEditPortRole,
  NodeEditSegment,
  NodeEditState as ParsedNodeEditState,
} from '../api/node-edit-state';

/** What `parseNodeEditState` returns. `networkBands` may be left out where the networks do not matter. */
export type NodeEditState = ParsedNodeEditState & {networkBands?: NodeEditNetworkBands[]};

export interface NodeEditDraft extends ParsedNodeEditState {
  name: string;
  /** Only networks with at least one band switched off on this extender, sorted by network id. */
  networkBands: NodeEditNetworkBands[];
}

export type NodeSettingsSegment = NodeEditSegment;

export type NodeSettingsNetworkStatus = 'active' | 'off' | 'schedule';

/** One Wi-Fi network of the controller, as the settings list it: names and status only, never a key. */
export interface NodeSettingsNetwork {
  id: string;
  name: string;
  status: NodeSettingsNetworkStatus;
}

export type NodeSettingsNetworksState = 'idle' | 'loading' | 'ready' | 'error';

export interface NodeSettingsNetworks {
  state: Exclude<NodeSettingsNetworksState, 'loading'>;
  networks: NodeSettingsNetwork[];
}

const NETWORK_FIELD_PREFIX = 'network-';

export function networkField(wlan: string): string {
  return `${NETWORK_FIELD_PREFIX}${wlan}`;
}

function isNetworkField(field: string): boolean {
  return field.startsWith(NETWORK_FIELD_PREFIX);
}

export interface NodeSettingsFieldState {
  saving: boolean;
  error: string | null;
  success: boolean;
}

export type NodeSettingsLoadState = 'idle' | 'loading' | 'ready' | 'error';
export type NodeSettingsSegmentsState = 'idle' | 'loading' | 'ready' | 'error';
export type NodeSettingsReconciliationState = 'idle' | 'loading' | 'error';

const INITIAL_FIELD_STATE: NodeSettingsFieldState = {saving: false, error: null, success: false};

function cloneRole(role: MwsPortRole): MwsPortRole {
  return typeof role === 'string' ? role : {segment: role.segment};
}

function clonePortRoles(roles: readonly NodeEditPortRole[]): NodeEditPortRole[] {
  return roles.map((entry) => ({port: entry.port, role: cloneRole(entry.role)}));
}

function normalizeNetworkBands(entries: readonly NodeEditNetworkBands[]): NodeEditNetworkBands[] {
  const byWlan = new Map<string, string[]>();

  for (const entry of entries) {
    byWlan.set(entry.wlan, sortedBands([...(byWlan.get(entry.wlan) ?? []), ...entry.disabledBands]));
  }

  return [...byWlan]
    .filter(([, bands]) => bands.length > 0)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([wlan, disabledBands]) => ({wlan, disabledBands}));
}

function disabledBandsOf(entries: readonly NodeEditNetworkBands[], wlan: string): string[] {
  return entries.find((entry) => entry.wlan === wlan)?.disabledBands ?? [];
}

function withNetworkBands(
  entries: readonly NodeEditNetworkBands[],
  wlan: string,
  disabledBands: readonly string[],
): NodeEditNetworkBands[] {
  return normalizeNetworkBands([...entries.filter((entry) => entry.wlan !== wlan), {wlan,
    disabledBands: [...disabledBands]}]);
}

function sameNetworkBands(left: readonly NodeEditNetworkBands[], right: readonly NodeEditNetworkBands[]): boolean {
  const wlans = new Set([...left, ...right].map((entry) => entry.wlan));

  return [...wlans].every((wlan) => {
    const leftBands = disabledBandsOf(left, wlan);
    const rightBands = disabledBandsOf(right, wlan);

    return leftBands.length === rightBands.length && leftBands.every((band, index) => band === rightBands[index]);
  });
}

function cloneDraft(draft: NodeEditDraft): NodeEditDraft {
  return {
    name: draft.name,
    staticIpEnabled: draft.staticIpEnabled,
    staticIp: draft.staticIp,
    updateChannel: draft.updateChannel,
    portRoles: clonePortRoles(draft.portRoles),
    networkBands: normalizeNetworkBands(draft.networkBands),
  };
}

function draftFromState(name: string, state: NodeEditState): NodeEditDraft {
  return {
    name,
    staticIpEnabled: state.staticIpEnabled,
    staticIp: state.staticIp,
    updateChannel: state.updateChannel,
    portRoles: clonePortRoles(state.portRoles),
    networkBands: normalizeNetworkBands(state.networkBands ?? []),
  };
}

function sameRole(left: MwsPortRole | undefined, right: MwsPortRole | undefined): boolean {
  if (left === right) {
    return true;
  }

  return typeof left === 'object'
    && left !== null
    && typeof right === 'object'
    && right !== null
    && left.segment === right.segment;
}

function sameDraft(left: NodeEditDraft, right: NodeEditDraft): boolean {
  if (
    left.name !== right.name
    || left.staticIpEnabled !== right.staticIpEnabled
    || left.staticIp !== right.staticIp
    || left.updateChannel !== right.updateChannel
    || left.portRoles.length !== right.portRoles.length
    || !sameNetworkBands(left.networkBands, right.networkBands)
  ) {
    return false;
  }

  const rightRoles = new Map(right.portRoles.map((entry) => [entry.port, entry.role]));

  return left.portRoles.every((entry) => sameRole(entry.role, rightRoles.get(entry.port)));
}

function updateDraftField(draft: NodeEditDraft, field: string, source: NodeEditDraft): NodeEditDraft {
  if (field === 'name') {
    return {...draft, name: source.name};
  }

  if (field === 'static-ip') {
    return {...draft, staticIpEnabled: source.staticIpEnabled, staticIp: source.staticIp};
  }

  if (field === 'update-channel') {
    return {...draft, updateChannel: source.updateChannel};
  }

  if (isNetworkField(field)) {
    const wlan = field.slice(NETWORK_FIELD_PREFIX.length);

    return {...draft,
      networkBands: withNetworkBands(draft.networkBands, wlan, disabledBandsOf(source.networkBands, wlan))};
  }

  if (field.startsWith('port-')) {
    const port = Number(field.slice('port-'.length));
    const sourceRole = source.portRoles.find((entry) => entry.port === port);

    return {
      ...draft,
      portRoles: sourceRole === undefined
        ? draft.portRoles
        : draft.portRoles.some((entry) => entry.port === port)
        ? draft.portRoles.map((entry) => entry.port === port ? {port, role: cloneRole(sourceRole.role)} : entry)
        : [...draft.portRoles, {port, role: cloneRole(sourceRole.role)}].sort((left, right) => left.port - right.port),
    };
  }

  return draft;
}

@Injectable()
export class NodeSettingsStore {
  public readonly baseline = signal<NodeEditDraft | null>(null);
  public readonly draft = signal<NodeEditDraft | null>(null);
  public readonly segments = signal<NodeSettingsSegment[]>([]);
  public readonly loadState = signal<NodeSettingsLoadState>('idle');
  public readonly loadError = signal<string | null>(null);
  public readonly segmentsState = signal<NodeSettingsSegmentsState>('idle');
  public readonly fieldStates = signal<Record<string, NodeSettingsFieldState>>({});
  public readonly reconciliation = signal<NodeSettingsReconciliationState>('idle');
  public readonly reconciliationError = signal<string | null>(null);
  public readonly networks = signal<NodeSettingsNetwork[]>([]);
  public readonly networksState = signal<NodeSettingsNetworksState>('idle');
  private reconciliationFields = new Map<string, NodeEditDraft>();

  public initialize(
    name: string,
    state: NodeEditState,
    segments: readonly NodeSettingsSegment[],
    networks: NodeSettingsNetworks = {state: 'idle', networks: []},
  ): void {
    const initial = draftFromState(name, state);

    this.baseline.set(cloneDraft(initial));
    this.draft.set(cloneDraft(initial));
    this.segments.set(segments.map((segment) => ({...segment})));
    this.setNetworks(networks);
    this.loadState.set('ready');
    this.loadError.set(null);
    this.segmentsState.set('ready');
    this.fieldStates.set({});
    this.reconciliation.set('idle');
    this.reconciliationError.set(null);
  }

  public beginLoad(): void {
    this.loadState.set('loading');
    this.loadError.set(null);
    this.segmentsState.set('loading');
  }

  public failLoad(message: string): void {
    this.loadState.set('error');
    this.loadError.set(message);
    this.segmentsState.set('error');
  }

  public setName(name: string): void {
    this.updateDraft((draft) => ({...draft, name}));
  }

  public setStaticIpEnabled(enabled: boolean): void {
    this.updateDraft((draft) => ({...draft, staticIpEnabled: enabled}));
  }

  public setStaticIp(ip: string): void {
    this.updateDraft((draft) => ({...draft, staticIp: ip}));
  }

  public setUpdateChannel(channel: string | null): void {
    this.updateDraft((draft) => ({...draft, updateChannel: channel}));
  }

  /** Switches one band of one network on or off for this extender in the draft. */
  public setNetworkBand(wlan: string, band: string, enabled: boolean): void {
    this.updateDraft((draft) => {
      const disabled = disabledBandsOf(draft.networkBands, wlan).filter((entry) => entry !== band);

      return {...draft,
        networkBands: withNetworkBands(draft.networkBands, wlan, enabled ? disabled : [...disabled, band])};
    });
  }

  /** Bands the network is switched off on, in the draft (`baseline: true`: as last read). */
  public networkDisabledBands(wlan: string, baseline = false): string[] {
    const source = baseline ? this.baseline() : this.draft();

    return source === null ? [] : [...disabledBandsOf(source.networkBands, wlan)];
  }

  public beginNetworksLoad(): void {
    this.networksState.set('loading');
  }

  public setNetworks(networks: NodeSettingsNetworks): void {
    this.networks.set(networks.networks.map((network) => ({...network})));
    this.networksState.set(networks.state);
  }

  public setPortRole(port: number, role: MwsPortRole): void {
    this.updateDraft((draft) => ({
      ...draft,
      portRoles: draft.portRoles.some((entry) => entry.port === port)
        ? draft.portRoles.map((entry) => entry.port === port ? {port, role: cloneRole(role)} : entry)
        : [...draft.portRoles, {port, role: cloneRole(role)}].sort((left, right) => left.port - right.port),
    }));
  }

  public hasChanges(): boolean {
    const baseline = this.baseline();
    const draft = this.draft();

    return baseline !== null && draft !== null && !sameDraft(baseline, draft);
  }

  public fieldDirty(field: string): boolean {
    const baseline = this.baseline();
    const draft = this.draft();

    if (baseline === null || draft === null) {
      return false;
    }

    return !sameDraft(updateDraftField(cloneDraft(baseline), field, draft), baseline)
      || !sameDraft(updateDraftField(cloneDraft(draft), field, baseline), draft);
  }

  public fieldState(field: string): NodeSettingsFieldState {
    return this.fieldStates()[field] ?? INITIAL_FIELD_STATE;
  }

  public markSaving(field: string): void {
    this.setFieldState(field, {saving: true, error: null, success: false});
  }

  public commit(field: string): void {
    const baseline = this.baseline();
    const draft = this.draft();

    if (baseline === null || draft === null) {
      return;
    }

    this.baseline.set(updateDraftField(cloneDraft(baseline), field, draft));
    this.setFieldState(field, {saving: false, error: null, success: true});
  }

  public fail(field: string, error: string): void {
    this.setFieldState(field, {saving: false, error, success: false});
  }

  public clearField(field: string): void {
    this.setFieldState(field, INITIAL_FIELD_STATE);
  }

  public resetDraft(): void {
    const baseline = this.baseline();

    if (baseline === null || this.reconciliation() !== 'idle') {
      return;
    }

    this.draft.set(cloneDraft(baseline));
    this.fieldStates.set({});
  }

  public beginReconciliation(fields: readonly string[] = []): void {
    const draft = this.draft();

    this.reconciliationFields = draft === null
      ? new Map()
      : new Map(fields.map((field) => [field, cloneDraft(draft)]));

    this.reconciliation.set('loading');
    this.reconciliationError.set(null);
  }

  /** Whether the re-read state holds every requested field, without changing anything. */
  public confirms(name: string, state: NodeEditState): boolean {
    const confirmed = draftFromState(name, state);

    return [...this.reconciliationFields].every(([field, requested]) => this.matches(confirmed, field, requested));
  }

  public reconcile(
    name: string,
    state: NodeEditState,
    segments: readonly NodeSettingsSegment[],
    networks?: NodeSettingsNetworks,
  ): void {
    const baseline = this.baseline();
    const draft = this.draft();

    if (baseline === null || draft === null) {
      this.endReconciliation('No settings baseline is available.');

      return;
    }

    const confirmed = draftFromState(name, state);
    let nextBaseline = cloneDraft(baseline);
    let nextDraft = cloneDraft(draft);
    let allConfirmed = true;

    for (const [field, requested] of this.reconciliationFields) {
      const matched = this.matches(confirmed, field, requested);

      // A network is written with several commands, so after a partial failure the device holds a third state. The
      // re-read is the truth for it, whether or not it equals the request.
      if (matched || isNetworkField(field)) {
        nextBaseline = updateDraftField(nextBaseline, field, confirmed);
        nextDraft = updateDraftField(nextDraft, field, confirmed);
      }

      if (matched) {
        this.setFieldState(field, {saving: false, error: null, success: true});
      } else {
        allConfirmed = false;

        if (this.fieldState(field).success) {
          this.clearField(field);
        }
      }
    }

    this.baseline.set(nextBaseline);
    this.draft.set(nextDraft);
    this.segments.set(segments.map((segment) => ({...segment})));

    if (networks !== undefined) {
      this.setNetworks(networks);
    }

    this.loadState.set('ready');
    this.segmentsState.set('ready');

    this.reconciliationFields = new Map();

    this.endReconciliation(allConfirmed ? null : 'The device did not confirm every requested setting.');
  }

  public endReconciliation(error: string | null = null): void {
    this.reconciliation.set(error === null ? 'idle' : 'error');
    this.reconciliationError.set(error);
  }

  public retryReconciliation(): void {
    if (this.reconciliation() === 'error') {
      this.reconciliation.set('loading');
      this.reconciliationError.set(null);
    }
  }

  private matches(confirmed: NodeEditDraft, field: string, requested: NodeEditDraft): boolean {
    return sameDraft(updateDraftField(cloneDraft(confirmed), field, requested), confirmed);
  }

  private updateDraft(update: (draft: NodeEditDraft) => NodeEditDraft): void {
    const draft = this.draft();

    if (draft !== null) {
      this.draft.set(update(cloneDraft(draft)));
    }
  }

  private setFieldState(field: string, state: NodeSettingsFieldState): void {
    this.fieldStates.update((states) => ({...states, [field]: state}));
  }
}
