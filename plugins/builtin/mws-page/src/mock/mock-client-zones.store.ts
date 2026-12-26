import {Injectable} from '@angular/core';
import {ClientZonesStore} from '../services/client-zones.store';
import {cid, clientMac} from './large-mock-data';

/** The first mock client, limited to the first two mock extenders, so the mock page shows one mark. */
@Injectable()
export class MockClientZonesStore extends ClientZonesStore {
  public override refresh(): void {
    this.publish({entries: new Map([[clientMac(0), [cid(0), cid(1)]]]), controllerCid: null});
  }
}
