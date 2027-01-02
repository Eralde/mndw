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
import {
  type Column,
  type MndwInput,
  type MndwSortChangeDetail,
  type MndwSwitch,
  type SortState,
  column,
} from '@mndw/ui';
import {MndwCellDirective, MndwTableDirective} from '@mndw/ui-angular';
import {connectionLabelKey, connectionSortRank} from '../../domain/mws/client-connection';
import type {MwsNode, MwsOfflineClient} from '../../domain/mws/mws.types';
import {formatUptime} from '../../format';
import {ClientZonesStore} from '../../services/client-zones.store';
import {ClientsViewStore} from '../../services/clients-view.store';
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
  sortRows,
  zoneNodeNames,
} from './clients-rows';
import {rememberedNodeNames, rememberedText} from '../remembered-link';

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
  protected readonly view = inject(ClientsViewStore);

  public readonly roots = input.required<MwsNode[]>();
  /** Clients the device knows that are not online. They come after the online ones in both views. */
  public readonly offline = input<MwsOfflineClient[]>([]);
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
      accessor: (row) => row.node?.name ?? '',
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

  protected readonly rowKey = (row: ClientRow): string => row.client.mac;
  protected readonly allRows = computed<ClientRow[]>(() =>
    buildClientRows(this.roots(), this.offline(), this.translator.locale)
  );
  /** What the tab lists: the clients that are not online only when the switch is on, and not before it is known. */
  protected readonly listed = computed<ClientRow[]>(() => {
    return this.view.ready() && this.view.showOffline()
      ? this.allRows()
      : this.allRows().filter((row) => row.node !== null);
  });
  protected readonly rows = computed<ClientRow[]>(() => filterRows(this.listed(), this.search()));
  /** The table sorts nothing itself (`sort-mode="manual"`): the clients that are not online stay last in every sort. */
  protected readonly tableRows = computed<ClientRow[]>(() =>
    sortRows(this.rows(), this.sortKey(), this.sortDir(), this.translator.locale)
  );
  protected readonly countText = computed(() => {
    const all = this.allRows();
    const online = all.filter((row) => row.node !== null).length;

    // The count tells that clients are hidden; a search goes through the ones that are shown.
    if (this.search().trim() !== '') {
      return this.t('clients.showing', {shown: this.rows().length, total: this.listed().length});
    }

    return all.length === online
      ? this.t('clients.count-online', {count: online})
      : this.t('clients.count-both', {online, offline: all.length - online});
  });
  private readonly nodeName = computed(() => rememberedNodeNames(this.roots()));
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
    const nodeName = this.nodeName();

    return orderClientRows(this.rows(), this.order(), this.translator.locale).map((row) => {
      return buildClientCard(row, this.translator, search, this.limitTip(row), nodeName);
    });
  });
  /** The online cards, then the others under their own heading; a group without a card is not there. */
  protected readonly groups = computed(() => {
    const cards = this.cards();
    const groups = [
      {id: 'online-clients', heading: null, cards: cards.filter((card) => card.online)},
      {id: 'offline-clients', heading: this.t('status.offline'), cards: cards.filter((card) => !card.online)},
    ];

    return groups.filter((group) => group.cards.length > 0);
  });

  public constructor() {
    // The ids in their order, and whether each is online: the text of a card changing does not move any card.
    // The wide table needs no cards.
    const cardOrder = computed(() => {
      return this.narrow()
        ? this.cards().map((card) => `${card.online ? '' : '~'}${card.id}`)
          .join('\n')
        : '';
    });

    keepEntryFocus(cardOrder);
    void this.view.load();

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

  protected onShowOfflineChange(event: Event): void {
    this.view.setShowOffline((event.currentTarget as MndwSwitch).checked);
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

  /** The last known connection of a client that is not online, for the tooltip of "Offline" in the table. */
  protected rememberedTip(row: ClientRow): string | null {
    return row.remembered === null
      ? null
      : rememberedText(this.translator, row.remembered, this.nodeName()(row.remembered.node));
  }

  protected limitTip(row: ClientRow): string | null {
    return this.limitTips().get(row.client.mac.toLowerCase()) ?? null;
  }

  protected formatUptimeValue(seconds: number): string {
    return formatUptime(this.translator, seconds);
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }
}
