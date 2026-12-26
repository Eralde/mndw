import {PAGE_PLUGIN_LOADING_DELAY_MS, PAGE_PLUGIN_SLOW_TIMEOUT_MS} from '../constants.js';
import type {PageRouteDefinition} from '../router/create-app-router.js';
import {PageRouteController, type PageRouteControllerDeps} from '../router/page-route-controller.js';
import type {PluginMountHandle} from '../runtime/plugin-lifecycle.js';
import type {LoadedPlugin} from '../runtime/plugin-registry.js';
import type {PageContextHost, PageHeader} from './page-header.js';
import type {SandboxReloadDetail} from '../runtime/sandbox-loader.js';
import type {ThemeService} from '../services/theme.service.js';

/**
 * Host-owned state for the current mount generation. `pending` renders nothing;
 * `loading` is the 300 ms-grace indicator, `slow` replaces it after 10 s, and
 * `error` replaces it when createInstance fails.
 */
export type MountStatus = 'none' | 'pending' | 'loading' | 'slow' | 'error';

/**
 * How a mount participates in the host-owned status UI. `full` reports loading, slow,
 * and error; `loading-only` reports loading/slow but keeps a failure silent.
 */
type MountStatusReporting = 'full' | 'loading-only';

export interface PageMountRequest {
  plugin: LoadedPlugin;
  child: HTMLElement;
  controller: PageRouteController;
  page: PageContextHost;
}

export interface PageMountCoordinatorDeps {
  getPlugin: (name: string) => LoadedPlugin | undefined;
  getRouteDefinition: (name: string) => PageRouteDefinition | undefined;
  /** The router's navigate, or `undefined` while the router is not created yet. */
  getNavigate: () => PageRouteControllerDeps['navigate'] | undefined;
  getLocation: PageRouteControllerDeps['getLocation'];
  theme: Pick<ThemeService, 'getTheme' | 'subscribeTheme'>;
  /** Creates the plugin context and mounts the plugin into `child`. */
  mount: (request: PageMountRequest) => PluginMountHandle;
}

interface ActiveMount {
  pluginName: string;
  child: HTMLElement;
  controller: PageRouteController;
  mount: PluginMountHandle | null;
  unsubscribeTheme: () => void;
}

const UNMOUNT_OPTIONS = {clearStorage: false, closeReason: 'host-navigation'} as const;

/**
 * Owns the imperative mount state machine behind `PagePluginHost.svelte`: mount generations,
 * the grace/slow status timers, the active mount record, child-path updates, the hot-reload
 * transaction and disposal. Each mount lives in its own child container inside the stable
 * host node, so disposing a stale generation only clears that generation's DOM.
 */
export class PageMountCoordinator {
  private host: HTMLElement | undefined;
  private currentName: string | null = null;
  private childPath = '';
  private generation = 0;
  private active: ActiveMount | null = null;
  private pageHeader: PageHeader | undefined;
  private loadingTimer: ReturnType<typeof setTimeout> | undefined;
  private slowTimer: ReturnType<typeof setTimeout> | undefined;
  private statusState = $state<MountStatus>('none');
  private statusPluginState = $state.raw<LoadedPlugin | null>(null);

  constructor(private readonly deps: PageMountCoordinatorDeps) {}

  public get status(): MountStatus {
    return this.statusState;
  }

  /** The plugin the current status panel talks about; `null` while the status is `none`. */
  public get statusPlugin(): LoadedPlugin | null {
    return this.statusPluginState;
  }

  /** Sets the DOM node children mount into. A target set while detached does not mount. */
  public attach(node: HTMLElement): void {
    this.host = node;
  }

  public setPageHeader(pageHeader: PageHeader): void {
    this.pageHeader = pageHeader;

    pageHeader.setTheme(this.deps.theme.getTheme());

    if (this.active === null) {
      this.mountCurrent();
    }
  }

  public detach(): void {
    this.host = undefined;
  }

  /** Disposes the current mount and mounts `name`, only when the effective target changed. */
  public setTarget(name: string | null, childPath: string): void {
    if (name === this.currentName) {
      return;
    }

    this.disposeActive();

    this.currentName = name;
    this.childPath = childPath;

    this.mountCurrent();
  }

  /** Feeds a child-path change to the mount of `name`, whether or not it has settled yet. */
  public setPath(name: string, childPath: string): void {
    if (name === this.currentName) {
      this.childPath = childPath;
    }

    if (this.active?.pluginName === name) {
      this.active.controller.setPath(childPath);
    }
  }

  /**
   * Disposes the failed/pending mount (its context signal aborts) and mounts again in a fresh
   * child container with the same instance id and preserved storage.
   */
  public retry(): void {
    this.disposeActive();
    this.mountCurrent();
  }

  public handleSandboxReload(detail: SandboxReloadDetail): void {
    // Only the host currently showing the reloaded page acts; others leave it to their own.
    if (this.active === null || detail.pluginName !== this.currentName) {
      return;
    }

    detail.register(this.remount(detail.next, detail.prior));
  }

  /**
   * Re-mounts the active page with a hot-reloaded module as one transaction: dispose the live
   * instance, mount the candidate, and on failure dispose it and remount the prior module (same
   * instance id, storage preserved). Reports success/failure back to the sandbox reload
   * coordinator so it can commit or roll back the registry.
   *
   * The candidate reports loading/slow but never its error: a failed candidate is followed by
   * a rollback, and the rollback reports the full status. A broken prior module therefore shows
   * the error panel + Retry instead of leaving the page blank.
   *
   * A candidate that failed after something else superseded it (navigation, Retry, another
   * reload) rolls back nothing: the newer mount is not this transaction's to dispose. The
   * result is still the candidate's own.
   */
  public async remount(next: LoadedPlugin, prior: LoadedPlugin): Promise<boolean> {
    this.disposeActive();

    const candidate = this.mountRecord(next, 'loading-only');
    const candidateGeneration = this.generation;

    if (await candidate) {
      return true;
    }

    if (candidateGeneration !== this.generation) {
      return false;
    }

    this.disposeActive();
    await this.mountRecord(prior, 'full');

    return false;
  }

  public dispose(): void {
    this.disposeActive();
    this.pageHeader?.dispose();

    this.pageHeader = undefined;
  }

  private clearTimers(): void {
    if (this.loadingTimer !== undefined) {
      clearTimeout(this.loadingTimer);

      this.loadingTimer = undefined;
    }

    if (this.slowTimer !== undefined) {
      clearTimeout(this.slowTimer);

      this.slowTimer = undefined;
    }
  }

  private resetStatus(): void {
    this.clearTimers();

    this.statusState = 'none';
    this.statusPluginState = null;
  }

  /**
   * Arms the grace and slow-deadline timers for a mount generation. Both callbacks are
   * generation-guarded so no state from a superseded mount may ever show.
   */
  private beginStatus(thisGeneration: number, plugin: LoadedPlugin): void {
    this.clearTimers();

    this.statusState = 'pending';
    this.statusPluginState = plugin;

    this.loadingTimer = setTimeout(
      () => {
        if (thisGeneration === this.generation && this.statusState === 'pending') {
          this.statusState = 'loading';
        }
      },
      PAGE_PLUGIN_LOADING_DELAY_MS,
    );

    this.slowTimer = setTimeout(
      () => {
        if (
          thisGeneration === this.generation
          && (this.statusState === 'pending' || this.statusState === 'loading')
        ) {
          this.statusState = 'slow';
        }
      },
      PAGE_PLUGIN_SLOW_TIMEOUT_MS,
    );
  }

  private disposeActive(): void {
    // A plugin load failure can dispose without a replacement mount. Invalidate
    // pending async createInstance calls so late resolutions are always torn down.
    this.generation += 1;

    this.resetStatus();

    if (this.active === null) {
      return;
    }

    this.active.controller.complete();
    this.active.mount?.dispose(UNMOUNT_OPTIONS);
    this.active.unsubscribeTheme();
    this.active.child.remove();

    this.active = null;
  }

  private mountCurrent(): void {
    if (this.currentName === null) {
      return;
    }

    const plugin = this.deps.getPlugin(this.currentName);

    if (
      this.host === undefined || plugin === undefined || plugin.entry.type !== 'page' || this.pageHeader === undefined
    ) {
      return;
    }

    void this.mountRecord(plugin, 'full');
  }

  /**
   * Mounts a page plugin into a fresh child container, tracking it as the active mount, and
   * resolves once the mount settles: `true` when `createInstance` succeeded, `false` on
   * failure. A navigation that supersedes this mount before an async `createInstance` resolves
   * disposes the stale instance against its own child, leaving the current page untouched.
   *
   * When `statusReporting` is `loading-only` (sandbox hot-reload candidate) a failed mount
   * leaves no host-owned error panel; loading/slow still report so a hung candidate is visible
   * while the transaction waits.
   */
  private mountRecord(plugin: LoadedPlugin, statusReporting: MountStatusReporting): Promise<boolean> {
    const host = this.host;

    if (host === undefined) {
      return Promise.resolve(false);
    }

    this.generation += 1;
    const thisGeneration = this.generation;

    const child = host.ownerDocument.createElement('div');

    child.className = 'mndw-page-plugin__mount';
    child.dataset.theme = this.deps.theme.getTheme();
    const unsubscribeTheme = this.deps.theme.subscribeTheme((theme) => {
      child.dataset.theme = theme;

      this.pageHeader?.setTheme(theme);
    });

    host.appendChild(child);

    const definition = this.deps.getRouteDefinition(plugin.entry.name);

    if (definition === undefined) {
      unsubscribeTheme();
      child.remove();

      return Promise.resolve(false);
    }

    this.beginStatus(thisGeneration, plugin);

    const navigate = this.deps.getNavigate();
    const controller = new PageRouteController(
      definition.route,
      this.childPath,
      {
        navigate: (pathname, options) => {
          if (navigate === undefined) {
            return Promise.reject(new Error('Host router is unavailable'));
          }

          return navigate(pathname, options);
        },
        getLocation: this.deps.getLocation,
      },
    );
    const record: ActiveMount = {
      pluginName: plugin.entry.name,
      child,
      controller,
      mount: null,
      unsubscribeTheme,
    };

    this.active = record;

    const pageHeader = this.pageHeader;

    if (pageHeader === undefined) {
      unsubscribeTheme();
      child.remove();

      return Promise.resolve(false);
    }

    const page = pageHeader.createMount(plugin.entry.name);
    const mount = this.deps.mount({plugin, child, controller, page});

    record.mount = mount;

    return mount.whenReady().then((ready) => {
      if (thisGeneration !== this.generation) {
        // The shared mount handle tears down late instances against their own child.
        child.remove();
      } else {
        this.clearTimers();

        if (ready) {
          this.statusState = 'none';
          this.statusPluginState = null;
        } else if (statusReporting === 'full') {
          // Plugin-side error DOM (a partial render before createInstance failed)
          // must not stay visible alongside the host-owned error panel.
          child.replaceChildren();

          this.statusState = 'error';
        } else {
          // A failed hot-reload candidate stays silent: the caller immediately
          // disposes it and mounts the prior module, whose status is the final one.
          this.statusState = 'none';
          this.statusPluginState = null;
        }
      }

      return ready;
    });
  }
}
