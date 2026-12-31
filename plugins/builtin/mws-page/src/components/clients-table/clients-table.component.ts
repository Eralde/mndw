import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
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
import {ClientZonesStore} from '../../services/client-zones.store';
import {TRANSLATOR} from '../../tokens';
import {keepEntryFocus} from '../keep-entry-focus';
import {narrowView} from '../narrow-view';
import {compareIpStrings} from '../nodes-table/node-rows';
import {CLIENT_ORDERS, type ClientOrder, DEFAULT_CLIENT_ORDER, buildClientCard, orderClientRows} from './client-cards';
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
  styleUrls: ['./clients-table.component.scss', '../entry-cards.scss', '../status-dot.scss'],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
  host: {'[class.narrow]': 'narrow()'},
})
export class MwsClientsTableComponent {
  private readonly translator = inject(TRANSLATOR);
  private readonly clientZones = inject(ClientZonesStore);

  public readonly roots = input.required<MwsNode[]>();
  /** False while another tab is shown; the zone entries are read each time this turns true. */
  public readonly active = input(true);
  public readonly clientActivated = output<string>();
  /** True while the list is narrow enough for cards instead of the table. */
  public readonly narrow = narrowView();

  protected readonly connectionLabelKey = connectionLabelKey;
  protected readonly search = signal('');
  protected readonly sortKey = signal<SortKey>('name');
  protected readonly sortDir = signal<SortDir>('asc');
  protected readonly orders = CLIENT_ORDERS;
  /**
   * The order of the cards. The table keeps its own sorting: it has columns the list has no order for, and a column
   * the person sorted by stays as it was when the screen gets narrow and wide again.
   */
  protected readonly order = signal<ClientOrder>(DEFAULT_CLIENT_ORDER);

  protected readonly columns = [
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

  protected readonly cards = computed(() => {
    const search = this.search();

    return orderClientRows(this.rows(), this.order()).map((row) => {
      return buildClientCard(row, this.translator, search, this.limitTip(row));
    });
  });

  public constructor() {
    // The ids in their order: the text of a card changing does not move any card. The wide table needs no cards.
    const cardOrder = computed(() => {
      return this.narrow()
        ? this.cards().map((card) => card.id)
          .join('\n')
        : '';
    });

    keepEntryFocus(cardOrder);

    effect(() => {
      if (this.active()) {
        untracked(() => this.clientZones.refresh());
      }
    });
  }

  protected onSearch(event: Event): void {
    this.search.set((event.currentTarget as MndwInput).value);
  }

  protected onOrderChange(event: Event): void {
    this.order.set((event.currentTarget as unknown as {value: ClientOrder}).value);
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

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }
}
