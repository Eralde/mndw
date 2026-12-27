import {TestBed} from '@angular/core/testing';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {FakePluginStorage} from '../test-support/plugin-storage.fake';
import {SHARED_PLUGIN_STORAGE} from '../tokens';
import {LOAD_THRESHOLDS_KEY, LoadThresholdsStore, type MapSettings} from './load-thresholds.store';

const DEFAULT_SETTINGS: MapSettings = {
  showSpeed: true,
  showLoad: false,
  threshold: 70,
  intervalMinutes: 3,
  bandMode: 'higher',
};

function stored(settings: unknown, version = 3): string {
  return JSON.stringify({version, settings});
}

function switched(settings: unknown): string {
  return stored(settings, 2);
}

function legacy(settings: unknown): string {
  return stored(settings, 1);
}

describe('LoadThresholdsStore', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  function makeStore(storage: FakePluginStorage): LoadThresholdsStore {
    TestBed.configureTestingModule({
      providers: [
        LoadThresholdsStore,
        {provide: SHARED_PLUGIN_STORAGE, useValue: storage},
      ],
    });

    return TestBed.inject(LoadThresholdsStore);
  }

  it('defaults to showing speed, hiding load, the higher band, 70 percent and 3 minutes', async () => {
    const store = makeStore(new FakePluginStorage());

    await store.load();

    expect(store.settings()).toEqual(DEFAULT_SETTINGS);
  });

  it('loads stored switches, band mode, threshold, and interval', async () => {
    const store = makeStore(
      new FakePluginStorage({
        values: {
          [LOAD_THRESHOLDS_KEY]: stored({
            showSpeed: false,
            showLoad: true,
            threshold: 85,
            intervalMinutes: 15,
            bandMode: 'each',
          }),
        },
      }),
    );

    await store.load();

    expect(store.settings()).toEqual({
      showSpeed: false,
      showLoad: true,
      threshold: 85,
      intervalMinutes: 15,
      bandMode: 'each',
    });
  });

  it('migrates version-2 switches with the higher band as the new default', async () => {
    const store = makeStore(
      new FakePluginStorage({
        values: {
          [LOAD_THRESHOLDS_KEY]: switched({showSpeed: false, showLoad: true, threshold: 85, intervalMinutes: 15}),
        },
      }),
    );

    await store.load();

    expect(store.settings()).toEqual({
      showSpeed: false,
      showLoad: true,
      threshold: 85,
      intervalMinutes: 15,
      bandMode: 'higher',
    });
  });

  it('migrates the old signal and load modes into the load switch', async () => {
    for (const [mode, showLoad] of [['signal', false], ['load', true]] as const) {
      TestBed.resetTestingModule();

      const store = makeStore(
        new FakePluginStorage({
          values: {[LOAD_THRESHOLDS_KEY]: legacy({threshold: 85, intervalMinutes: 15, mode})},
        }),
      );

      await store.load();

      expect(store.settings()).toEqual({
        showSpeed: true,
        showLoad,
        threshold: 85,
        intervalMinutes: 15,
        bandMode: 'higher',
      });
    }
  });

  it('uses defaults for malformed, unknown-version, or invalid stored settings', async () => {
    const cases = [
      '{not-json',
      stored({showSpeed: true, showLoad: false, threshold: 85, intervalMinutes: 15, bandMode: 'each'}, 4),
      switched({showSpeed: true, showLoad: false, threshold: 0, intervalMinutes: 3}),
      legacy({threshold: 85, intervalMinutes: 15, mode: 'bars'}),
      stored({showSpeed: true, showLoad: false, threshold: 0, intervalMinutes: 3, bandMode: 'higher'}),
      stored({showSpeed: true, showLoad: false, threshold: 100, intervalMinutes: 3, bandMode: 'higher'}),
      stored({showSpeed: true, showLoad: false, threshold: 70.5, intervalMinutes: 3, bandMode: 'higher'}),
      stored({showSpeed: true, showLoad: false, threshold: 70, intervalMinutes: 4, bandMode: 'higher'}),
      stored({showSpeed: 'yes', showLoad: false, threshold: 70, intervalMinutes: 3, bandMode: 'higher'}),
      stored({showSpeed: true, threshold: 70, intervalMinutes: 3, bandMode: 'higher'}),
      stored({showSpeed: true, showLoad: false, threshold: 70, intervalMinutes: 3, bandMode: 'bands'}),
      stored({showSpeed: true, showLoad: false, threshold: 70, intervalMinutes: 3}),
    ];

    for (const value of cases) {
      TestBed.resetTestingModule();

      const store = makeStore(new FakePluginStorage({values: {[LOAD_THRESHOLDS_KEY]: value}}));

      await store.load();

      expect(store.settings()).toEqual(DEFAULT_SETTINGS);
    }
  });

  it('saves switches, band mode, and load fields together and ignores invalid thresholds', async () => {
    const storage = new FakePluginStorage();
    const store = makeStore(storage);

    store.setShowLoad(true);
    store.setBandMode('each');
    store.setThresholds({threshold: 88, intervalMinutes: 5});
    await store.flush();

    expect(store.settings()).toEqual({
      showSpeed: true,
      showLoad: true,
      threshold: 88,
      intervalMinutes: 5,
      bandMode: 'each',
    });
    expect(JSON.parse(storage.read(LOAD_THRESHOLDS_KEY) ?? '{}')).toEqual({
      version: 3,
      settings: {showSpeed: true, showLoad: true, threshold: 88, intervalMinutes: 5, bandMode: 'each'},
    });

    store.setThresholds({threshold: 0, intervalMinutes: 5});
    store.setShowSpeed(false);
    store.setBandMode('higher');
    await store.flush();

    expect(store.settings()).toEqual({
      showSpeed: false,
      showLoad: true,
      threshold: 88,
      intervalMinutes: 5,
      bandMode: 'higher',
    });
    expect(JSON.parse(storage.read(LOAD_THRESHOLDS_KEY) ?? '{}')).toEqual({
      version: 3,
      settings: {showSpeed: false, showLoad: true, threshold: 88, intervalMinutes: 5, bandMode: 'higher'},
    });
  });

  it('merges several changes made during the load over the stored settings', async () => {
    const storage = new FakePluginStorage({
      values: {
        [LOAD_THRESHOLDS_KEY]: stored({
          showSpeed: false,
          showLoad: false,
          threshold: 90,
          intervalMinutes: 15,
          bandMode: 'higher',
        }),
      },
    });
    const store = makeStore(storage);
    const loading = store.load();

    store.setShowLoad(true);
    store.setBandMode('each');

    await loading;
    await store.flush();

    expect(store.settings()).toEqual({
      showSpeed: false,
      showLoad: true,
      threshold: 90,
      intervalMinutes: 15,
      bandMode: 'each',
    });
  });

  it('writes nothing after a failed read and keeps the changed choice on screen', async () => {
    const storage = new FakePluginStorage();

    storage.get.mockRejectedValue(new Error('storage unavailable'));

    const store = makeStore(storage);
    const loading = store.load();

    store.setShowLoad(true);
    await loading;
    await store.flush();

    expect(store.settings().showLoad).toBe(true);
    expect(storage.set).not.toHaveBeenCalled();
    expect(storage.read(LOAD_THRESHOLDS_KEY)).toBeNull();
  });

  it('reads the saved record before writing and changes only the touched field', async () => {
    const storage = new FakePluginStorage({
      values: {[LOAD_THRESHOLDS_KEY]: stored(DEFAULT_SETTINGS)},
    });
    const store = makeStore(storage);

    await store.load();
    await storage.set(
      LOAD_THRESHOLDS_KEY,
      stored({showSpeed: false, showLoad: false, threshold: 40, intervalMinutes: 30, bandMode: 'each'}),
    );
    storage.set.mockClear();

    store.setShowLoad(true);
    await store.flush();

    expect(JSON.parse(storage.read(LOAD_THRESHOLDS_KEY) ?? '{}')).toEqual({
      version: 3,
      settings: {showSpeed: false, showLoad: true, threshold: 40, intervalMinutes: 30, bandMode: 'each'},
    });
  });

  it('preserves a saved interval when only the threshold changes', async () => {
    const storage = new FakePluginStorage({
      values: {[LOAD_THRESHOLDS_KEY]: stored({...DEFAULT_SETTINGS, threshold: 40, intervalMinutes: 15})},
    });
    const store = makeStore(storage);

    await store.load();
    await storage.set(
      LOAD_THRESHOLDS_KEY,
      stored({...DEFAULT_SETTINGS, threshold: 40, intervalMinutes: 30}),
    );
    storage.set.mockClear();

    store.setThresholds({threshold: 85, intervalMinutes: 15});
    await store.flush();

    expect(JSON.parse(storage.read(LOAD_THRESHOLDS_KEY) ?? '{}')).toEqual({
      version: 3,
      settings: {...DEFAULT_SETTINGS, threshold: 85, intervalMinutes: 30},
    });
  });

  it('keeps every quick click in a row without writing an older value back', async () => {
    const storage = new FakePluginStorage({
      values: {[LOAD_THRESHOLDS_KEY]: stored({...DEFAULT_SETTINGS, showSpeed: false})},
    });
    const store = makeStore(storage);

    await store.load();
    await storage.set(
      LOAD_THRESHOLDS_KEY,
      stored({showSpeed: true, showLoad: false, threshold: 40, intervalMinutes: 15, bandMode: 'higher'}),
    );
    storage.set.mockClear();

    store.setShowLoad(true);
    store.setThresholds({threshold: 90, intervalMinutes: 5});
    store.setBandMode('each');
    await store.flush();

    expect(store.settings()).toEqual({
      showSpeed: false,
      showLoad: true,
      threshold: 90,
      intervalMinutes: 5,
      bandMode: 'each',
    });
    expect(JSON.parse(storage.read(LOAD_THRESHOLDS_KEY) ?? '{}')).toEqual({
      version: 3,
      settings: {showSpeed: true, showLoad: true, threshold: 90, intervalMinutes: 5, bandMode: 'each'},
    });
  });

  it('saves the next change when the previous save never ends', async () => {
    const storage = new FakePluginStorage();
    const record = storage.set.getMockImplementation();

    if (record === undefined) {
      throw new Error('fake storage set has no implementation');
    }

    storage.set.mockImplementation((key, value) => {
      void record(key, value);

      return new Promise<void>(() => {});
    });

    const store = makeStore(storage);

    await store.load();
    store.setShowLoad(true);
    store.setBandMode('each');
    await store.flush();

    expect(JSON.parse(storage.read(LOAD_THRESHOLDS_KEY) ?? '{}')).toEqual({
      version: 3,
      settings: {...DEFAULT_SETTINGS, showLoad: true, bandMode: 'each'},
    });
  });

  it('keeps saving after a failed save', async () => {
    const storage = new FakePluginStorage();

    storage.set.mockRejectedValueOnce(new Error('storage full'));

    const store = makeStore(storage);

    await store.load();
    store.setShowLoad(true);
    await store.flush();
    store.setBandMode('each');
    await store.flush();

    expect(JSON.parse(storage.read(LOAD_THRESHOLDS_KEY) ?? '{}')).toEqual({
      version: 3,
      settings: {...DEFAULT_SETTINGS, bandMode: 'each'},
    });
  });

  it.each(
    [
      {
        field: 'showLoad',
        change: (store: LoadThresholdsStore) => store.setShowLoad(true),
        value: {showSpeed: false, showLoad: false, threshold: 90, intervalMinutes: 15, bandMode: 'higher'},
        expected: {showSpeed: false, showLoad: true, threshold: 90, intervalMinutes: 15, bandMode: 'higher'},
      },
      {
        field: 'bandMode',
        change: (store: LoadThresholdsStore) => store.setBandMode('each'),
        value: {showSpeed: true, showLoad: true, threshold: 90, intervalMinutes: 15, bandMode: 'higher'},
        expected: {showSpeed: true, showLoad: true, threshold: 90, intervalMinutes: 15, bandMode: 'each'},
      },
      {
        field: 'thresholds',
        change: (store: LoadThresholdsStore) => store.setThresholds({threshold: 90, intervalMinutes: 5}),
        value: {showSpeed: false, showLoad: true, threshold: 70, intervalMinutes: 15, bandMode: 'each'},
        expected: {showSpeed: false, showLoad: true, threshold: 90, intervalMinutes: 5, bandMode: 'each'},
      },
    ] as const,
  )('merges a $field change made during the load over the stored settings', async ({change, value, expected}) => {
    const storage = new FakePluginStorage({values: {[LOAD_THRESHOLDS_KEY]: stored(value)}});
    const store = makeStore(storage);
    const loading = store.load();

    change(store);

    await loading;
    await store.flush();

    expect(store.settings()).toEqual(expected);
    expect(JSON.parse(storage.read(LOAD_THRESHOLDS_KEY) ?? '{}')).toEqual({version: 3, settings: expected});
  });
});
