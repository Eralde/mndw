import type {BackendCallOptions, BackendClient, BackendStatus, BackendStatusOptions} from '@mndw/sdk';
import {type TestBackend, type TestBackendReply, createTestBackend} from '@mndw/sdk/testing';

type FakeBackendCall = (id: string, options: BackendCallOptions) => TestBackendReply | Promise<TestBackendReply>;
type FakeBackendStatus = (options?: BackendStatusOptions) => Promise<BackendStatus>;

const createdBackends: TestBackend[] = [];

/** A ready service backend status, for tests that exercise a described `status()` route. */
export function readyStatus(): BackendStatus {
  return {kind: 'service', state: 'ready', retryAfterSeconds: null};
}

/**
 * Test backend with the routes mws-page reads and writes through (`nodes`, `write`, `history`), all answered by
 * `call`. A request for any other id, including `status()` without a `status` argument, rejects with `TestUnexpectedRequestError`; the service
 * under test may swallow that rejection, so describe `status` whenever a poll can reach it. Make it inside the test
 * or a `beforeEach`; a fake made in `beforeAll` or a `describe` body is checked only after the first test.
 */
export function fakeBackend(call: FakeBackendCall, status?: FakeBackendStatus): BackendClient {
  const answer = (request: {id: string; options: BackendCallOptions}): TestBackendReply | Promise<TestBackendReply> => {
    return call(request.id, request.options);
  };
  const backend = createTestBackend(
    {nodes: answer, write: answer, history: answer},
    status === undefined ? {} : {status: (request) => status(request.options)},
  );

  createdBackends.push(backend);

  return backend;
}

/** Fails the current test when any fake backend it created saw an unexpected request. Called from `onTestFinished`. */
export function assertNoUnexpectedFakeBackendRequests(): void {
  for (const backend of createdBackends.splice(0)) {
    backend.assertNoUnexpected();
  }
}
