import {TestBed} from '@angular/core/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {PLUGIN_TIMERS, RCI_MANAGER} from '../tokens';
import {MockWlanConfigStore} from './mock-wlan-config.store';

describe('MockWlanConfigStore', () => {
  let query: ReturnType<typeof vi.fn>;
  let createTicker: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    TestBed.resetTestingModule();

    query = vi.fn();
    createTicker = vi.fn();

    TestBed.configureTestingModule({
      providers: [
        MockWlanConfigStore,
        {provide: RCI_MANAGER, useValue: {query}},
        {provide: PLUGIN_TIMERS, useValue: {createTicker}},
      ],
    });
  });

  afterEach(() => TestBed.resetTestingModule());

  it('publishes made-up networks without asking the device or starting a timer', () => {
    const store = TestBed.inject(MockWlanConfigStore);

    store.start();
    store.refresh();

    expect(store.state()).toBe('ready');
    expect(store.security()?.networks.length).toBeGreaterThan(0);
    expect(query).not.toHaveBeenCalled();
    expect(createTicker).not.toHaveBeenCalled();
  });
});
