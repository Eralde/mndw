import {TestBed} from '@angular/core/testing';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {RCI_MANAGER} from '../tokens';
import {createLargeMockSnapshot} from './large-mock-data';
import {MockClientZonesStore} from './mock-client-zones.store';

describe('MockClientZonesStore', () => {
  let query: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    TestBed.resetTestingModule();

    query = vi.fn();

    TestBed.configureTestingModule({
      providers: [MockClientZonesStore, {provide: RCI_MANAGER, useValue: {query}}],
    });
  });

  afterEach(() => TestBed.resetTestingModule());

  it('limits one client of the mock data to mock extenders without asking the device', () => {
    const store = TestBed.inject(MockClientZonesStore);
    const snapshot = createLargeMockSnapshot(3, 4);

    store.refresh();

    const [[mac, cids]] = [...store.zones().entries];

    expect(snapshot.hosts.map((host) => host.mac)).toContain(mac);
    expect(cids.every((value) => snapshot.members.some((member) => member.cid === value))).toBe(true);
    expect(query).not.toHaveBeenCalled();
  });
});
