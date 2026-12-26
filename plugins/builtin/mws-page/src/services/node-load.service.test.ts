import {type Signal, signal} from '@angular/core';
import {TestBed} from '@angular/core/testing';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {type AirtimeLoadHistory, type BandLoadHistory, SECONDS_STEP} from '../domain/mws/airtime-load';
import type {MwsLiveTelemetry, MwsNode} from '../domain/mws/mws.types';
import {FakePluginStorage} from '../test-support/plugin-storage.fake';
import {SHARED_PLUGIN_STORAGE} from '../tokens';
import {LoadThresholdsStore} from './load-thresholds.store';
import {MwsDataService} from './mws-data.service';
import {NodeLoadService} from './node-load.service';

function band(load: number): BandLoadHistory {
  return {
    seconds: Array.from({length: 64}, (_, index) => ({start: index * SECONDS_STEP, load})),
    minutes: [],
  };
}

function history(wifi24: number, wifi5: number): AirtimeLoadHistory {
  return {uptime: 64 * SECONDS_STEP, wifi24: band(wifi24), wifi5: band(wifi5)};
}

function telemetry(airtime: AirtimeLoadHistory): MwsLiveTelemetry {
  const empty = {times: [], values: []};

  return {sampledAt: 1, cpu: empty, memory: empty, wifi24: empty, wifi5: empty, airtime};
}

function node(id: string, overrides: Partial<MwsNode> = {}): MwsNode {
  return {
    id,
    cid: null,
    name: id,
    model: null,
    ip: null,
    mac: id,
    isController: false,
    isOnline: true,
    fw: null,
    fwAvailable: null,
    system: null,
    backhaul: null,
    parent: null,
    children: [],
    clients: [],
    dualBand: false,
    hwId: null,
    ports: [],
    fwUpdateAvailable: false,
    fwUpdateSandboxes: [],
    wirelessBands: [],
    deviceErrors: [],
    deleted: false,
    capabilities: {},
    hasModem: false,
    ...overrides,
  };
}

describe('NodeLoadService', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  function makeService(roots: Signal<MwsNode[]>): {service: NodeLoadService; store: LoadThresholdsStore} {
    TestBed.configureTestingModule({
      providers: [
        NodeLoadService,
        LoadThresholdsStore,
        {provide: MwsDataService, useValue: {roots}},
        {provide: SHARED_PLUGIN_STORAGE, useValue: new FakePluginStorage()},
      ],
    });

    return {
      service: TestBed.inject(NodeLoadService),
      store: TestBed.inject(LoadThresholdsStore),
    };
  }

  it('highlights a live extender whose busy band is above the threshold', () => {
    const extender = node(
      'extender',
      {
        mwsdStatus: {state: 'live', lastTelemetryAt: 1},
        liveTelemetry: telemetry(history(20, 85)),
      },
    );
    const controller = node('controller', {isController: true, children: [{type: 'wireless', node: extender}]});
    const {service} = makeService(signal([controller]));
    const result = service.forNode('extender');

    expect([...service.results().keys()]).toEqual(['controller', 'extender']);
    expect(result.wifi5).toMatchObject({kind: 'data', average: 85});
    expect(result.worst).toEqual(result.wifi5);
    expect(result.highlighted).toBe(true);
  });

  it('treats a stale extender as no data even when its last history is busy', () => {
    const extender = node(
      'extender',
      {
        mwsdStatus: {state: 'stale', lastTelemetryAt: 1},
        liveTelemetry: telemetry(history(20, 85)),
      },
    );
    const {service} = makeService(signal([extender]));
    const result = service.forNode('extender');

    expect(result).toEqual({
      wifi24: {kind: 'no-data'},
      wifi5: {kind: 'no-data'},
      worst: {kind: 'no-data'},
      highlighted: false,
    });
  });

  it('assesses the head router, which has no mwsd status', () => {
    const controller = node(
      'controller',
      {
        isController: true,
        liveTelemetry: telemetry(history(85, 20)),
      },
    );
    const {service} = makeService(signal([controller]));

    expect(service.forNode('controller').wifi24).toMatchObject({kind: 'data', average: 85});
    expect(service.forNode('controller').highlighted).toBe(true);
  });

  it('recomputes when the threshold changes', () => {
    const extender = node(
      'extender',
      {
        mwsdStatus: {state: 'live', lastTelemetryAt: 1},
        liveTelemetry: telemetry(history(20, 85)),
      },
    );
    const {service, store} = makeService(signal([extender]));

    expect(service.forNode('extender').highlighted).toBe(true);

    store.setThresholds({threshold: 95, intervalMinutes: 3});

    expect(service.forNode('extender').highlighted).toBe(false);
  });

  it('returns a no-data result for an unknown node id', () => {
    const {service} = makeService(signal([]));

    expect(service.forNode('missing')).toEqual({
      wifi24: {kind: 'no-data'},
      wifi5: {kind: 'no-data'},
      worst: {kind: 'no-data'},
      highlighted: false,
    });
  });
});
