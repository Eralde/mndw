import type {BackendClient, BackendFetchOptions} from '@mndw/sdk';
import {createTestBackend} from '@mndw/sdk/testing';

export interface FakeBackendHandlers {
  /** Answers `spawn` and `kill`. Called with the route id and the fetch options. */
  fetch?: (id: string, options: BackendFetchOptions) => Promise<Response>;
  /** Answers the `terminal` and `terminal-entware` sockets. Called with the route id only, like `backend.socket(id)`. */
  socket?: (id: string) => WebSocket;
}

/**
 * Test backend with the routes terminal-page declares. A handler that is not given leaves its routes undescribed,
 * so using them fails the test.
 */
export function fakeBackend({fetch, socket}: FakeBackendHandlers): BackendClient {
  const http = (id: string): Record<string, (call: {options: BackendFetchOptions}) => Promise<Response>> => {
    return fetch === undefined ? {} : {[id]: (call) => fetch(id, call.options)};
  };
  const sockets = (id: string): Record<string, () => WebSocket> => {
    return socket === undefined ? {} : {[id]: () => socket(id)};
  };

  return createTestBackend(
    {...http('spawn'), ...http('kill')},
    {sockets: {...sockets('terminal'), ...sockets('terminal-entware')}},
  );
}
