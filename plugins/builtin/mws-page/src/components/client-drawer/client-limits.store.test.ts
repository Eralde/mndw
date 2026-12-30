import {signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import type {ClientSettings} from '@mndw/sdk';
import {beforeEach, describe, expect, it} from 'vitest';
import type {MwsNode} from '../../domain/mws/mws.types';
import {MwsDataService} from '../../services/mws-data.service';
import {ClientZonesStore} from '../../services/client-zones.store';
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

const CONTROLLER_ROW_MAC = '02:7d:4a:91:c3:01';
const IDENTIFICATION_MAC = '02:7d:4a:91:c3:00';
const EXTENDER_MAC = '02:7d:4a:91:c3:50';

const rows = (): MwsNode[] => {
  const extender = {name: 'Kitchen', cid: B, mac: EXTENDER_MAC, isController: false, isOnline: true, children: [],
    deleted: false};

  return [
    {
      name: 'Controller',
      cid: null,
      mac: CONTROLLER_ROW_MAC,
      isController: true,
      isOnline: true,
      deleted: false,
      children: [{node: extender}],
    },
  ] as unknown as MwsNode[];
};

function withWifi(available: {cid: string; mac: string | null}[]): ClientSettings {
  return {name: 'Phone', lanNetworks: [],
    wifi: {nodes: [], availableNodes: available, bands: []}} as unknown as ClientSettings;
}

describe('ClientLimitsStore', () => {
  let store: ClientLimitsStore;
  let roots: ReturnType<typeof signal<MwsNode[]>>;
  let controllerCid: ReturnType<typeof signal<string | null>>;

  beforeEach(() => {
    TestBed.resetTestingModule();

    roots = signal<MwsNode[]>([]);
    controllerCid = signal<string | null>(null);

    TestBed.configureTestingModule({
      providers: [
        ClientLimitsStore,
        {provide: MwsDataService, useValue: {roots}},
        {
          provide: ClientZonesStore,
          useValue: {zones: () => ({entries: new Map(), controllerCid: controllerCid()})},
        },
        {provide: DEVICE_INTERFACES, useValue: {}},
      ],
    });

    store = TestBed.inject(ClientLimitsStore);
  });

  it.each([
    {name: 'the cid that show identification gives', known: A,
      available: [{cid: A, mac: IDENTIFICATION_MAC}, {cid: B, mac: EXTENDER_MAC}]},
    {name: 'being the one node no other row claims', known: null,
      available: [{cid: B, mac: EXTENDER_MAC}, {cid: A, mac: IDENTIFICATION_MAC}]},
  ])('names the controller by its row, not by its address, from $name', ({known, available}) => {
    roots.set(rows());
    controllerCid.set(known);
    store.use(withWifi(available), false);

    expect(store.nodes()).toEqual([
      {cid: A, name: 'Controller', mac: IDENTIFICATION_MAC, rowMac: CONTROLLER_ROW_MAC, isOnline: true},
      {cid: B, name: 'Kitchen', mac: EXTENDER_MAC, rowMac: EXTENDER_MAC, isOnline: true},
    ]);
  });

  it('shows a controller whose row is offline as offline, whatever its address', () => {
    roots.set([{...rows()[0], isOnline: false} as MwsNode]);
    controllerCid.set(A);
    store.use(withWifi([{cid: A, mac: IDENTIFICATION_MAC}]), false);

    expect(store.nodes()[0]).toMatchObject({name: 'Controller', isOnline: false});
  });

  it('keeps an address for a node that has no row', () => {
    store.use(withWifi([{cid: A, mac: IDENTIFICATION_MAC}]), false);

    expect(store.nodes()).toEqual([{cid: A, name: IDENTIFICATION_MAC, mac: IDENTIFICATION_MAC, rowMac: null,
      isOnline: false}]);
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
