import {Injectable} from '@angular/core';
import {WlanConfigStore} from '../services/wlan-config.store';
import {createMockWlanSecurity} from './alert-mock-data';

/** The mock page has no controller to read the Wi-Fi networks from: it publishes made-up ones and never asks. */
@Injectable()
export class MockWlanConfigStore extends WlanConfigStore {
  public override start(): void {
    this.publish(createMockWlanSecurity());
  }

  public override refresh(): void {
    // Nothing to read.
  }
}
