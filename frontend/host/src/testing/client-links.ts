import type {ClientLinksClient} from '../services/domain/clients/client-links-client.js';

export interface FakeClientLinks extends ClientLinksClient {
  /** How many times the memory was read. */
  readonly reads: () => number;
}

/** A memory client that says the extra features are off, and counts how often it is read. */
export function createFakeClientLinks(): FakeClientLinks {
  let reads = 0;

  return {
    read: () => {
      reads += 1;

      return Promise.resolve({state: 'off', updatedAt: null, entries: new Map()});
    },
    forget: () => Promise.resolve(),
    reads: () => reads,
  };
}
