// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import iconList from '../../runtime/fixtures/mgmt/menu-icons.json';
import type {MenuIconUploadResult} from '../../services/mgmt-client.js';
import {HostApiError} from '../../services/rest.js';
import type {UploadedMenuIcon} from './menu-icon-library.js';
import {
  type MenuAvailableItem,
  type MenuLayoutV1,
  type MenuState,
  addGroup,
  addSeparator,
  deleteGroup,
  moveDown,
  moveUp,
} from './menu-layout.js';
import {
  MENU_GROUP_DELETED_TOAST_KEY,
  MENU_SAVED_VISIBLE_MS,
  MENU_SAVE_DELAY_MS,
  MenuStore,
  type MenuStoreDeps,
} from './menu-store.svelte.js';

const STORED: MenuLayoutV1 = {
  version: 1,
  items: [
    {kind: 'item', id: 'host:dashboard'},
    {kind: 'item', id: 'host:packages'},
    {kind: 'item', id: 'plugin:alpha'},
  ],
};

const ALL: MenuAvailableItem[] = [
  {id: 'host:dashboard', label: 'Dashboard'},
  {id: 'host:packages', label: 'Entware'},
  {id: 'plugin:alpha', label: 'Alpha'},
];

const ids = (layout: MenuState): string[] => (layout?.items ?? []).map((entry) => entry.id);

const deferred = (): {promise: Promise<void>; resolve: () => void; reject: (error: unknown) => void} => {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });

  return {promise, resolve, reject};
};

interface Fixture {
  store: MenuStore;
  getMenu: ReturnType<typeof vi.fn<() => Promise<MenuState>>>;
  putMenu: ReturnType<typeof vi.fn<(layout: MenuLayoutV1, options?: {keepalive?: boolean}) => Promise<void>>>;
  deleteMenu: ReturnType<typeof vi.fn<(options?: {keepalive?: boolean}) => Promise<void>>>;
  getMenuIcons: ReturnType<typeof vi.fn<() => Promise<UploadedMenuIcon[]>>>;
  uploadMenuIcon: ReturnType<typeof vi.fn<(name: string, svg: string) => Promise<MenuIconUploadResult>>>;
  deleteMenuIcon: ReturnType<typeof vi.fn<(id: string) => Promise<void>>>;
  dismissKey: ReturnType<typeof vi.fn<(key: string) => void>>;
  storage: Map<string, string>;
  available: {items: MenuAvailableItem[]};
  installed: {ids: ReadonlySet<string> | undefined};
}

const setup = async (stored: MenuState = STORED, over: Partial<MenuStoreDeps> = {}): Promise<Fixture> => {
  const getMenu = vi.fn<() => Promise<MenuState>>(() => Promise.resolve(stored));
  const putMenu = vi.fn<(layout: MenuLayoutV1, options?: {keepalive?: boolean}) => Promise<void>>(() =>
    Promise.resolve()
  );
  const deleteMenu = vi.fn<(options?: {keepalive?: boolean}) => Promise<void>>(() => Promise.resolve());
  const getMenuIcons = vi.fn<() => Promise<UploadedMenuIcon[]>>(() => Promise.resolve([]));
  const uploadMenuIcon = vi.fn<(name: string, svg: string) => Promise<MenuIconUploadResult>>();
  const deleteMenuIcon = vi.fn<(id: string) => Promise<void>>(() => Promise.resolve());
  const dismissKey = vi.fn<(key: string) => void>();
  const storage = new Map<string, string>();
  const available = {items: [...ALL]};
  const installed: Fixture['installed'] = {ids: undefined};
  const store = new MenuStore({
    mgmtClient: {getMenu, putMenu, deleteMenu, getMenuIcons, uploadMenuIcon, deleteMenuIcon},
    getAvailable: () => available.items,
    getInstalledIds: () => installed.ids,
    toast: {dismissKey},
    storage: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => void storage.set(key, value),
    },
    ...over,
  });

  await store.load();

  return {
    store,
    getMenu,
    putMenu,
    deleteMenu,
    getMenuIcons,
    uploadMenuIcon,
    deleteMenuIcon,
    dismissKey,
    storage,
    available,
    installed,
  };
};

describe('MenuStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('loading', () => {
    it('adopts the stored menu', async () => {
      const {store} = await setup();

      expect(store.loadState).toBe('ready');
      expect(store.layout).toEqual(STORED);
    });

    it('keeps "no layout" as the computed default', async () => {
      const {store} = await setup(null);

      expect(store.layout).toBeNull();
      expect(ids(store.current)).toEqual(['host:dashboard', 'host:packages', 's-default', 'plugin:alpha']);
    });

    it('refuses edits after a failed read, so the default can never overwrite the stored menu', async () => {
      const {store, getMenu, putMenu} = await setup();

      store.clear();
      getMenu.mockRejectedValue(new Error('offline'));

      await store.load();

      expect(store.loadState).toBe('failed');
      expect(store.edit((layout) => moveDown(layout, 'host:dashboard'))).toBe(false);

      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).not.toHaveBeenCalled();
    });

    it('reads again on "try again" and then accepts edits', async () => {
      const {store, getMenu} = await setup();

      store.clear();
      getMenu.mockRejectedValueOnce(new Error('offline'));

      await store.load();
      await store.load();

      expect(store.loadState).toBe('ready');
      expect(store.edit((layout) => moveDown(layout, 'host:dashboard'))).toBe(true);
    });

    it('refuses edits before the first answer', async () => {
      const {store, getMenu} = await setup();

      store.clear();
      getMenu.mockReturnValue(new Promise(() => {}));

      void store.load();

      expect(store.loadState).toBe('loading');
      expect(store.edit((layout) => moveDown(layout, 'host:dashboard'))).toBe(false);
    });
  });

  describe('writing', () => {
    it('sends one PUT with the whole menu after a burst of edits', async () => {
      const {store, putMenu} = await setup();

      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS - 1);
      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS - 1);

      expect(putMenu).not.toHaveBeenCalled();
      expect(store.saveState).toBe('saving');

      await vi.advanceTimersByTimeAsync(1);

      expect(putMenu).toHaveBeenCalledTimes(1);
      expect(ids(putMenu.mock.calls[0]?.[0] ?? null)).toEqual(['host:packages', 'plugin:alpha', 'host:dashboard']);
      expect(store.saveState).toBe('saved');

      await vi.advanceTimersByTimeAsync(MENU_SAVED_VISIBLE_MS);

      expect(store.saveState).toBe('idle');
    });

    it('never has two writes in flight and then sends the newest menu', async () => {
      const {store, putMenu} = await setup();
      const first = deferred();

      putMenu.mockReturnValueOnce(first.promise);
      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);
      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).toHaveBeenCalledTimes(1);

      first.resolve();
      await vi.advanceTimersByTimeAsync(0);

      expect(putMenu).toHaveBeenCalledTimes(2);
      expect(ids(putMenu.mock.calls[1]?.[0] ?? null)).toEqual(['host:packages', 'plugin:alpha', 'host:dashboard']);
      expect(store.saveState).toBe('saved');
    });

    it.each([
      ['a network error', new Error('offline')],
      ['a refused body (400)', Object.assign(new Error('bad'), {status: 400})],
      ['a body that is too large (413)', Object.assign(new Error('large'), {status: 413})],
    ])('keeps the edits and retries on the next edit after %s', async (_name, error) => {
      const {store, putMenu} = await setup();

      putMenu.mockRejectedValueOnce(error);
      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(store.saveState).toBe('failed');
      expect(ids(store.layout)).toEqual(['host:packages', 'host:dashboard', 'plugin:alpha']);

      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).toHaveBeenCalledTimes(2);
      expect(ids(putMenu.mock.calls[1]?.[0] ?? null)).toEqual(['host:packages', 'plugin:alpha', 'host:dashboard']);
      expect(store.saveState).toBe('saved');
    });

    it('sends the failed menu again on flush, the "try again" button', async () => {
      const {store, putMenu} = await setup();

      putMenu.mockRejectedValueOnce(new Error('offline'));
      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);
      await store.flush();

      expect(putMenu).toHaveBeenCalledTimes(2);
      expect(store.saveState).toBe('saved');
    });

    it('sends a waiting write at once, with keepalive, when the page is left', async () => {
      const {store, putMenu} = await setup();

      void store.start();
      await vi.advanceTimersByTimeAsync(0);
      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      window.dispatchEvent(new Event('pagehide'));

      expect(putMenu).toHaveBeenCalledTimes(1);
      expect(putMenu.mock.calls[0]?.[1]).toEqual({keepalive: true});

      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).toHaveBeenCalledTimes(2);
      expect(putMenu.mock.calls[1]?.[1]).toBeUndefined();
    });

    it('sends nothing when the page is left with nothing waiting', async () => {
      const {store, putMenu} = await setup();

      void store.start();
      window.dispatchEvent(new Event('pagehide'));

      expect(putMenu).not.toHaveBeenCalled();
    });

    it('finishes save bookkeeping and permits a reload after a pagehide restore', async () => {
      const {store, getMenu, putMenu} = await setup();

      await store.start();
      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      window.dispatchEvent(new Event('pagehide'));

      expect(store.saveState).toBe('saving');

      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).toHaveBeenCalledTimes(2);
      expect(store.saveState).toBe('saved');

      const readsBeforeReturn = getMenu.mock.calls.length;

      document.dispatchEvent(new Event('visibilitychange'));

      expect(getMenu).toHaveBeenCalledTimes(readsBeforeReturn + 1);
    });

    it('writes only the entries the daemon can hold', async () => {
      const {store, putMenu} = await setup();

      store.edit((layout) => addSeparator(layout, 's-new'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(ids(putMenu.mock.calls[0]?.[0] ?? null)).toEqual([...ids(STORED), 's-new']);
    });
  });

  describe('editing', () => {
    it('adds no history step and no write for an operation that changes nothing', async () => {
      const {store, putMenu} = await setup();

      expect(store.edit((layout) => moveUp(layout, 'host:dashboard'))).toBe(false);
      expect(store.canUndo).toBe(false);

      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).not.toHaveBeenCalled();
      expect(store.saveState).toBe('idle');
    });

    it('hands the operation the rows to step over: items that are not available', async () => {
      const {store, available} = await setup();

      available.items = ALL.filter(({id}) => id !== 'host:packages');

      let seen: ReadonlySet<string> = new Set();

      store.edit((layout, unavailable) => {
        seen = unavailable;

        return moveDown(layout, 'host:dashboard', unavailable);
      });

      expect([...seen]).toEqual(['host:packages']);
      expect(ids(store.layout)).toEqual(['host:packages', 'plugin:alpha', 'host:dashboard']);
    });

    it('starts from the default when no layout is stored, and keeps it as the stored value', async () => {
      const {store, putMenu} = await setup(null);

      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(ids(putMenu.mock.calls[0]?.[0] ?? null)).toEqual([
        'host:packages',
        'host:dashboard',
        's-default',
        'plugin:alpha',
      ]);
    });

    it('adds a plugin that came since the menu was stored, at the end', async () => {
      const {store, available} = await setup();

      available.items = [...ALL, {id: 'plugin:beta', label: 'Beta'}];

      store.edit((layout) => moveDown(layout, 'host:dashboard'));

      expect(ids(store.layout)).toEqual(['host:packages', 'host:dashboard', 'plugin:alpha', 'plugin:beta']);
    });

    it('drops a deleted plugin only once the plugin list is known', async () => {
      const {store, installed, available} = await setup({
        version: 1,
        items: [...STORED.items, {kind: 'item', id: 'plugin:gone'}],
      });

      store.edit((layout) => moveDown(layout, 'host:dashboard'));

      expect(ids(store.layout)).toContain('plugin:gone');

      installed.ids = new Set(available.items.map(({id}) => id));

      store.edit((layout) => moveDown(layout, 'host:dashboard'));

      expect(ids(store.layout)).not.toContain('plugin:gone');
    });

    it('dismisses the group-deleted toast on the next change, but not on an edit that did nothing', async () => {
      const {store, dismissKey} = await setup({
        version: 1,
        items: [...STORED.items, {kind: 'group', id: 'g-one', title: 'One', items: []}],
      });

      store.edit((layout) => moveUp(layout, 'host:dashboard'));

      expect(dismissKey).not.toHaveBeenCalled();

      store.edit((layout) => deleteGroup(layout, 'g-one'));

      expect(dismissKey).toHaveBeenCalledWith(MENU_GROUP_DELETED_TOAST_KEY);

      store.undo();

      expect(dismissKey).toHaveBeenCalledTimes(2);
    });
  });

  describe('undo and redo', () => {
    it('steps through the edits and saves each result as an ordinary edit', async () => {
      const {store, putMenu} = await setup();

      store.edit((layout) => moveDown(layout, 'host:dashboard'));

      expect(store.canUndo).toBe(true);
      expect(store.canRedo).toBe(false);
      expect(store.undo()).toBe(true);
      expect(store.layout).toEqual(STORED);
      expect(store.canRedo).toBe(true);

      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).toHaveBeenCalledTimes(1);
      expect(putMenu.mock.calls[0]?.[0]).toEqual(STORED);
      expect(store.redo()).toBe(true);
      expect(ids(store.layout)).toEqual(['host:packages', 'host:dashboard', 'plugin:alpha']);
    });

    it('does nothing with nothing to undo or redo', async () => {
      const {store, putMenu} = await setup();

      expect(store.undo()).toBe(false);
      expect(store.redo()).toBe(false);

      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).not.toHaveBeenCalled();
    });
  });

  describe('reset', () => {
    it('deletes the stored layout at once and is one undo step', async () => {
      const {store, putMenu, deleteMenu} = await setup();

      await store.reset();

      expect(deleteMenu).toHaveBeenCalledTimes(1);
      expect(store.layout).toBeNull();
      expect(store.saveState).toBe('saved');

      expect(store.undo()).toBe(true);
      expect(store.layout).toEqual(STORED);

      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).toHaveBeenCalledTimes(1);
      expect(putMenu.mock.calls[0]?.[0]).toEqual(STORED);
    });

    it('shows a failed delete as a save failure and keeps the default', async () => {
      const {store, deleteMenu} = await setup();

      deleteMenu.mockRejectedValueOnce(new Error('offline'));

      await store.reset();

      expect(store.saveState).toBe('failed');
      expect(store.layout).toBeNull();
    });

    it('sends a DELETE for an undo that returns to "no layout"', async () => {
      const {store, deleteMenu} = await setup(null);

      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      store.undo();
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(deleteMenu).toHaveBeenCalledTimes(1);
    });
  });

  describe('reading again', () => {
    const OTHER: MenuLayoutV1 = {version: 1, items: [{kind: 'item', id: 'plugin:alpha'}]};

    it('replaces a different menu and forgets the history built on the old one', async () => {
      const {store, getMenu, putMenu} = await setup();

      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      getMenu.mockResolvedValue(OTHER);

      await store.reload();

      expect(store.layout).toEqual(OTHER);
      expect(store.canUndo).toBe(false);

      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).toHaveBeenCalledTimes(1);
    });

    it('forgets the notes on the history together with it, when the device holds another menu', async () => {
      const {store, getMenu} = await setup();

      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      store.stepNotes.set('step', {text: 'moved', rowId: undefined});

      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      getMenu.mockResolvedValue(OTHER);

      await store.reload();

      expect(store.stepNotes.size).toBe(0);
    });

    it('keeps the history when the device holds the same menu', async () => {
      const {store, getMenu} = await setup();

      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      getMenu.mockResolvedValue(store.layout);

      await store.reload();

      expect(store.canUndo).toBe(true);
    });

    it('leaves a pending write alone', async () => {
      const {store, getMenu} = await setup();

      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      getMenu.mockClear();

      await store.reload();

      expect(getMenu).not.toHaveBeenCalled();
    });

    it('leaves a failed write alone', async () => {
      const {store, getMenu, putMenu} = await setup();

      putMenu.mockRejectedValueOnce(new Error('offline'));
      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);
      getMenu.mockClear();

      await store.reload();

      expect(getMenu).not.toHaveBeenCalled();
      expect(store.saveState).toBe('failed');
    });

    it('ignores an answer that arrives after an edit made meanwhile', async () => {
      const {store, getMenu} = await setup();
      let answer!: (layout: MenuState) => void;

      getMenu.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );

      const reading = store.reload();

      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      answer(OTHER);
      await reading;

      expect(ids(store.layout)).toEqual(['host:packages', 'host:dashboard', 'plugin:alpha']);
    });

    it('keeps the local menu when the read fails', async () => {
      const {store, getMenu} = await setup();

      getMenu.mockRejectedValue(new Error('offline'));

      await store.reload();

      expect(store.layout).toEqual(STORED);
      expect(store.loadState).toBe('ready');
    });

    it('reads when the tab becomes visible again', async () => {
      const {store, getMenu} = await setup();

      void store.start();
      await vi.advanceTimersByTimeAsync(0);
      getMenu.mockClear();

      Object.defineProperty(document, 'visibilityState', {value: 'visible', configurable: true});
      document.dispatchEvent(new Event('visibilitychange'));

      expect(getMenu).toHaveBeenCalledTimes(1);
    });
  });

  describe('logout', () => {
    it('forgets the notes on the history', async () => {
      const {store} = await setup();

      store.stepNotes.set('step', {text: 'moved', rowId: undefined});
      store.clear();

      expect(store.stepNotes.size).toBe(0);
    });

    it('forgets the menu, the history and the timers, and ignores the answers still on their way', async () => {
      const {store, getMenu, putMenu} = await setup();
      const firstWrite = deferred();

      putMenu.mockReturnValueOnce(firstWrite.promise);
      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);
      store.edit((layout) => moveDown(layout, 'host:dashboard'));

      store.clear();
      firstWrite.resolve();
      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS + MENU_SAVED_VISIBLE_MS);

      expect(putMenu).toHaveBeenCalledTimes(1);
      expect(store.layout).toBeNull();
      expect(store.loadState).toBe('idle');
      expect(store.saveState).toBe('idle');
      expect(store.canUndo).toBe(false);

      getMenu.mockClear();

      await store.load();

      expect(getMenu).toHaveBeenCalledTimes(1);
      expect(store.layout).toEqual(STORED);
    });

    it('ignores a read that finishes after the logout', async () => {
      const {store, getMenu} = await setup();
      let answer!: (layout: MenuState) => void;

      store.clear();
      getMenu.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );

      const loading = store.load();

      store.clear();
      answer(STORED);
      await loading;

      expect(store.loadState).toBe('idle');
      expect(store.layout).toBeNull();
    });

    it('stops listening for the page being left', async () => {
      const {store, putMenu} = await setup();

      void store.start();
      store.edit((layout) => moveDown(layout, 'host:dashboard'));
      store.clear();
      window.dispatchEvent(new Event('pagehide'));

      expect(putMenu).not.toHaveBeenCalled();
    });
  });

  describe('closed groups', () => {
    const WITH_GROUPS: MenuLayoutV1 = {
      version: 1,
      items: [
        ...STORED.items,
        {kind: 'group', id: 'g-one', title: 'One', items: []},
        {kind: 'group', id: 'g-two', title: 'Two', items: []},
      ],
    };

    it('keeps the state in this browser, not on the device', async () => {
      const {store, storage, putMenu} = await setup(WITH_GROUPS);

      store.setCollapsed('g-one', true);

      expect(store.isCollapsed('g-one')).toBe(true);
      expect(storage.get('mndw:menu:collapsed')).toBe('["g-one"]');

      await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

      expect(putMenu).not.toHaveBeenCalled();
    });

    it('reads the stored state when the store is made', async () => {
      const storage = new Map([['mndw:menu:collapsed', '["g-two","not-a-group",7]']]);
      const {store} = await setup(
        WITH_GROUPS,
        {
          storage: {getItem: (key) => storage.get(key) ?? null, setItem: () => {}},
        },
      );

      expect(store.isCollapsed('g-two')).toBe(true);
      expect(store.isCollapsed('g-one')).toBe(false);
    });

    it('ignores storage that is not a list', async () => {
      const {store} = await setup(
        WITH_GROUPS,
        {
          storage: {getItem: () => '{"g-one":true}', setItem: () => {}},
        },
      );

      expect(store.isCollapsed('g-one')).toBe(false);
    });

    it('drops the ids of groups that are gone when it writes', async () => {
      const {store, storage} = await setup(WITH_GROUPS);

      store.setCollapsed('g-one', true);
      store.setCollapsed('g-two', true);
      store.edit((layout) => deleteGroup(layout, 'g-one'));

      expect(storage.get('mndw:menu:collapsed')).toBe('["g-two"]');
      expect(store.isCollapsed('g-one')).toBe(false);
    });

    it('starts a new group open', async () => {
      const {store} = await setup();

      store.edit((layout) => addGroup(layout, 'g-new', {title: 'New'}));

      expect(store.isCollapsed('g-new')).toBe(false);
    });
  });
});

// The daemon's own answer: the library with one icon.
const ROUTER = iconList.icons[0];
const ROUTER_REF = `upload:${ROUTER.id}`;
const GOOD_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M0 0"/></svg>';

const WITH_ICON: MenuLayoutV1 = {
  version: 1,
  items: [
    {kind: 'item', id: 'host:dashboard'},
    {kind: 'group', id: 'g-net', title: 'Network', icon: ROUTER_REF, items: [{kind: 'item', id: 'plugin:alpha'}]},
  ],
};

const svgFile = (content: string | Uint8Array<ArrayBuffer>, name = 'router.svg'): File => {
  return new File([content], name, {type: 'image/svg+xml'});
};

const iconOf = (id: string, name = id): UploadedMenuIcon => ({id, name, svg: GOOD_SVG});

const checkThrows = vi.hoisted(() => ({value: false}));

vi.mock('./svg-icon-check.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./svg-icon-check.js')>();

  return {
    ...actual,
    checkSvgIcon: (bytes: Uint8Array) => {
      if (checkThrows.value) {
        throw new Error('the checker broke');
      }

      return actual.checkSvgIcon(bytes);
    },
  };
});

describe('MenuStore icon library', () => {
  const withLibrary = async (stored: MenuState, icons: UploadedMenuIcon[]): Promise<Fixture> => {
    const fixture = await setup(stored);

    fixture.getMenuIcons.mockResolvedValue(icons);
    await fixture.store.loadIcons();

    return fixture;
  };

  afterEach(() => {
    checkThrows.value = false;

    vi.useRealTimers();
  });

  it('reads the library with the menu, knows its references and draws each icon from its bytes', async () => {
    const {store, getMenuIcons} = await setup(WITH_ICON);

    getMenuIcons.mockResolvedValue([ROUTER]);
    await store.start();

    expect(store.iconsState).toBe('ready');
    expect(store.icons).toEqual([ROUTER]);
    expect(store.knownIcons.has(ROUTER_REF)).toBe(true);
    expect(store.knownIcons.has('wifi')).toBe(true);
    expect(store.iconMask(ROUTER.id)).toBe(
      `url("data:image/svg+xml;base64,${btoa(ROUTER.svg)}")`,
    );
    expect(store.iconMask('000000000000')).toBeUndefined();
  });

  it('marks a failed library read, and the menu\'s "try again" reads it again', async () => {
    const {store, getMenu, getMenuIcons} = await setup();

    store.clear();
    getMenu.mockRejectedValueOnce(new Error('offline'));
    getMenuIcons.mockRejectedValueOnce(new Error('offline'));
    await store.start();

    expect(store.iconsState).toBe('failed');

    getMenuIcons.mockResolvedValue([ROUTER]);
    await store.load();

    expect(store.iconsState).toBe('ready');
    expect(store.icons).toEqual([ROUTER]);
  });

  it('uploads a checked file under its name and keeps it in the library, outside the history', async () => {
    const {store, uploadMenuIcon} = await withLibrary(STORED, []);

    uploadMenuIcon.mockResolvedValue({icon: ROUTER, created: true});

    expect(await store.uploadIcon(svgFile(GOOD_SVG))).toEqual({ok: true, icon: ROUTER});
    expect(uploadMenuIcon).toHaveBeenCalledWith('router', GOOD_SVG);
    expect(store.icons).toEqual([ROUTER]);
    expect(store.canUndo).toBe(false);
  });

  it('sends a leading BOM as it is, so the device stores exactly the file', async () => {
    const {store, uploadMenuIcon} = await withLibrary(STORED, []);
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(GOOD_SVG)]);

    uploadMenuIcon.mockResolvedValue({icon: ROUTER, created: true});
    await store.uploadIcon(svgFile(bytes));

    expect(uploadMenuIcon).toHaveBeenCalledWith('router', `\ufeff${GOOD_SVG}`);
  });

  it.each<[string, File, unknown]>([
    ['the name rule', svgFile(GOOD_SVG, '\u202e.svg'), {kind: 'name-invalid'}],
    ['the host check', svgFile('<svg xmlns="http://www.w3.org/2000/svg"/>'), {kind: 'refused', reason: 'no-viewbox'}],
    ['the size limit', svgFile(GOOD_SVG.padEnd(8193, ' ')), {kind: 'refused', reason: 'too-large'}],
  ])('refuses a file by %s without asking the device', async (_rule, file, problem) => {
    const {store, uploadMenuIcon} = await withLibrary(STORED, []);

    expect(await store.uploadIcon(file)).toEqual({ok: false, problem});
    expect(uploadMenuIcon).not.toHaveBeenCalled();
  });

  it('refuses a file when the check itself throws', async () => {
    const {store, uploadMenuIcon} = await withLibrary(STORED, []);

    checkThrows.value = true;

    expect(await store.uploadIcon(svgFile(GOOD_SVG))).toEqual({
      ok: false,
      problem: {kind: 'refused', reason: undefined},
    });
    expect(uploadMenuIcon).not.toHaveBeenCalled();
  });

  it('refuses an upload into a full library without asking the device', async () => {
    const icons = Array.from({length: 16}, (_, index) => iconOf(index.toString(16).padStart(12, '0')));
    const {store, uploadMenuIcon} = await withLibrary(STORED, icons);

    expect(await store.uploadIcon(svgFile(GOOD_SVG))).toEqual({ok: false, problem: {kind: 'full'}});
    expect(uploadMenuIcon).not.toHaveBeenCalled();
  });

  it('gives the device\'s refusal and reads the library and the menu again', async () => {
    const {store, uploadMenuIcon, getMenu, getMenuIcons} = await withLibrary(STORED, []);

    uploadMenuIcon.mockRejectedValue(new HostApiError('not-xml: bad', 'BAD_REQUEST', undefined, 400));
    getMenu.mockClear();
    getMenuIcons.mockClear();

    expect(await store.uploadIcon(svgFile(GOOD_SVG))).toEqual({
      ok: false,
      problem: {kind: 'rejected', message: 'not-xml: bad'},
    });
    expect(getMenuIcons).toHaveBeenCalledTimes(1);
    expect(getMenu).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a failed request', new TypeError('Failed to fetch')],
    ['a timeout', new DOMException('The operation timed out.', 'TimeoutError')],
  ])('says the device could not be reached after %s and reads the library again', async (_by, error) => {
    const {store, uploadMenuIcon, getMenuIcons} = await withLibrary(STORED, []);

    uploadMenuIcon.mockRejectedValue(error);
    getMenuIcons.mockClear();

    expect(await store.uploadIcon(svgFile(GOOD_SVG))).toEqual({ok: false, problem: {kind: 'unreachable'}});
    expect(getMenuIcons).toHaveBeenCalledTimes(1);
  });

  it('keeps one entry when the same file is uploaded again', async () => {
    const {store, uploadMenuIcon} = await withLibrary(STORED, [ROUTER]);

    uploadMenuIcon.mockResolvedValue({icon: ROUTER, created: false});

    expect(await store.uploadIcon(svgFile(GOOD_SVG))).toEqual({ok: true, icon: ROUTER});
    expect(store.icons).toEqual([ROUTER]);
  });

  it('reads the library and the menu again after an upload the device had and the page did not, behind a read in flight', async () => {
    const {store, getMenu, getMenuIcons, uploadMenuIcon} = await withLibrary(STORED, []);
    const other = iconOf('0123456789ab', 'nas');
    let answerOld!: (icons: UploadedMenuIcon[]) => void;

    getMenu.mockClear();
    getMenuIcons.mockClear();
    getMenuIcons.mockReturnValueOnce(
      new Promise((resolve) => {
        answerOld = resolve;
      }),
    );

    const oldRead = store.loadIcons();

    // Another browser uploaded this file and one more.
    getMenuIcons.mockResolvedValue([ROUTER, other]);
    uploadMenuIcon.mockResolvedValue({icon: ROUTER, created: false});
    await store.uploadIcon(svgFile(GOOD_SVG));
    answerOld([]);
    await oldRead;
    // The read queued behind the old one runs now; nothing here asks for one.
    await new Promise((resolve) => setTimeout(resolve));

    expect(getMenuIcons).toHaveBeenCalledTimes(2);
    expect(getMenu).toHaveBeenCalledTimes(1);
    expect(store.icons).toEqual([ROUTER, other]);
  });

  it('ignores a library read that an upload overtook', async () => {
    const {store, getMenuIcons, uploadMenuIcon} = await withLibrary(STORED, []);
    let answer!: (icons: UploadedMenuIcon[]) => void;

    getMenuIcons.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );

    const reading = store.loadIcons();

    uploadMenuIcon.mockResolvedValue({icon: ROUTER, created: true});
    await store.uploadIcon(svgFile(GOOD_SVG));
    answer([]);
    await reading;

    expect(store.icons).toEqual([ROUTER]);
  });

  it('deletes an icon and drops it from the menu without a history step or a write', async () => {
    vi.useFakeTimers();

    const {store, deleteMenuIcon, putMenu} = await withLibrary(WITH_ICON, [ROUTER]);

    expect(await store.deleteIcon(ROUTER.id)).toBe(true);
    expect(deleteMenuIcon).toHaveBeenCalledWith(ROUTER.id);
    expect(store.icons).toEqual([]);
    expect(store.layout?.items[1]).toEqual({
      kind: 'group',
      id: 'g-net',
      title: 'Network',
      items: [{kind: 'item', id: 'plugin:alpha'}],
    });
    expect(store.canUndo).toBe(false);
    expect(store.saveState).toBe('idle');

    await vi.advanceTimersByTimeAsync(MENU_SAVE_DELAY_MS);

    expect(putMenu).not.toHaveBeenCalled();
  });

  it('takes an icon another browser deleted as gone, and reads the library and the menu again', async () => {
    const {store, deleteMenuIcon, getMenu, getMenuIcons} = await withLibrary(WITH_ICON, [ROUTER]);

    deleteMenuIcon.mockRejectedValue(new HostApiError('Icon not found.', 'NOT_FOUND', undefined, 404));
    getMenu.mockClear();
    getMenuIcons.mockClear();

    expect(await store.deleteIcon(ROUTER.id)).toBe(true);
    expect(store.icons).toEqual([]);
    expect(getMenuIcons).toHaveBeenCalledTimes(1);
    expect(getMenu).toHaveBeenCalledTimes(1);
  });

  it('keeps the icon when the device fails to delete it, and reads the library and the menu again', async () => {
    const {store, deleteMenuIcon, getMenu, getMenuIcons} = await withLibrary(WITH_ICON, [ROUTER]);

    deleteMenuIcon.mockRejectedValue(new HostApiError('Could not delete the icon.', 'INTERNAL', undefined, 500));
    getMenu.mockClear();
    getMenuIcons.mockClear();

    expect(await store.deleteIcon(ROUTER.id)).toBe(false);
    expect(store.icons).toEqual([ROUTER]);
    expect(store.layout).toEqual(WITH_ICON);
    expect(getMenuIcons).toHaveBeenCalledTimes(1);
    expect(getMenu).toHaveBeenCalledTimes(1);
  });

  it('forgets the library at logout', async () => {
    const {store} = await withLibrary(WITH_ICON, [ROUTER]);

    store.clear();

    expect(store.icons).toEqual([]);
    expect(store.iconsState).toBe('idle');
    expect(store.knownIcons.has(ROUTER_REF)).toBe(false);
  });
});
