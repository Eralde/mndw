import {TestBed} from '@angular/core/testing';
import {beforeEach, describe, expect, it} from 'vitest';
import {FakePluginStorage} from '../test-support/plugin-storage.fake';
import {PLUGIN_STORAGE} from '../tokens';
import {ClientsViewStore, SHOW_OFFLINE_KEY} from './clients-view.store';

describe('ClientsViewStore', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
  });

  function makeStore(storage: FakePluginStorage): ClientsViewStore {
    TestBed.configureTestingModule({
      providers: [ClientsViewStore, {provide: PLUGIN_STORAGE, useValue: storage}],
    });

    return TestBed.inject(ClientsViewStore);
  }

  it('lists the clients that are not online when nothing is saved', async () => {
    const store = makeStore(new FakePluginStorage());

    expect(store.showOffline()).toBe(true);

    await store.load();

    expect(store.showOffline()).toBe(true);
  });

  it('remembers the choice: it is read back, and a change is saved', async () => {
    const storage = new FakePluginStorage({values: {[SHOW_OFFLINE_KEY]: 'false'}});
    const store = makeStore(storage);

    await store.load();

    expect(store.showOffline()).toBe(false);

    store.setShowOffline(true);
    store.setShowOffline(false);
    await Promise.resolve();

    expect(storage.set.mock.calls).toEqual([[SHOW_OFFLINE_KEY, 'true'], [SHOW_OFFLINE_KEY, 'false']]);
  });

  it('stays on when the read fails, and is ready all the same', async () => {
    const storage = new FakePluginStorage({mode: 'resolve-on-demand'});
    const store = makeStore(storage);
    const loaded = store.load();

    expect(store.ready()).toBe(false);

    storage.rejectGet();
    await loaded;

    expect(store.ready()).toBe(true);
    expect(store.showOffline()).toBe(true);
  });

  it('is not ready until the saved choice is read', async () => {
    const storage = new FakePluginStorage({mode: 'resolve-on-demand'});
    const store = makeStore(storage);
    const loaded = store.load();

    expect(store.ready()).toBe(false);

    storage.resolveGet('false');
    await loaded;

    expect(store.ready()).toBe(true);
  });

  it('keeps a move that the person made before the read ended', async () => {
    const storage = new FakePluginStorage({mode: 'resolve-on-demand'});
    const store = makeStore(storage);
    const loaded = store.load();

    store.setShowOffline(false);
    storage.resolveGet('true');
    await loaded;

    expect(store.showOffline()).toBe(false);
  });

  it('shows the choice on the screen even when it cannot be saved', async () => {
    const storage = new FakePluginStorage();
    const store = makeStore(storage);

    storage.set.mockRejectedValue(new Error('full'));
    await store.load();
    store.setShowOffline(false);
    await Promise.resolve();

    expect(storage.set).toHaveBeenCalled();
    expect(store.showOffline()).toBe(false);
  });
});
