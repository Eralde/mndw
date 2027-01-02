import {signal} from '@angular/core';
import {vi} from 'vitest';

/** The store of the Clients tab's view choices, with its state set by the test. */
export function fakeClientsView(state: {ready?: boolean; showOffline?: boolean} = {}) {
  const view = {
    ready: signal(state.ready ?? true),
    showOffline: signal(state.showOffline ?? true),
    load: vi.fn(() => Promise.resolve()),
    setShowOffline: vi.fn((show: boolean) => view.showOffline.set(show)),
  };

  return view;
}
