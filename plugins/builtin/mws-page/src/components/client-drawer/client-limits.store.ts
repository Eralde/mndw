import {Injectable, computed, inject, signal} from '@angular/core';
import {type PluginRciManager, RciResponseHelper} from '@mndw/sdk';
import {
  type ClientBandChoice,
  type ClientZoneEntry,
  type MacBandRestriction,
  type WritableClientBandChoice,
  clientBandChoice,
  dualBandSegments,
  parseControllerCid,
  parseMacBandRestrictions,
  parseZoneEntries,
  zoneCidsForMac,
} from '../../api/client-wifi-limits';
import {nodeEditInterfaceEntries} from '../../api/node-edit-state';
import type {MwsNode} from '../../domain/mws/mws.types';
import {MwsDataService} from '../../services/mws-data.service';
import {type ClientSettingsChanges, type MwsWriteResult} from '../../services/mws-write.service';
import {WlanConfigStore} from '../../services/wlan-config.store';
import {RCI_MANAGER} from '../../tokens';

export type ClientLimitsLoadState = 'loading' | 'ready' | 'error';

export interface ClientLimitNode {
  cid: string;
  name: string;
  mac: string;
  isOnline: boolean;
}

export interface ClientLimitsSnapshot {
  controllerCid: string | null;
  nodes: ClientLimitNode[];
  storedCids: string[];
  restrictions: MacBandRestriction[];
}

export interface ClientLimitsRead {
  state: ClientLimitsLoadState;
  snapshot: ClientLimitsSnapshot | null;
  segmentLabels: Map<string, string>;
}

export interface ExpectedClientLimits {
  zone: readonly string[] | null;
  bands: ReadonlyMap<string, WritableClientBandChoice>;
}

export interface ClientBandSegment {
  id: string;
  label: string;
  choice: ClientBandChoice;
}

const CLIENT_LIMITS_RECONCILE_RETRY_DELAY_MS = 2_000;

export function abortableDelay(milliseconds: number, abortSignal: AbortSignal): Promise<void> {
  if (abortSignal.aborted) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const timer: {handle: ReturnType<typeof setTimeout> | null} = {handle: null};
    const onAbort = (): void => {
      if (timer.handle !== null) {
        clearTimeout(timer.handle);
      }

      abortSignal.removeEventListener('abort', onAbort);
      resolve();
    };

    timer.handle = setTimeout(
      () => {
        abortSignal.removeEventListener('abort', onAbort);
        resolve();
      },
      milliseconds,
    );

    abortSignal.addEventListener('abort', onAbort, {once: true});
  });
}

export function sameValues(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }

  const counts = new Map<string, number>();

  for (const value of left) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }

  for (const value of right) {
    const count = counts.get(value);

    if (count === undefined) {
      return false;
    }

    if (count === 1) {
      counts.delete(value);
    } else {
      counts.set(value, count - 1);
    }
  }

  return counts.size === 0;
}

export function snapshotSelectedCids(snapshot: ClientLimitsSnapshot | null): string[] {
  if (snapshot?.controllerCid === null || snapshot === null) {
    return [];
  }

  const nodeCids = snapshot.nodes.map(({cid}) => cid);

  if (snapshot.storedCids.length === 0) {
    return nodeCids;
  }

  const stored = new Set(snapshot.storedCids);

  return nodeCids.filter((cid) => stored.has(cid));
}

export function limitsMatch(
  limits: ClientLimitsSnapshot | null,
  expected: ExpectedClientLimits,
  mac: string,
): boolean {
  if (limits?.controllerCid === null || limits === null) {
    return expected.zone === null && expected.bands.size === 0;
  }

  if (expected.zone !== null && !sameValues(snapshotSelectedCids(limits), expected.zone)) {
    return false;
  }

  for (const [segment, choice] of expected.bands) {
    if (clientBandChoice(limits.restrictions, segment, mac) !== choice) {
      return false;
    }
  }

  return true;
}

export function buildLimitNodes(controllerCid: string, roots: readonly MwsNode[]): ClientLimitNode[] {
  const rows: MwsNode[] = [];
  const visit = (node: MwsNode): void => {
    if (node.deleted) {
      return;
    }

    rows.push(node);

    for (const child of node.children) {
      visit(child.node);
    }
  };

  for (const root of roots) {
    visit(root);
  }

  rows.sort((left, right) => Number(right.isController) - Number(left.isController));

  return rows.flatMap((node) => {
    const cid = node.isController ? controllerCid : node.cid;

    return cid === null || cid === ''
      ? []
      : [{cid, name: node.name, mac: node.mac, isOnline: node.isOnline}];
  });
}

export function expectedClientLimits(changes: ClientSettingsChanges): ExpectedClientLimits {
  return {
    zone: changes.zone?.chosen ?? null,
    bands: new Map((changes.bands ?? []).map(({segment, next}) => [segment, next])),
  };
}

function isStaleZoneDelete(step: string, currentCids: ReadonlySet<string>): boolean {
  return step.startsWith('zone-delete-') && !currentCids.has(step.slice('zone-delete-'.length));
}

export function failedStaleDelete(result: MwsWriteResult, currentCids: ReadonlySet<string>): boolean {
  return result.steps.some((step) => !step.ok && isStaleZoneDelete(step.step, currentCids));
}

export function staleDeleteOnlyFailure(result: MwsWriteResult, currentCids: ReadonlySet<string>): boolean {
  const failedSteps = result.steps.filter(({ok}) => !ok);

  return failedSteps.length > 0 && failedSteps.every(({step}) => isStaleZoneDelete(step, currentCids));
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function responseHasErrors(value: unknown): boolean {
  return Array.isArray(value)
    ? RciResponseHelper.hasErrors(value as Record<string, unknown>[])
    : RciResponseHelper.hasErrors(record(value));
}

@Injectable()
export class ClientLimitsStore {
  private readonly rci = inject<PluginRciManager>(RCI_MANAGER);
  private readonly data = inject(MwsDataService);
  private readonly wlanConfig = inject(WlanConfigStore);
  private readonly currentMac = signal('');
  private readonly segmentLabels = signal(new Map<string, string>());

  public readonly state = signal<ClientLimitsLoadState>('loading');
  public readonly snapshot = signal<ClientLimitsSnapshot | null>(null);
  public readonly selectedNodeCids = signal<string[]>([]);
  public readonly bandDrafts = signal<Record<string, WritableClientBandChoice>>({});
  public readonly nodes = computed(() => {
    const snapshot = this.snapshot();

    if (snapshot === null) {
      return [];
    }

    const liveNodes = snapshot.controllerCid === null
      ? []
      : buildLimitNodes(snapshot.controllerCid, this.data.roots());
    const onlineByCid = new Map(liveNodes.map(({cid, isOnline}) => [cid, isOnline]));

    return snapshot.nodes.map((node) => ({...node, isOnline: onlineByCid.get(node.cid) ?? false}));
  });
  public readonly hasMultipleNodes = computed(() => {
    const snapshot = this.snapshot();

    return snapshot !== null && snapshot.controllerCid !== null && snapshot.nodes.length > 1;
  });
  public readonly bandSegments = computed<ClientBandSegment[]>(() => {
    const snapshot = this.snapshot();
    const mac = this.currentMac();

    if (snapshot === null || mac === '') {
      return [];
    }

    return dualBandSegments(this.wlanConfig.security()?.networks ?? []).map((id) => ({
      id,
      label: this.segmentLabels().get(id) ?? id,
      choice: clientBandChoice(snapshot.restrictions, id, mac),
    }));
  });
  public readonly multipleSegments = computed(() => this.bandSegments().length > 1);
  public readonly hasChanges = computed(() => {
    const changes = this.changes();

    return changes.zone !== undefined || (changes.bands?.length ?? 0) > 0;
  });

  public applyInitialRead(mac: string, read: ClientLimitsRead | null): void {
    this.currentMac.set(mac);

    if (read === null) {
      this.applyRead({state: 'ready', snapshot: null, segmentLabels: new Map()});

      return;
    }

    this.applyRead(read);
  }

  public setLoading(reset: boolean): void {
    this.state.set('loading');

    if (reset) {
      this.snapshot.set(null);
      this.selectedNodeCids.set([]);
      this.bandDrafts.set({});
    }
  }

  public setError(): void {
    this.state.set('error');
    this.snapshot.set(null);
    this.selectedNodeCids.set([]);
    this.bandDrafts.set({});
  }

  public parseInitialRead(responses: unknown[], interfaceAnswer: unknown, mac: string): ClientLimitsRead {
    const segmentLabels = this.segmentLabelsFrom(interfaceAnswer);

    return {...this.parseLimitsRead(responses, mac), segmentLabels};
  }

  public async reload(mac: string, abortSignal: AbortSignal): Promise<void> {
    this.currentMac.set(mac);
    this.state.set('loading');

    try {
      const read = await this.readClientLimits(mac, abortSignal);

      if (!abortSignal.aborted) {
        this.applyRead(read);
      }
    } catch {
      if (!abortSignal.aborted) {
        this.setError();
      }
    }
  }

  public async reloadAfterSave(
    mac: string,
    abortSignal: AbortSignal,
    expected: ExpectedClientLimits,
    initialRead: ClientLimitsRead | null,
  ): Promise<boolean> {
    this.currentMac.set(mac);

    if (initialRead === null) {
      this.applyInitialRead(mac, null);

      return true;
    }

    this.applyRead(initialRead);

    if (abortSignal.aborted) {
      return false;
    }

    if (expected.zone === null && expected.bands.size === 0) {
      return true;
    }

    if (limitsMatch(initialRead.snapshot, expected, mac)) {
      return true;
    }

    try {
      await abortableDelay(CLIENT_LIMITS_RECONCILE_RETRY_DELAY_MS, abortSignal);

      if (abortSignal.aborted) {
        return false;
      }

      const retry = await this.readClientLimits(mac, abortSignal);

      if (abortSignal.aborted) {
        return false;
      }

      this.applyRead(retry);

      return limitsMatch(retry.snapshot, expected, mac);
    } catch {
      if (!abortSignal.aborted) {
        this.setError();
      }

      return false;
    }
  }

  public changes(): Pick<ClientSettingsChanges, 'zone' | 'bands'> {
    const snapshot = this.snapshot();

    if (this.state() !== 'ready' || !this.hasMultipleNodes() || snapshot === null) {
      return {};
    }

    const changes: Pick<ClientSettingsChanges, 'zone' | 'bands'> = {};

    if (this.zoneDirty(snapshot)) {
      changes.zone = {
        stored: snapshot.storedCids,
        chosen: this.selectedNodeCids(),
        nodes: snapshot.nodes.map(({cid}) => cid),
      };
    }

    const bands = this.bandChanges();

    if (bands.length > 0) {
      changes.bands = bands;
    }

    return changes;
  }

  public noNodesSelected(): boolean {
    return this.state() === 'ready' && this.hasMultipleNodes() && this.selectedNodeCids().length === 0;
  }

  public nodeChecked(cid: string): boolean {
    return this.selectedNodeCids().includes(cid);
  }

  public setNodeChecked(cid: string, checked: boolean): void {
    const selected = new Set(this.selectedNodeCids());

    if (checked) {
      selected.add(cid);
    } else {
      selected.delete(cid);
    }

    this.selectedNodeCids.set([...selected]);
  }

  public allowAllNodes(): void {
    this.selectedNodeCids.set(this.snapshot()?.nodes.map(({cid}) => cid) ?? []);
  }

  public hasStaleZoneEntries(): boolean {
    const snapshot = this.snapshot();

    if (snapshot === null) {
      return false;
    }

    const nodeCids = new Set(snapshot.nodes.map(({cid}) => cid));

    return snapshot.storedCids.some((cid) => !nodeCids.has(cid));
  }

  public bandValue(segment: string): ClientBandChoice {
    return this.bandDrafts()[segment] ?? this.bandSegments().find(({id}) => id === segment)?.choice ?? 'both';
  }

  public setBandValue(segment: string, value: string): void {
    if (value !== 'both' && value !== '0' && value !== '1') {
      return;
    }

    this.bandDrafts.set({...this.bandDrafts(), [segment]: value});
  }

  public clearDraftsToSnapshot(): void {
    this.selectedNodeCids.set(snapshotSelectedCids(this.snapshot()));
    this.bandDrafts.set({});
  }

  public failedStaleDelete(result: MwsWriteResult): boolean {
    const currentCids = new Set(this.snapshot()?.nodes.map(({cid}) => cid) ?? []);

    return failedStaleDelete(result, currentCids);
  }

  public staleDeleteOnlyFailure(result: MwsWriteResult): boolean {
    const currentCids = new Set(this.snapshot()?.nodes.map(({cid}) => cid) ?? []);

    return staleDeleteOnlyFailure(result, currentCids);
  }

  private applyRead(read: ClientLimitsRead): void {
    this.segmentLabels.set(read.segmentLabels);
    this.state.set(read.state);
    this.snapshot.set(read.snapshot);
    this.selectedNodeCids.set(snapshotSelectedCids(read.snapshot));
    this.bandDrafts.set({});
  }

  private async readClientLimits(mac: string, abortSignal: AbortSignal): Promise<ClientLimitsRead> {
    const responses = await this.rci.query(
      [
        {path: 'show.sc.mws.zone'},
        {path: 'show.sc.interface'},
        {path: 'show.identification'},
      ],
      {signal: abortSignal},
    );

    return Array.isArray(responses)
      ? {...this.parseLimitsRead(responses, mac), segmentLabels: this.segmentLabels()}
      : {state: 'error', snapshot: null, segmentLabels: this.segmentLabels()};
  }

  private parseLimitsRead(responses: unknown[], mac: string): Omit<ClientLimitsRead, 'segmentLabels'> {
    if (responses.length < 3) {
      return {state: 'error', snapshot: null};
    }

    const [zone, interfaces, identification] = responses;

    if (identification === undefined || responseHasErrors(identification)) {
      return {state: 'error', snapshot: null};
    }

    try {
      const controllerCid = parseControllerCid(identification);

      if (controllerCid === null) {
        return {state: 'ready', snapshot: {controllerCid: null, nodes: [], storedCids: [], restrictions: []}};
      }

      if (
        zone === undefined
        || interfaces === undefined
        || responseHasErrors(zone)
        || responseHasErrors(interfaces)
      ) {
        return {state: 'error', snapshot: null};
      }

      const entries: ClientZoneEntry[] = parseZoneEntries(zone);

      return {
        state: 'ready',
        snapshot: {
          controllerCid,
          nodes: buildLimitNodes(controllerCid, this.data.roots()),
          storedCids: zoneCidsForMac(entries, mac),
          restrictions: parseMacBandRestrictions(interfaces),
        },
      };
    } catch {
      return {state: 'error', snapshot: null};
    }
  }

  private segmentLabelsFrom(interfaceAnswer: unknown): Map<string, string> {
    return new Map(
      nodeEditInterfaceEntries(interfaceAnswer)
        .filter(({source}) => source.type === 'Bridge')
        .map(({id, source}) => [
          id,
          typeof source.description === 'string' && source.description.trim() !== ''
            ? source.description.trim()
            : id,
        ]),
    );
  }

  private zoneDirty(snapshot: ClientLimitsSnapshot): boolean {
    return this.hasStaleZoneEntries() || !sameValues(this.selectedNodeCids(), snapshotSelectedCids(snapshot));
  }

  private bandChanges(): NonNullable<ClientSettingsChanges['bands']> {
    return this.bandSegments().flatMap(({id, choice}) => {
      if (choice === 'other') {
        return [];
      }

      const next = this.bandDrafts()[id] ?? choice;

      return next === choice ? [] : [{segment: id, previous: choice, next}];
    });
  }
}
