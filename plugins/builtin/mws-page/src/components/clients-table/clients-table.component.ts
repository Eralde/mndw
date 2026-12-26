import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  ElementRef,
  type OnDestroy,
  type OnInit,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import {type Column, type MndwInput, type MndwSortChangeDetail, type SortState, column} from '@mndw/ui';
import {MndwCellDirective, MndwTableDirective} from '@mndw/ui-angular';
import {connectionLabelKey, connectionSortRank} from '../../domain/mws/client-connection';
import type {MwsNode} from '../../domain/mws/mws.types';
import {DASH} from '../../format';
import {ClientZonesStore} from '../../services/client-zones.store';
import {TRANSLATOR} from '../../tokens';
import {compareIpStrings} from '../nodes-table/node-rows';
import {
  type ClientRow,
  type SortDir,
  type SortKey,
  buildClientRows,
  filterRows,
  nodeNamesByCid,
  zoneNodeNames,
} from './clients-rows';

@Component({
  selector: 'mws-clients-table',
  standalone: true,
  imports: [MndwTableDirective, MndwCellDirective],
  templateUrl: './clients-table.component.html',
  styleUrls: ['./clients-table.component.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class MwsClientsTableComponent implements OnDestroy, OnInit {
  private readonly translator = inject(TRANSLATOR);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly clientZones = inject(ClientZonesStore);
  private compactObserver: ResizeObserver | null = null;

  public readonly roots = input.required<MwsNode[]>();
  /** False while another tab is shown; the zone entries are read each time this turns true. */
  public readonly active = input(true);
  public readonly clientActivated = output<string>();
  public readonly compact = signal(false);

  protected readonly connectionLabelKey = connectionLabelKey;
  protected readonly search = signal('');
  protected readonly sortKey = signal<SortKey>('name');
  protected readonly sortDir = signal<SortDir>('asc');

  private readonly wideColumns = [
    column<ClientRow>()({
      id: 'name',
      label: this.t('clients.name'),
      accessor: (row) => row.client.name,
      sortable: true,
      width: '300px',
      sticky: 'start',
    }),
    column<ClientRow>()({
      id: 'node',
      label: this.t('clients.node'),
      accessor: (row) => row.node.name,
      sortable: true,
    }),
    column<ClientRow>()({
      id: 'link',
      label: this.t('clients.link'),
      accessor: (row) => connectionSortRank(row.client.connection),
      sortable: true,
      comparator: (a, b) => Number(a) - Number(b),
    }),
    column<ClientRow>()({
      id: 'ip',
      label: this.t('clients.ip'),
      accessor: (row) => row.client.ip,
      sortable: true,
      comparator: (a, b) => compareIpStrings(a ?? '', b ?? ''),
    }),
    column<ClientRow>()({
      id: 'mac',
      label: this.t('clients.mac'),
      accessor: (row) => row.client.mac,
      sortable: true,
    }),
    column<ClientRow>()({
      id: 'uptime',
      label: this.t('clients.uptime'),
      accessor: (row) => row.client.uptime,
      kind: 'number',
      sortable: true,
    }),
  ] as Column<unknown>[];

  private readonly compactColumns = [
    column<ClientRow>()({
      id: 'name',
      label: this.t('clients.name'),
      accessor: (row) => row.client.name,
      sortable: true,
    }),
    column<ClientRow>()({
      id: 'link',
      label: this.t('clients.link'),
      accessor: (row) => connectionSortRank(row.client.connection),
      sortable: true,
      comparator: (a, b) => Number(a) - Number(b),
      width: '5.5rem',
    }),
  ] as Column<unknown>[];

  protected readonly columns = computed(() => {
    return this.compact() ? this.compactColumns : this.wideColumns;
  });
  protected readonly rowKey = (row: ClientRow): string => `${row.node.id}:${row.client.mac}`;
  protected readonly allRows = computed<ClientRow[]>(() => buildClientRows(this.roots()));
  protected readonly rows = computed<ClientRow[]>(() => filterRows(this.allRows(), this.search()));
  protected readonly sort = computed<SortState>(() => ({columnId: this.sortKey(), direction: this.sortDir()}));

  /**
   * The tooltip text of each limited client, by MAC. A client without zone entries is not in it, so only limited
   * clients get a mark.
   */
  protected readonly limitTips = computed<ReadonlyMap<string, string>>(() => {
    const {entries, controllerCid} = this.clientZones.zones();
    const tips = new Map<string, string>();

    if (entries.size === 0) {
      return tips;
    }

    const namesByCid = nodeNamesByCid(this.roots(), controllerCid);

    for (const [mac, cids] of entries) {
      const names = zoneNodeNames(cids, namesByCid);

      tips.set(
        mac,
        names === null ? this.t('clients.pinned') : this.t('clients.pinned-nodes', {nodes: names.join(', ')}),
      );
    }

    return tips;
  });

  public constructor() {
    effect(() => {
      if (this.active()) {
        untracked(() => this.clientZones.refresh());
      }
    });
  }

  public ngOnInit(): void {
    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    const rootFontSize = Number.parseFloat(getComputedStyle(document.documentElement).fontSize);
    const breakpoint = 40 * (rootFontSize > 0 ? rootFontSize : 16);

    this.compactObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.target === this.host) {
          this.compact.set(entry.contentRect.width < breakpoint);
        }
      }
    });

    this.compactObserver.observe(this.host);
  }

  public ngOnDestroy(): void {
    this.compactObserver?.disconnect();
  }

  protected onSearch(event: Event): void {
    this.search.set((event.currentTarget as MndwInput).value);
  }

  protected onSortChange(event: Event): void {
    const sort = (event as CustomEvent<MndwSortChangeDetail>).detail.sort;

    if (sort === null) {
      this.sortKey.set('name');
      this.sortDir.set('asc');

      return;
    }

    this.sortKey.set(sort.columnId as SortKey);
    this.sortDir.set(sort.direction);
  }

  protected activateClient(clientMac: string): void {
    this.clientActivated.emit(clientMac);
  }

  protected limitTip(row: ClientRow): string | null {
    return this.limitTips().get(row.client.mac.toLowerCase()) ?? null;
  }

  /** What follows the node name on the second line of a compact row. */
  protected secondLine(row: ClientRow): string {
    const trimmedSearch = this.search().trim();
    const query = trimmedSearch.toLowerCase();
    const clientMac = row.client.mac.toLowerCase();
    const matchesMac = query !== '' && clientMac.includes(query);
    const matchesOtherField = [row.client.name, row.client.ip, row.node.name].some((value) => {
      return value?.toLowerCase().includes(query) ?? false;
    });
    const value = matchesMac && !matchesOtherField ? row.client.mac : row.client.ip ?? DASH;

    return ` · ${value}`;
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }
}
