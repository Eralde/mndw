import {type HistoryClient, createHistoryClient} from '@mndw/sdk-internal';
import type {SessionGuard} from './session-expiry.js';

/** The reads of `/api/mndw/history`. It keeps nothing: every call asks the daemon. */
export type HistoryService = HistoryClient;

/** A daemon 401 on a history read ends the session the way it does for the other daemon clients. */
export function createHistoryService(
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
  sessionGuard?: SessionGuard,
): HistoryService {
  if (sessionGuard === undefined) {
    return createHistoryClient(fetchImpl);
  }

  return createHistoryClient(async (input, init) => {
    const reportUnauthorized = sessionGuard();
    const response = await fetchImpl(input, init);

    if (response.status === 401) {
      reportUnauthorized();
    }

    return response;
  });
}
