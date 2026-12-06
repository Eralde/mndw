import type {BackendCallOptions, BackendClient, BackendStatus, BackendStatusOptions} from '@mndw/sdk';
import {type TestBackendReply, createTestBackend} from '@mndw/sdk/testing';

type FakeBackendCall = (id: string, options: BackendCallOptions) => TestBackendReply | Promise<TestBackendReply>;
type FakeBackendStatus = (options?: BackendStatusOptions) => Promise<BackendStatus>;

/**
 * Test backend with the two routes mws-page declares (`nodes`, `write`), both answered by `call`. Any other id fails
 * the test. Without `status` the client has no `status` method, which keeps the nodes-error classification of
 * `MwsdStatusService` reachable (a real client always has one).
 */
export function fakeBackend(call: FakeBackendCall, status?: FakeBackendStatus): BackendClient {
  const answer = (request: {id: string; options: BackendCallOptions}): TestBackendReply | Promise<TestBackendReply> => {
    return call(request.id, request.options);
  };
  const backend: Partial<BackendClient> = createTestBackend(
    {nodes: answer, write: answer},
    status === undefined ? {} : {status: (request) => status(request.options)},
  );

  if (status === undefined) {
    delete backend.status;
  }

  return backend as BackendClient;
}
