import {Injectable, computed, inject, signal} from '@angular/core';
import type {ClientBandChoice, ClientChange, ClientSettings, PluginInterfaceSource} from '@mndw/sdk';
import {nodeEditInterfaceEntries} from '../../api/node-edit-state';
import type {MwsNode} from '../../domain/mws/mws.types';
import {ClientZonesStore} from '../../services/client-zones.store';
import {MwsDataService} from '../../services/mws-data.service';
import {DEVICE_INTERFACES} from '../../tokens';

export type ClientLimitsLoadState = 'loading' | 'ready' | 'error';
export type WritableBand = Exclude<ClientBandChoice, 'other'>;

type Wifi = NonNullable<ClientSettings['wifi']>;

export interface ClientLimitNode {
  cid: string;
  name: string;
  /** The MAC the host lists the node under (the controller's comes from `show identification`). */
  mac: string | null;
  /** The MAC of the node's row on the page, which is the one a client's node is compared with. */
  rowMac: string | null;
  isOnline: boolean;
}

export interface ClientBandSegment {
  id: string;
  label: string;
  choice: ClientBandChoice;
}

/** How long a `show interface` read of the host stays good for the segment names. */
const SEGMENT_LABELS_MAX_AGE_MS = 60_000;

const lower = (values: readonly string[]): Set<string> => new Set(values.map((value) => value.toLowerCase()));

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const first = lower(left);
  const second = lower(right);

  return first.size === second.size && [...first].every((value) => second.has(value));
}

/** The nodes the client may use: every node when it has no entry, else the live nodes among its entries. */
function selectedOf(wifi: Wifi | null): string[] {
  if (wifi === null) {
    return [];
  }

  const stored = lower(wifi.nodes);

  return wifi.availableNodes
    .map(({cid}) => cid)
    .filter((cid) => stored.size === 0 || stored.has(cid.toLowerCase()));
}

function topologyRows(roots: readonly MwsNode[]): MwsNode[] {
  const rows: MwsNode[] = [];
  const visit = (node: MwsNode): void => {
    if (node.deleted) {
      return;
    }

    rows.push(node);

    node.children.forEach((child) => visit(child.node));
  };

  roots.forEach(visit);

  return rows;
}

/**
 * The state of the Wi-Fi limits part of the client drawer: which nodes and bands the person picked, and the
 * `ClientChange`s that follow from it. What is stored comes from `clients.settings()`; the drawer hands each new
 * reading in through `use()`.
 */
@Injectable()
export class ClientLimitsStore {
  private readonly data = inject(MwsDataService);
  private readonly zones = inject(ClientZonesStore);
  private readonly interfaces = inject<PluginInterfaceSource>(DEVICE_INTERFACES);
  private readonly settings = signal<ClientSettings | null>(null);
  private readonly interfaceLabels = signal<ReadonlyMap<string, string>>(new Map());
  private readonly reloading = signal(true);
  private readonly failed = signal(false);
  private labelsRead = false;
  private labelsReading = false;

  public readonly selectedNodeCids = signal<string[]>([]);
  public readonly bandDrafts = signal<Record<string, WritableBand>>({});
  public readonly wifi = computed(() => this.settings()?.wifi ?? null);
  public readonly nodes = computed<ClientLimitNode[]>(() => {
    const rows = topologyRows(this.data.roots());
    const rowOf = ({cid, mac}: {cid: string; mac: string | null}): MwsNode | undefined =>
      rows.find((row) => mac !== null && row.mac.toLowerCase() === mac)
        ?? rows.find((row) => !row.isController && row.cid?.toLowerCase() === cid.toLowerCase());
    const found = (this.wifi()?.availableNodes ?? []).map((node) => ({node, row: rowOf(node)}));
    const controller = rows.find((row) => row.isController);
    // The host lists the controller under the MAC of `show identification`, which is not the MAC of its row, and
    // the row carries no cid: the controller is the node with the cid `show identification` gives, or, while that
    // is not read, the one node no other row claims.
    const controllerCid = this.zones.zones().controllerCid?.toLowerCase() ?? null;
    const unclaimed = found.filter((entry) => entry.row === undefined);
    const controllerEntry = controller === undefined
      ? undefined
      : controllerCid !== null
      ? found.find(({node}) => node.cid.toLowerCase() === controllerCid)
      : unclaimed.length === 1
      ? unclaimed[0]
      : undefined;

    return found
      .map((entry) => entry === controllerEntry ? {...entry, row: controller} : entry)
      .map((entry) => ({...entry, order: entry.row === undefined ? rows.length : rows.indexOf(entry.row)}))
      .sort((left, right) => left.order - right.order)
      .map(({node, row}) => ({
        cid: node.cid,
        name: row?.name ?? node.mac ?? node.cid,
        mac: node.mac,
        rowMac: row?.mac.toLowerCase() ?? null,
        isOnline: row?.isOnline ?? false,
      }));
  });
  public readonly everyNodeSelected = computed(() => {
    const selected = lower(this.selectedNodeCids());

    return (this.wifi()?.availableNodes ?? []).every(({cid}) => selected.has(cid.toLowerCase()));
  });
  public readonly hasMultipleNodes = computed(() => (this.wifi()?.availableNodes.length ?? 0) > 1);
  /** The section is hidden when the client is not registered or the device has no Wi-Fi limits to offer. */
  public readonly state = computed<ClientLimitsLoadState>(() => {
    if (this.reloading()) {
      return 'loading';
    }

    const registered = (this.settings()?.name ?? null) !== null;

    return this.failed() || (registered && this.wifi() === null && this.topologyNodeCount() > 1) ? 'error' : 'ready';
  });
  public readonly bandSegments = computed<ClientBandSegment[]>(() => {
    const labels = new Map([
      ...(this.settings()?.lanNetworks ?? []).flatMap(({segment, description}) =>
        description === null || description === '' ? [] : [[segment, description] as const]
      ),
      ...this.interfaceLabels(),
    ]);

    return (this.wifi()?.bands ?? []).map(({segment, choice}) => ({
      id: segment,
      label: labels.get(segment) ?? segment,
      choice,
    }));
  });
  public readonly multipleSegments = computed(() => this.bandSegments().length > 1);
  public readonly hasStaleZoneEntries = computed(() => {
    const live = lower(this.wifi()?.availableNodes.map(({cid}) => cid) ?? []);

    return (this.wifi()?.nodes ?? []).some((cid) => !live.has(cid.toLowerCase()));
  });

  public use(settings: ClientSettings | null, keepDrafts: boolean): void {
    const previous = this.wifi();
    const picked = this.selectedNodeCids();
    const wasUntouched = sameSet(picked, selectedOf(previous));
    const wasEveryNode = sameSet(picked, previous?.availableNodes.map(({cid}) => cid) ?? []);
    const draftBands = this.bandDrafts();

    this.settings.set(settings);
    this.reloading.set(false);
    this.failed.set(false);

    const next = this.wifi();
    const live = lower(next?.availableNodes.map(({cid}) => cid) ?? []);

    if (!keepDrafts || previous === null) {
      this.clearDraftsToSnapshot();

      return;
    }

    // Every node picked stays "every node" when one joined since: nobody chose to shut the client out of it.
    this.selectedNodeCids.set(
      wasUntouched
        ? selectedOf(next)
        : wasEveryNode
        ? (next?.availableNodes.map(({cid}) => cid) ?? [])
        : picked.filter((cid) => live.has(cid.toLowerCase())),
    );
    this.bandDrafts.set(Object.fromEntries(
      Object.entries(draftBands).filter(([segment, band]) => {
        const was = previous.bands.find((entry) => entry.segment === segment)?.choice;
        const now = next?.bands.find((entry) => entry.segment === segment)?.choice;

        return band !== was && now !== undefined && now !== 'other';
      }),
    ));
  }

  public setLoading(): void {
    this.reloading.set(true);
  }

  public setError(): void {
    this.reloading.set(false);
    this.failed.set(true);
  }

  /** True when there are two or more segments and their names have not been read yet. */
  public needsSegmentLabels(): boolean {
    return this.multipleSegments() && !this.labelsRead && !this.labelsReading;
  }

  /** The names of the segments in `show interface`: the client's own networks do not list the other segments. */
  public async readSegmentLabels(abort: AbortSignal): Promise<void> {
    this.labelsReading = true;

    try {
      const replies = await this.interfaces.refresh({maxAgeMs: SEGMENT_LABELS_MAX_AGE_MS, signal: abort});

      this.interfaceLabels.set(
        new Map(
          nodeEditInterfaceEntries(replies.show).flatMap(({id, source}) => {
            const description = typeof source.description === 'string' ? source.description.trim() : '';

            return source.type === 'Bridge' && description !== '' ? [[id, description] as const] : [];
          }),
        ),
      );

      this.labelsRead = true;
    } catch {
      // The segments keep the names of the client's own networks, or their ids.
    } finally {
      this.labelsReading = false;
    }
  }

  public changes(): ClientChange[] {
    const wifi = this.wifi();

    if (wifi === null || this.state() !== 'ready' || !this.hasMultipleNodes()) {
      return [];
    }

    const changes: ClientChange[] = [];
    const selected = this.selectedNodeCids();

    if (this.hasStaleZoneEntries() || !sameSet(selected, selectedOf(wifi))) {
      changes.push({
        kind: 'wifi-nodes',
        nodes: sameSet(selected, wifi.availableNodes.map(({cid}) => cid)) ? 'all' : selected,
      });
    }

    for (const {id, choice} of this.bandSegments()) {
      const next = this.bandDrafts()[id] ?? choice;

      if (choice !== 'other' && next !== choice) {
        changes.push({kind: 'wifi-band', segment: id, band: next});
      }
    }

    return changes;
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
    this.selectedNodeCids.set(this.wifi()?.availableNodes.map(({cid}) => cid) ?? []);
  }

  public bandValue(segment: string): ClientBandChoice {
    return this.bandDrafts()[segment] ?? this.bandSegments().find(({id}) => id === segment)?.choice ?? 'both';
  }

  public setBandValue(segment: string, value: string): void {
    if (value === 'both' || value === '2.4' || value === '5') {
      this.bandDrafts.set({...this.bandDrafts(), [segment]: value});
    }
  }

  public clearDraftsToSnapshot(): void {
    this.selectedNodeCids.set(selectedOf(this.wifi()));
    this.bandDrafts.set({});
  }

  private topologyNodeCount(): number {
    return topologyRows(this.data.roots()).length;
  }
}
