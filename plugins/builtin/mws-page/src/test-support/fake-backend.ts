import type {BackendCallOptions, BackendClient, BackendStatus, BackendStatusOptions} from '@mndw/sdk';
import {type TestBackendReply, createTestBackend} from '@mndw/sdk/testing';

type FakeBackendCall = (id: string, options: BackendCallOptions) => TestBackendReply | Promise<TestBackendReply>;
type FakeBackendStatus = (options?: BackendStatusOptions) => Promise<BackendStatus>;

/** A ready service backend status, for tests that exercise a described `status()` route. */
export function readyStatus(): BackendStatus {
  return {kind: 'service', state: 'ready', retryAfterSeconds: null};
}

/**
 * Test backend with the two routes mws-page declares (`nodes`, `write`), both answered by `call`. A request for any
 * other id, including `status()` without a `status` argument, rejects with `TestUnexpectedRequestError`; the service
 * under test may swallow that rejection, so describe `status` whenever a poll can reach it.
 */
export function fakeBackend(call: FakeBackendCall, status?: FakeBackendStatus): BackendClient {
  const answer = (request: {id: string; options: BackendCallOptions}): TestBackendReply | Promise<TestBackendReply> => {
    return call(request.id, request.options);
  };

  return createTestBackend(
    {nodes: answer, write: answer},
    status === undefined ? {} : {status: (request) => status(request.options)},
  );
}
