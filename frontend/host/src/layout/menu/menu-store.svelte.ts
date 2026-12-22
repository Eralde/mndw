import {SvelteMap, SvelteSet} from 'svelte/reactivity';
import {STORAGE_PREFIX} from '../../constants.js';
import {HOST_PATHS} from '../../router/host-routes.js';
import {getPagePluginCandidates} from '../../runtime/page-plugin-candidates.js';
import type {PluginRegistry} from '../../runtime/plugin-registry.js';
import {getPluginListSnapshot} from '../../runtime/plugin-load-state.svelte.js';
import {hostT} from '../../services/host-i18n.svelte.js';
import {onResetToLogin} from '../../state/app.svelte.js';
import type {MgmtClient} from '../../services/mgmt-client.js';
import type {ToastStore} from '../../services/toast/toast.svelte.js';
import {MenuHistory} from './menu-history.js';
import {
  type MenuAvailableItem,
  type MenuLayoutV1,
  type MenuState,
  defaultMenuLayout,
  hiddenIds,
  layoutsEqual,
  normalizeMenuLayout,
  pruneDeleted,
  reconcileMenuLayout,
} from './menu-layout.js';

/** Key of the toast that offers "Undo" after a group was deleted. Any other change of the menu dismisses it. */
export const MENU_GROUP_DELETED_TOAST_KEY = 'menu-group-deleted';

export const MENU_SAVE_DELAY_MS = 800;
export const MENU_SAVED_VISIBLE_MS = 3000;

const COLLAPSED_STORAGE_KEY = `${STORAGE_PREFIX}:menu:collapsed`;

/** What the sidebar needs of an item beyond the model's id and label. */
export interface MenuNavItem extends MenuAvailableItem {
  route: string;
  /** The page failed to load: the sidebar shows the warning icon. */
  failed: boolean;
}

/**
 * Everything the sidebar could draw now: Dashboard, Entware and the page plugins. Settings is outside the list. The
 * labels follow the host locale, and the page plugins appear when the registry loads them.
 */
export const getMenuNavItems = (registry: Pick<PluginRegistry, 'getPages'>): MenuNavItem[] => {
  return [
    {id: 'host:dashboard', label: hostT('nav.dashboard'), route: HOST_PATHS.dashboard, failed: false},
    {id: 'host:packages', label: hostT('nav.package-manager'), route: HOST_PATHS.packages, failed: false},
    ...getPagePluginCandidates(registry).map((page): MenuNavItem => ({
      id: `plugin:${page.name}`,
      label: page.label,
      route: page.route,
      failed: page.status !== 'loaded',
    })),
  ];
};

/** Receives the current layout (the stored one or the computed default) and the rows to step over. */
export type MenuOperation = (layout: MenuLayoutV1, unavailable: ReadonlySet<string>) => MenuLayoutV1;

/** `idle`: not asked yet. `failed`: the stored menu could not be read; the sidebar draws the default, nothing is edited. */
export type MenuLoadState = 'idle' | 'loading' | 'ready' | 'failed';

/** `saving` runs from the first edit until the device answers. `failed` keeps the edits until a write succeeds. */
export type MenuSaveState = 'idle' | 'saving' | 'saved' | 'failed';

export interface MenuStoreDeps {
  mgmtClient: Pick<MgmtClient, 'getMenu' | 'putMenu' | 'deleteMenu'>;
  getAvailable: () => readonly MenuAvailableItem[];
  /** Ids of every installed plugin (`plugin:<name>`), or `undefined` while the plugin list has not loaded. */
  getInstalledIds?: () => ReadonlySet<string> | undefined;
  toast?: Pick<ToastStore, 'dismissKey'>;
  storage?: Pick<Storage, 'getItem' | 'setItem'>;
}

/** Plugins the plugin list names; a deleted plugin is dropped from the menu only once the list is known. */
export const installedPluginIds = (): ReadonlySet<string> | undefined => {
  const snapshot = getPluginListSnapshot();

  return snapshot === null ? undefined : new SvelteSet(snapshot.map((entry) => `plugin:${entry.name}`));
};

/**
 * The sidebar menu: the layout stored on the device, the edits made to it and the browser-only open/closed state of
 * the groups. Every edit shows at once and is written to the device as one PUT after the edits stop; the whole menu
 * goes in each write, so the last write wins and a failed one is simply tried again.
 */
export class MenuStore {
  private layoutValue = $state<MenuState>(null);
  private loadStateValue = $state<MenuLoadState>('idle');
  private saveStateValue = $state<MenuSaveState>('idle');
  private collapsedIds = $state<string[]>([]);
  // The history is not reactive itself: this counter makes `canUndo` and `canRedo` follow it.
  private historyRevision = $state(0);

  private readonly history = new MenuHistory(null);
  /**
   * What the editor said about each step of the history, keyed by the states on both sides of the step. It lives here
   * because it is only true for this history: `adopt` and `clear` empty it together with the history.
   */
  public readonly stepNotes = new SvelteMap<string, {text: string; rowId: string | undefined}>();
  /** Changes with every new value of the menu; `savedRevision` is the one the device is known to hold. */
  private revision = 0;
  private savedRevision = 0;
  /** Bumped by `clear`: answers that belong to an earlier session are ignored. */
  private session = 0;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private savedTimer: ReturnType<typeof setTimeout> | undefined;
  private inFlight: Promise<void> | undefined;
  private loading: Promise<void> | undefined;
  private removeListeners: (() => void) | undefined;

  constructor(private readonly deps: MenuStoreDeps) {
    this.collapsedIds = this.readCollapsed();
  }

  /** The stored layout; `null` means none is stored and the computed default applies. */
  public get layout(): MenuState {
    return this.layoutValue;
  }

  /** What the sidebar and the editor show: the stored layout, or the default for what is available now. */
  public get current(): MenuLayoutV1 {
    return this.layoutValue ?? defaultMenuLayout(this.deps.getAvailable());
  }

  public get loadState(): MenuLoadState {
    return this.loadStateValue;
  }

  public get saveState(): MenuSaveState {
    return this.saveStateValue;
  }

  public get canUndo(): boolean {
    void this.historyRevision;

    return this.history.canUndo;
  }

  public get canRedo(): boolean {
    void this.historyRevision;

    return this.history.canRedo;
  }

  public isCollapsed(groupId: string): boolean {
    return this.collapsedIds.includes(groupId);
  }

  public setCollapsed(groupId: string, collapsed: boolean): void {
    if (this.isCollapsed(groupId) === collapsed) {
      return;
    }

    this.collapsedIds = collapsed
      ? [...this.collapsedIds, groupId]
      : this.collapsedIds.filter((id) => id !== groupId);

    this.writeCollapsed();
  }

  /**
   * Starts a session: listens for the page being left and for the tab coming back, and reads the stored menu. Called
   * at login; a second call (the shell retries its start) reads the menu again instead of listening twice.
   */
  public start(): Promise<void> {
    this.listen();

    return this.loadStateValue === 'ready' ? this.reload() : this.load();
  }

  /** Reads the stored menu. After a failure it is the "try again". Edits are refused until it has succeeded. */
  public load(): Promise<void> {
    this.loading ??= this.readStored();

    return this.loading;
  }

  /**
   * Reads the stored menu again, for a return to the page or to the Menu tab. A pending, running or failed write
   * wins over the device; a different value from the device replaces the local one and the history with it.
   */
  public async reload(): Promise<void> {
    if (this.loadStateValue !== 'ready') {
      return this.load();
    }

    if (this.revision !== this.savedRevision || this.inFlight !== undefined) {
      return;
    }

    const {session, revision} = this;
    let stored: MenuState;

    try {
      stored = await this.deps.mgmtClient.getMenu();
    } catch {
      // The local menu stays; the next return to the page asks again.
      return;
    }

    // An edit made while the request ran is newer than the answer.
    if (session !== this.session || revision !== this.revision || this.inFlight !== undefined) {
      return;
    }

    if (!layoutsEqual(stored, this.layoutValue)) {
      this.adopt(stored);
    }
  }

  /**
   * Applies one edit to the current menu. Returns false when nothing changed: the menu is not loaded, or the
   * operation refused or had nothing to do. A real change enters the history and is saved soon.
   */
  public edit(operation: MenuOperation): boolean {
    if (this.loadStateValue !== 'ready') {
      return false;
    }

    const available = this.deps.getAvailable();
    const base = this.editBase(available);
    const next = operation(base, hiddenIds(base, available));

    if (next === base) {
      return false;
    }

    if (!this.history.record(next)) {
      return false;
    }

    this.dismissToast();
    this.changed(next);

    return true;
  }

  /** Back to the computed default: the stored layout is deleted from the device at once. One undo step. */
  public async reset(): Promise<void> {
    if (this.loadStateValue !== 'ready') {
      return;
    }

    if (this.history.record(null)) {
      this.dismissToast();
      this.changed(null, true);
    }

    return this.flush();
  }

  public undo(): boolean {
    return this.step(this.history.undo());
  }

  public redo(): boolean {
    return this.step(this.history.redo());
  }

  /** Writes what is pending now. Resolves when the device has answered; a failure shows as `saveState`. */
  public flush(): Promise<void> {
    this.cancelSaveTimer();

    if (this.revision === this.savedRevision) {
      return this.inFlight ?? Promise.resolve();
    }

    if (this.inFlight === undefined) {
      const run = this.drain();

      this.inFlight = run;

      // Cleared here and not inside `drain`: a run that ends before its first pause would clear the field first.
      void run.then(() => {
        if (this.inFlight === run) {
          this.inFlight = undefined;
        }
      });
    }

    return this.inFlight;
  }

  /** Forgets the session: the menu, the history, the timers and the listeners. Called at logout. */
  public clear(): void {
    this.session += 1;
    this.cancelSaveTimer();
    this.cancelSavedTimer();
    this.removeListeners?.();
    this.removeListeners = undefined;
    this.inFlight = undefined;
    this.loading = undefined;
    this.history.reset(null);
    this.stepNotes.clear();
    this.historyRevision += 1;
    this.layoutValue = null;
    this.loadStateValue = 'idle';
    this.saveStateValue = 'idle';
    this.revision = 0;
    this.savedRevision = 0;
  }

  /** The current menu with the plugins that came or went since: what an edit starts from. */
  private editBase(available: readonly MenuAvailableItem[]): MenuLayoutV1 {
    const base = reconcileMenuLayout(this.layoutValue ?? defaultMenuLayout(available), available);
    const installed = this.deps.getInstalledIds?.();

    return installed === undefined ? base : pruneDeleted(base, installed);
  }

  private readStored(): Promise<void> {
    const {session} = this;

    if (this.loadStateValue === 'idle') {
      this.loadStateValue = 'loading';
    }

    return this.deps.mgmtClient.getMenu().then(
      (stored) => {
        if (session !== this.session) {
          return;
        }

        this.loading = undefined;
        this.adopt(stored);
        this.loadStateValue = 'ready';
      },
      () => {
        if (session !== this.session) {
          return;
        }

        this.loading = undefined;
        this.loadStateValue = 'failed';
      },
    );
  }

  /** Takes a value the device holds as the menu, and forgets the history that led somewhere else. */
  private adopt(stored: MenuState): void {
    this.history.reset(stored);
    this.stepNotes.clear();
    this.historyRevision += 1;
    this.layoutValue = stored;
    this.revision += 1;
    this.savedRevision = this.revision;
  }

  private step(state: MenuState | undefined): boolean {
    if (state === undefined) {
      return false;
    }

    this.dismissToast();
    this.changed(state);

    return true;
  }

  private changed(next: MenuState, immediate = false): void {
    this.layoutValue = next;
    this.historyRevision += 1;
    this.revision += 1;
    this.cancelSavedTimer();
    this.saveStateValue = 'saving';
    this.writeCollapsed();

    if (!immediate) {
      this.scheduleSave();
    }
  }

  private dismissToast(): void {
    this.deps.toast?.dismissKey(MENU_GROUP_DELETED_TOAST_KEY);
  }

  private scheduleSave(): void {
    this.cancelSaveTimer();

    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;

      void this.flush();
    }, MENU_SAVE_DELAY_MS);
  }

  private cancelSaveTimer(): void {
    if (this.saveTimer !== undefined) {
      clearTimeout(this.saveTimer);

      this.saveTimer = undefined;
    }
  }

  private cancelSavedTimer(): void {
    if (this.savedTimer !== undefined) {
      clearTimeout(this.savedTimer);

      this.savedTimer = undefined;
    }
  }

  /** Writes until the device holds the newest value: one request at a time, each with the menu as it is then. */
  private async drain(): Promise<void> {
    const {session} = this;

    while (this.revision !== this.savedRevision) {
      const {revision} = this;
      const snapshot = this.layoutValue;

      this.saveStateValue = 'saving';

      try {
        await this.send(snapshot, false);
      } catch {
        // Any refusal is a failure to the user, a 400 or 413 included: the edits stay and the next write retries.
        if (session === this.session) {
          this.saveStateValue = 'failed';
        }

        return;
      }

      if (session !== this.session) {
        return;
      }

      this.savedRevision = revision;
    }

    this.saveStateValue = 'saved';
    this.savedTimer = setTimeout(() => {
      this.savedTimer = undefined;

      if (this.saveStateValue === 'saved') {
        this.saveStateValue = 'idle';
      }
    }, MENU_SAVED_VISIBLE_MS);
  }

  private send(snapshot: MenuState, keepalive: boolean): Promise<void> {
    const options = keepalive ? {keepalive: true} : undefined;

    return snapshot === null
      ? this.deps.mgmtClient.deleteMenu(options)
      : this.deps.mgmtClient.putMenu(normalizeMenuLayout(snapshot), options);
  }

  /** The page is going away: send now with keepalive and retain the timer for a possible bfcache restore. */
  private sendOnLeave(): void {
    if (this.revision === this.savedRevision) {
      return;
    }

    this.send(this.layoutValue, true).catch(() => {});
  }

  private listen(): void {
    if (this.removeListeners !== undefined) {
      return;
    }

    const handlePageHide = (): void => this.sendOnLeave();
    const handleVisibility = (): void => {
      if (document.visibilityState === 'visible') {
        void this.reload();
      }
    };

    window.addEventListener('pagehide', handlePageHide);
    document.addEventListener('visibilitychange', handleVisibility);

    this.removeListeners = () => {
      window.removeEventListener('pagehide', handlePageHide);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }

  private readCollapsed(): string[] {
    try {
      const raw = (this.deps.storage ?? globalThis.localStorage).getItem(COLLAPSED_STORAGE_KEY);
      const parsed: unknown = raw === null ? [] : JSON.parse(raw);

      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
    } catch {
      return [];
    }
  }

  /** Writes the closed groups; ids of groups that are not in the menu any more are dropped on the way. */
  private writeCollapsed(): void {
    const groups = this.current.items.flatMap((entry) => entry.kind === 'group' ? [entry.id] : []);
    const kept = this.collapsedIds.filter((id) => groups.includes(id));

    if (kept.length !== this.collapsedIds.length) {
      this.collapsedIds = kept;
    }

    try {
      (this.deps.storage ?? globalThis.localStorage).setItem(COLLAPSED_STORAGE_KEY, JSON.stringify(kept));
    } catch {
      // A browser that refuses storage keeps the state for this page only.
    }
  }
}

export interface CreateMenuStoreDeps {
  mgmtClient: MenuStoreDeps['mgmtClient'];
  registry: Pick<PluginRegistry, 'getPages'>;
  toast: MenuStoreDeps['toast'];
  storage?: MenuStoreDeps['storage'];
}

/** The menu of the running host: what the sidebar can draw comes from the registry, and a return to login clears it. */
export const createMenuStore = (deps: CreateMenuStoreDeps): MenuStore => {
  const store = new MenuStore({
    mgmtClient: deps.mgmtClient,
    toast: deps.toast,
    storage: deps.storage,
    getAvailable: () => getMenuNavItems(deps.registry),
    getInstalledIds: installedPluginIds,
  });

  // The menu belongs to the session: whichever way the app goes back to login, the next login starts from the device.
  onResetToLogin(() => store.clear());

  return store;
};
