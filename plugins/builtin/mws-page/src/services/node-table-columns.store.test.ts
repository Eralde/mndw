import {TestBed} from '@angular/core/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {FakePluginStorage} from '../test-support/plugin-storage.fake';
import {PLUGIN_STORAGE} from '../tokens';
import {NODE_TABLE_COLUMNS_KEY, NodeTableColumnsStore, OPTIONAL_NODE_COLUMN_IDS} from './node-table-columns.store';

const LEGACY_STORAGE_KEY = 'mndw:plugin:mws-page:shared:mws-node-table-columns';

function stored(columns: readonly string[], version = 2): string {
  return JSON.stringify({version, columns});
}

describe('NodeTableColumnsStore', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    TestBed.resetTestingModule();
    localStorage.removeItem(LEGACY_STORAGE_KEY);
  });

  function makeStore(storage: FakePluginStorage): NodeTableColumnsStore {
    TestBed.configureTestingModule({
      providers: [
        NodeTableColumnsStore,
        {provide: PLUGIN_STORAGE, useValue: storage},
      ],
    });

    return TestBed.inject(NodeTableColumnsStore);
  }

  it('loads valid optional columns and ignores unknown IDs', async () => {
    const storage = new FakePluginStorage({
      values: {[NODE_TABLE_COLUMNS_KEY]: stored(['clients', 'unknown', 'connection'])},
    });
    const store = makeStore(storage);

    await store.load();

    expect([...store.visibleColumns()]).toEqual(['clients', 'connection']);
  });

  it('prefers the page instance value over the old shared browser key', async () => {
    localStorage.setItem(LEGACY_STORAGE_KEY, stored(['clients']));

    const storage = new FakePluginStorage({
      values: {[NODE_TABLE_COLUMNS_KEY]: stored(['connection'])},
    });
    const store = makeStore(storage);

    await store.load();

    expect([...store.visibleColumns()]).toEqual(['connection']);
    expect(storage.set).not.toHaveBeenCalled();
  });

  it('copies the old shared browser value into the page instance once and uses it', async () => {
    const legacy = stored(['clients', 'connection']);

    localStorage.setItem(LEGACY_STORAGE_KEY, legacy);

    const storage = new FakePluginStorage();
    const store = makeStore(storage);

    await store.load();
    await store.flush();

    expect([...store.visibleColumns()]).toEqual(['clients', 'connection']);
    expect(storage.set).toHaveBeenCalledExactlyOnceWith(NODE_TABLE_COLUMNS_KEY, legacy);
    expect(storage.read(NODE_TABLE_COLUMNS_KEY)).toBe(legacy);

    localStorage.removeItem(LEGACY_STORAGE_KEY);
    TestBed.resetTestingModule();

    const reopened = makeStore(storage);

    await reopened.load();

    expect([...reopened.visibleColumns()]).toEqual(['clients', 'connection']);
    expect(storage.set).toHaveBeenCalledTimes(1);
  });

  it('uses the default columns for a damaged old shared browser value and writes nothing', async () => {
    localStorage.setItem(LEGACY_STORAGE_KEY, '{not-json');

    const storage = new FakePluginStorage();
    const store = makeStore(storage);

    await store.load();
    await store.flush();

    expect([...store.visibleColumns()]).toEqual([...OPTIONAL_NODE_COLUMN_IDS]);
    expect(storage.set).not.toHaveBeenCalled();
    expect(storage.read(NODE_TABLE_COLUMNS_KEY)).toBeNull();
  });

  it('keeps a column choice made while the old shared value is being read', async () => {
    localStorage.setItem(LEGACY_STORAGE_KEY, stored(['clients']));

    const storage = new FakePluginStorage({mode: 'resolve-on-demand'});
    const store = makeStore(storage);
    const loading = store.load();

    store.setVisible('firmware', false);
    storage.resolveGet(null);
    await loading;
    await store.flush();

    expect(store.visibleColumns().has('clients')).toBe(true);
    expect(store.visibleColumns().has('firmware')).toBe(false);
    expect(JSON.parse(storage.read(NODE_TABLE_COLUMNS_KEY) ?? '{}')).toEqual({
      version: 2,
      columns: OPTIONAL_NODE_COLUMN_IDS.filter((id) => id !== 'firmware'),
    });
  });

  it('uses default columns when localStorage throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });

    const storage = new FakePluginStorage();
    const store = makeStore(storage);

    await store.load();

    expect([...store.visibleColumns()]).toEqual([...OPTIONAL_NODE_COLUMN_IDS]);
    expect(storage.set).not.toHaveBeenCalled();
  });

  it('does not copy the old shared value when reading the page instance fails', async () => {
    localStorage.setItem(LEGACY_STORAGE_KEY, stored(['clients']));

    const storage = new FakePluginStorage();

    storage.get.mockRejectedValueOnce(new Error('storage unavailable'));

    const store = makeStore(storage);

    await store.load();

    expect([...store.visibleColumns()]).toEqual([...OPTIONAL_NODE_COLUMN_IDS]);
    expect(storage.set).not.toHaveBeenCalled();
    expect(storage.read(NODE_TABLE_COLUMNS_KEY)).toBeNull();
  });

  it('falls back to every optional column for malformed or unknown versions', async () => {
    const malformed = makeStore(
      new FakePluginStorage({
        values: {[NODE_TABLE_COLUMNS_KEY]: '{not-json'},
      }),
    );

    await malformed.load();
    expect([...malformed.visibleColumns()]).toEqual([...OPTIONAL_NODE_COLUMN_IDS]);

    TestBed.resetTestingModule();

    const wrongVersion = makeStore(
      new FakePluginStorage({
        values: {[NODE_TABLE_COLUMNS_KEY]: stored(['clients'], 3)},
      }),
    );

    await wrongVersion.load();
    expect([...wrongVersion.visibleColumns()]).toEqual([...OPTIONAL_NODE_COLUMN_IDS]);
  });

  it('updates visibility immediately and persists only optional column IDs', async () => {
    const storage = new FakePluginStorage();
    const store = makeStore(storage);

    store.setVisible('clients', false);
    await store.flush();

    expect(store.visibleColumns().has('clients')).toBe(false);
    expect(JSON.parse(storage.read(NODE_TABLE_COLUMNS_KEY) ?? '{}')).toEqual({
      version: 2,
      columns: OPTIONAL_NODE_COLUMN_IDS.filter((id) => id !== 'clients'),
    });
  });

  it('shows the alert column by default', async () => {
    const store = makeStore(new FakePluginStorage());

    await store.load();

    expect(store.visibleColumns().has('alert')).toBe(true);
    expect(OPTIONAL_NODE_COLUMN_IDS[0]).toBe('alert');
  });

  it('keeps the alert column visible for a column set saved before it existed', async () => {
    const storage = new FakePluginStorage({
      values: {[NODE_TABLE_COLUMNS_KEY]: stored(['clients', 'connection'], 1)},
    });
    const store = makeStore(storage);

    await store.load();

    expect([...store.visibleColumns()].sort()).toEqual(['alert', 'clients', 'connection']);
  });

  it('migrates an empty saved set too, so a user who hid everything still gets the alert column', async () => {
    const store = makeStore(
      new FakePluginStorage({values: {[NODE_TABLE_COLUMNS_KEY]: stored([], 1)}}),
    );

    await store.load();

    expect([...store.visibleColumns()]).toEqual(['alert']);
  });

  it('keeps the alert column hidden once the user hid it in the current version', async () => {
    const store = makeStore(
      new FakePluginStorage({values: {[NODE_TABLE_COLUMNS_KEY]: stored(['clients'])}}),
    );

    await store.load();

    expect([...store.visibleColumns()]).toEqual(['clients']);
  });

  it('writes a migrated set in the current version, and a later hide of the alert column sticks', async () => {
    const storage = new FakePluginStorage({
      values: {[NODE_TABLE_COLUMNS_KEY]: stored(['clients'], 1)},
    });
    const store = makeStore(storage);

    await store.load();
    store.setVisible('connection', true);
    store.setVisible('alert', false);
    await store.flush();

    expect(JSON.parse(storage.read(NODE_TABLE_COLUMNS_KEY) ?? '{}')).toEqual({
      version: 2,
      columns: ['clients', 'connection'],
    });

    TestBed.resetTestingModule();

    const reopened = makeStore(storage);

    await reopened.load();

    expect([...reopened.visibleColumns()]).toEqual(['clients', 'connection']);
  });
});
