import {TestBed} from '@angular/core/testing';
import {findNodeById} from '../domain/mws/map-builder';
import {extenderMac} from '../mock/large-mock-data';
import {countClients, countNodes, fakeBackend, goodApi, makeMockService} from '../test-support/mws-data-test-support';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

describe('MwsMockDataService', () => {
  beforeEach(() => {
    TestBed.resetTestingModule();
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  it('publishes generated data without calling RCI', () => {
    const api = goodApi();
    const fetch = vi.fn();
    const service = makeMockService(api, {mode: 'large', extenders: 5, clients: 17}, fakeBackend(fetch));

    service.start();

    expect(service.phase()).toBe('ready');
    expect(countNodes(service.roots())).toBe(6);
    expect(countClients(service.roots())).toBe(17);
    expect(api.showVersion).not.toHaveBeenCalled();
    expect(api.showMwsMember).not.toHaveBeenCalled();
    expect(api.showDeviceList).not.toHaveBeenCalled();
    expect(api.showBridge0).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(service.extraFeaturesAvailability()).toBe('unavailable');
    expect(service.extraFeaturesPresentation()).toBe('unavailable');
    expect(findNodeById(service.roots(), extenderMac(0))?.mwsdStatus?.state).toBe('live');
  });
});
