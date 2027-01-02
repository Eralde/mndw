import {
  CUSTOM_ELEMENTS_SCHEMA,
  Component,
  type OnDestroy,
  type OnInit,
  ViewChild,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import type {Subscription} from 'rxjs';
import {MwsGraphComponent} from '../components/mws-graph/mws-graph.component';
import {MwsClientsTableComponent} from '../components/clients-table/clients-table.component';
import {MwsNodesTableComponent} from '../components/nodes-table/nodes-table.component';
import {SettingsTabComponent} from '../components/settings-tab/settings-tab.component';
import {TransitionLogTabComponent} from '../components/transition-log-tab/transition-log-tab.component';
import {findNodeById, hasUpdate} from '../domain/mws/map-builder';
import type {MwsNode} from '../domain/mws/mws.types';
import {alertsByNode} from '../domain/mws/node-alerts-map';
import {computeParentHints} from '../domain/mws/parent-hints';
import {NodePositionStore} from '../services/node-position.store';
import {ExtraFeaturesBannerStore} from '../services/extra-features-banner.store';
import {MwsDataService} from '../services/mws-data.service';
import {extraFeaturesSettingsTarget} from '../services/mwsd-status.service';
import {ParentHistoryService} from '../services/parent-history.service';
import {WlanConfigStore} from '../services/wlan-config.store';
import {HOST_NAVIGATION, MWS_MOCK_OPTIONS, MWS_PAGE_ROUTE, OVERLAY, TRANSLATOR} from '../tokens';

interface MapSummary {
  total: number;
  offline: number;
  clients: number;
  updates: number;
}

function walkForest(roots: MwsNode[], visit: (node: MwsNode) => void): void {
  const stack = [...roots];

  while (stack.length > 0) {
    const node = stack.pop();

    if (node === undefined) {
      continue;
    }

    visit(node);

    for (const child of node.children) {
      stack.push(child.node);
    }
  }
}

@Component({
  selector: 'mws-map-app',
  standalone: true,
  templateUrl: './app.component.html',
  styleUrls: ['./app.component.scss'],
  imports: [
    MwsGraphComponent,
    MwsNodesTableComponent,
    MwsClientsTableComponent,
    SettingsTabComponent,
    TransitionLogTabComponent,
  ],
  schemas: [CUSTOM_ELEMENTS_SCHEMA],
})
export class AppComponent implements OnDestroy, OnInit {
  public readonly openNodeDrawer = input.required<
    (nodeId: string, title: string, onClose: () => void) => void
  >();
  public readonly openClientDrawer = input.required<(clientMac: string, title: string) => void>();
  protected readonly navigation = inject(HOST_NAVIGATION);

  @ViewChild(MwsGraphComponent)
  private graph?: MwsGraphComponent;

  protected readonly data = inject(MwsDataService);
  protected readonly translator = inject(TRANSLATOR);
  protected readonly mockOptions = inject(MWS_MOCK_OPTIONS);
  private readonly pageRoute = inject(MWS_PAGE_ROUTE, {optional: true});
  private readonly overlay = inject(OVERLAY);
  private readonly bannerStore = inject(ExtraFeaturesBannerStore);
  private readonly wlanConfig = inject(WlanConfigStore);
  private readonly parentHistory = inject(ParentHistoryService);
  private releaseHistory: (() => void) | null = null;
  protected readonly alerts = computed(() => alertsByNode(this.data.roots(), this.wlanConfig.security()));
  /** Connection hints for the Nodes table; the history is read once a minute while the page is visible. */
  protected readonly hints = computed(() => {
    return computeParentHints(this.data.roots(), this.parentHistory.history(), Math.floor(Date.now() / 1000));
  });
  protected readonly hasPageStatus = computed<boolean>(() =>
    this.mockOptions.mode === 'large'
    || this.showExtraFeaturesSetup()
    || this.data.extraFeaturesPresentation() === 'taking-longer'
    || (this.data.extraFeaturesAvailability() === 'limited' && this.data.extraFeaturesPresentation() === 'limited')
    || this.data.pollError()
  );
  protected readonly positions = inject(NodePositionStore);
  protected readonly selectedTab = signal<'map' | 'nodes' | 'clients' | 'settings' | 'transition-log'>('map');
  protected readonly editMode = signal(false);
  protected readonly selectedNodeId = signal<string | null>(null);
  protected readonly summary = computed<MapSummary>(() => {
    const result: MapSummary = {total: 0, offline: 0, clients: 0, updates: 0};

    walkForest(
      this.data.roots(),
      (node) => {
        result.total += 1;
        result.offline += node.isOnline ? 0 : 1;
        result.clients += node.clients.length;
        result.updates += hasUpdate(node) ? 1 : 0;
      },
    );

    return result;
  });
  protected readonly mapUpdatedText = computed<string | null>(() => {
    const updatedAt = this.data.lastUpdatedAt();

    if (updatedAt !== null) {
      const age = Math.max(0, Math.floor((this.data.freshnessNow() - updatedAt) / 1000));

      return this.t('summary.map-updated', {seconds: age});
    }

    return null;
  });
  private pageRouteSubscription?: Subscription;

  public constructor() {
    effect(() => {
      const id = this.selectedNodeId();

      if (id !== null && findNodeById(this.data.roots(), id) === null) {
        this.selectedNodeId.set(null);
      }
    });
  }

  public ngOnInit(): void {
    this.data.start();
    this.wlanConfig.start();

    // Mock data has no real extenders, so there is no history to read.
    if (this.mockOptions.mode === 'live') {
      this.releaseHistory = this.parentHistory.watch('table');
    }

    void this.bannerStore.load();
    void this.positions.load();

    const pageRoute = this.pageRoute;

    if (pageRoute !== null && pageRoute !== undefined) {
      this.pageRouteSubscription = pageRoute.childPath$.subscribe((childPath) => {
        this.selectedTab.set(
          childPath === '/clients'
            ? 'clients'
            : childPath === '/nodes'
            ? 'nodes'
            : childPath === '/settings'
            ? 'settings'
            : childPath === '/transition-log'
            ? 'transition-log'
            : 'map',
        );

        if (childPath === '') {
          void pageRoute.navigate('/topology', {replace: true}).catch(() => undefined);
        }
      });
    }
  }

  public ngOnDestroy(): void {
    this.pageRouteSubscription?.unsubscribe();
    this.releaseHistory?.();

    this.releaseHistory = null;
  }

  protected showExtraFeaturesSetup(): boolean {
    return this.data.extraFeaturesPresentation() === 'unavailable'
      && this.hasPhysicalExtenders()
      && this.bannerStore.loaded()
      && !this.bannerStore.dismissed();
  }

  protected extraFeaturesSetupBody(): string {
    return this.data.extraFeaturesSetupReasons().includes('extender-session')
      ? this.t('extra-features.setup.extender-session-body')
      : this.t('extra-features.setup.body');
  }

  protected dismissExtraFeaturesBanner(): void {
    this.bannerStore.dismiss();
  }

  private hasPhysicalExtenders(): boolean {
    return this.data.roots().some((root) => this.containsExtender(root));
  }

  private containsExtender(node: MwsNode): boolean {
    return !node.isController || node.children.some((link) => this.containsExtender(link.node));
  }

  protected hostSettingsHref(): string | undefined {
    return this.navigation.href(extraFeaturesSettingsTarget(this.data.extraFeaturesSetupReasons()));
  }

  protected navigateToHostSettings(event: Event): void {
    if (this.navigation.navigate(extraFeaturesSettingsTarget(this.data.extraFeaturesSetupReasons()))) {
      event.preventDefault();
    }
  }

  protected t(key: string, values?: Record<string, unknown>): string {
    return this.translator.t(key, values);
  }

  protected onNodeSelected(nodeId: string): void {
    const node = findNodeById(this.data.roots(), nodeId);

    if (node === null) {
      return;
    }

    this.selectedNodeId.set(nodeId);
    this.openNodeDrawer()(nodeId, this.t('drawer.title'), () => this.selectedNodeId.set(null));
  }

  protected onClientSelected(clientMac: string): void {
    this.openClientDrawer()(clientMac, this.t('drawer.client-title'));
  }

  protected onNodePositionChanged(position: {id: string; x: number; y: number}): void {
    const {id, x: xCoordinate, y: yCoordinate} = position;

    this.positions.set(id, {x: xCoordinate, y: yCoordinate});
  }

  protected toggleEditMode(): void {
    this.editMode.update((value) => !value);
  }

  protected async autoLayout(): Promise<void> {
    const confirmed = await this.overlay.confirm({
      title: this.t('auto-layout.title'),
      message: this.t('auto-layout.description'),
      confirmLabel: this.t('action.confirm'),
      danger: true,
    });

    if (!confirmed) {
      return;
    }

    await this.positions.clear();
    this.graph?.resetView();
  }

  protected doneEditing(): void {
    this.editMode.set(false);
  }

  protected retry(): void {
    this.data.retry();
  }

  protected onTabChanged(event: Event): void {
    const rawValue = (event as CustomEvent<{value?: string}>).detail?.value;
    const value =
      rawValue === 'clients' || rawValue === 'nodes' || rawValue === 'settings' || rawValue === 'transition-log'
        ? rawValue
        : 'map';

    this.navigateToTab(value);
  }

  private navigateToTab(value: 'map' | 'nodes' | 'clients' | 'settings' | 'transition-log'): void {
    this.selectedTab.set(value);

    if (this.pageRoute === null || this.pageRoute === undefined) {
      return;
    }

    const childPath = value === 'clients'
      ? '/clients'
      : value === 'nodes'
      ? '/nodes'
      : value === 'settings'
      ? '/settings'
      : value === 'transition-log'
      ? '/transition-log'
      : '/topology';

    void this.pageRoute.navigate(childPath).catch(() => undefined);
  }
}
