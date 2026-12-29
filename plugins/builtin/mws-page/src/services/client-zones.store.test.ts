import {TestBed} from '@angular/core/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {loadFixture} from '../fixtures/load';
import {RCI_MANAGER} from '../tokens';
import {ClientZonesStore} from './client-zones.store';

const zoneAnswer = (): unknown => loadFixture('show-sc-mws-zone.json');
const identificationAnswer = (): unknown => loadFixture('show-identification.json');

/** A macrotask turn drains every pending microtask, however many awaits the store chains. */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

describe('ClientZonesStore', () => {
  let query: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    TestBed.resetTestingModule();

    query = vi.fn(() => Promise.resolve([zoneAnswer(), identificationAnswer()]));

    TestBed.configureTestingModule({
      providers: [ClientZonesStore, {provide: RCI_MANAGER, useValue: {query}}],
    });
  });

  afterEach(() => {
    TestBed.resetTestingModule();
  });

  const makeStore = (): ClientZonesStore => TestBed.inject(ClientZonesStore);

  it('reads nothing until refresh is called, and then reads zone and identification in one batch', async () => {
    const store = makeStore();

    expect(query).not.toHaveBeenCalled();
    expect(store.zones().entries.size).toBe(0);

    store.refresh();
    await settle();

    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0]).toEqual([{path: 'show.sc.mws.zone'}, {path: 'show.identification'}]);
  });

  it('groups the cids by lowercase MAC, drops repeats and keeps the stored order', async () => {
    const store = makeStore();

    store.refresh();
    await settle();

    const {entries, controllerCid} = store.zones();

    expect([...entries.entries()]).toEqual([
      ['02:7d:4a:91:c3:43', ['11111111-aaaa-4bbb-8ccc-000000000001', '11111111-aaaa-4bbb-8ccc-000000000002']],
      ['02:7d:4a:91:c3:44', ['11111111-aaaa-4bbb-8ccc-000000000001']],
    ]);
    expect(controllerCid).toBe('11111111-aaaa-4bbb-8ccc-0000000000c0');
  });

  it('shows no marks for an empty zone answer', async () => {
    query.mockResolvedValue([[], identificationAnswer()]);

    const store = makeStore();

    store.refresh();
    await settle();

    expect(store.zones().entries.size).toBe(0);
  });

  it.each([
    ['a rejected read', () => Promise.reject(new Error('offline'))],
    ['a refused zone read', () => Promise.resolve([{status: [{status: 'error', message: 'denied'}]}, {}])],
    ['an unreadable zone entry', () => Promise.resolve([[{mac: 'nope', cid: 'x'}], identificationAnswer()])],
  ])('clears the marks without throwing after %s, and recovers on the next refresh', async (_name, fail) => {
    const store = makeStore();

    store.refresh();
    await settle();
    expect(store.zones().entries.size).toBe(2);

    query.mockImplementationOnce(fail);
    store.refresh();
    await settle();
    expect(store.zones().entries.size).toBe(0);
    expect(store.zones().controllerCid).toBeNull();

    store.refresh();
    await settle();
    expect(store.zones().entries.size).toBe(2);
  });

  it('keeps the marks when only the controller cid is missing', async () => {
    query.mockResolvedValue([zoneAnswer(), {status: [{status: 'error', message: 'denied'}]}]);

    const store = makeStore();

    store.refresh();
    await settle();

    expect(store.zones().entries.size).toBe(2);
    expect(store.zones().controllerCid).toBeNull();
  });

  it('queues one more read when refresh is called during a read', async () => {
    let release: (answers: unknown) => void = () => undefined;

    query.mockImplementationOnce(() =>
      new Promise((resolve) => {
        release = resolve;
      })
    );

    const store = makeStore();

    store.refresh();
    store.refresh();
    store.refresh();
    expect(query).toHaveBeenCalledTimes(1);

    release([[], identificationAnswer()]);
    await settle();

    expect(query).toHaveBeenCalledTimes(2);
    expect(store.zones().entries.size).toBe(2);
  });

  it('shows what a write stored for one client at once, and drops the mark when the client may use every node', async () => {
    const store = makeStore();

    store.refresh();
    await settle();
    store.remember('02:7D:4A:91:C3:99', ['11111111-aaaa-4bbb-8ccc-000000000002']);
    store.remember('02:7d:4a:91:c3:43', []);

    expect([...store.zones().entries.keys()]).toEqual(['02:7d:4a:91:c3:44', '02:7d:4a:91:c3:99']);
    expect(store.zones().controllerCid).toBe('11111111-aaaa-4bbb-8ccc-0000000000c0');
  });
});
