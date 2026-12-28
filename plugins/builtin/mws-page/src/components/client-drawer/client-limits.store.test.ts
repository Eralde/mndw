import {signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import type {ClientSettings} from '@mndw/sdk';
import {beforeEach, describe, expect, it} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import {MwsDataService} from '../../services/mws-data.service';
import {DEVICE_INTERFACES} from '../../tokens';
import {ClientLimitsStore} from './client-limits.store';

const A = '11111111-aaaa-4bbb-8ccc-0000000000c0';
const B = '11111111-aaaa-4bbb-8ccc-000000000001';
const C = '11111111-aaaa-4bbb-8ccc-000000000002';

function settingsOf(nodes: string[], available: string[], bands = [{segment: 'Bridge0', choice: 'both' as const}]) {
  return {
    name: 'Phone',
    lanNetworks: [],
    wifi: {nodes, availableNodes: available.map((cid) => ({cid, mac: null})), bands},
  } as unknown as ClientSettings;
}

describe('ClientLimitsStore', () => {
  let store: ClientLimitsStore;

  beforeEach(() => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        ClientLimitsStore,
        {provide: MwsDataService, useValue: {roots: signal<MwsNode[]>([])}},
        {provide: DEVICE_INTERFACES, useValue: {}},
      ],
    });

    store = TestBed.inject(ClientLimitsStore);
  });

  it('picks every node for a client with no entry, and the live nodes among its entries otherwise', () => {
    store.use(settingsOf([], [A, B, C]), false);

    expect(store.selectedNodeCids()).toEqual([A, B, C]);

    store.use(settingsOf([C, 'gone'], [A, B, C.toUpperCase()]), false);

    expect(store.selectedNodeCids()).toEqual([C.toUpperCase()]);
  });

  it('follows a new reading for a choice nobody touched, and keeps a touched one without the nodes that are gone', () => {
    store.use(settingsOf([], [A, B]), false);
    store.use(settingsOf([], [A, B, C]), true);

    expect(store.selectedNodeCids()).toEqual([A, B, C]);

    store.setNodeChecked(B, false);
    store.use(settingsOf([], [A, C]), true);

    expect(store.selectedNodeCids()).toEqual([A, C]);
  });

  it('keeps "every node" as every node when one joined after the person allowed them all', () => {
    store.use(settingsOf([A], [A, B]), false);
    store.allowAllNodes();
    store.use(settingsOf([A], [A, B, C]), true);

    expect(store.selectedNodeCids()).toEqual([A, B, C]);
  });

  it('keeps a band pick the reading does not agree with, and drops one it now shows', () => {
    store.use(settingsOf([], [A, B]), false);
    store.setBandValue('Bridge0', '5');
    store.use(settingsOf([], [A, B], [{segment: 'Bridge0', choice: 'both'}]), true);

    expect(store.changes()).toEqual([{kind: 'wifi-band', segment: 'Bridge0', band: '5'}]);

    store.use(settingsOf([], [A, B], [{segment: 'Bridge0', choice: '5' as never}]), true);

    expect(store.changes()).toEqual([]);

    store.setBandValue('Bridge0', '2.4');
    store.use(settingsOf([], [A, B], [{segment: 'Bridge0', choice: 'other' as never}]), true);

    expect(store.changes()).toEqual([]);
    expect(store.bandValue('Bridge0')).toBe('other');
  });
});
