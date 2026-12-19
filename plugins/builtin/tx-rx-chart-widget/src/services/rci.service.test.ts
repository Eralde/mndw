import type {PluginRciManager, RciQuery} from '@mndw/sdk';
import {TestBed} from '@angular/core/testing';
import {firstValueFrom, of} from 'rxjs';
import {afterEach, describe, expect, it} from 'vitest';

import {RCI_MANAGER} from '../tokens.js';
import {RciService} from './rci.service.js';

function fakeRci(handler: (query: RciQuery | RciQuery[]) => unknown): PluginRciManager {
  return {queue: (query: RciQuery | RciQuery[]) => of(handler(query))} as unknown as PluginRciManager;
}

function service(handler: (query: RciQuery | RciQuery[]) => unknown): RciService {
  TestBed.configureTestingModule({providers: [{provide: RCI_MANAGER, useValue: fakeRci(handler)}]});

  return TestBed.inject(RciService);
}

afterEach(() => {
  TestBed.resetTestingModule();
});

describe('RciService.getInterfaceTraffic', () => {
  it('asks for tx and rx speed in one request and maps the replies into {tx, rx} data arrays', async () => {
    let sent: RciQuery[] = [];
    const svc = service((query) => {
      sent = query as RciQuery[];

      return [{data: [{t: 1, v: 10}]}, {data: [{t: 1, v: 20}]}];
    });

    const result = await firstValueFrom(svc.getInterfaceTraffic('eth0'));

    expect(sent.map((query) => query.data)).toEqual([
      {name: 'eth0', detail: 0, attribute: 'txspeed'},
      {name: 'eth0', detail: 0, attribute: 'rxspeed'},
    ]);
    expect(result.tx).toEqual([{t: 1, v: 10}]);
    expect(result.rx).toEqual([{t: 1, v: 20}]);
  });

  it('falls back to empty arrays when data is absent', async () => {
    const svc = service(() => [{}, {}]);
    const result = await firstValueFrom(svc.getInterfaceTraffic('eth0'));

    expect(result).toEqual({tx: [], rx: []});
  });

  it.each([
    ['an error status', [{status: [{status: 'error', message: 'no such interface'}]}, {data: []}]],
    ['a reply that is not an object', [null, {data: []}]],
    ['a missing reply', [{data: []}]],
  ])('fails on %s', async (_title, replies) => {
    const svc = service(() => replies);

    await expect(firstValueFrom(svc.getInterfaceTraffic('eth0'))).rejects.toThrow('Interface traffic read failed');
  });
});
