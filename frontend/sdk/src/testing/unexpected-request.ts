/**
 * Thrown by the test fakes (`createTestBackend`, `createTestRci`) for a request the test did not describe.
 * A plugin may catch it like any other failure, so the fakes also record it; `assertNoUnexpected()` on the fake
 * fails the test even when the plugin swallowed the error.
 */
export class TestUnexpectedRequestError extends Error {
  public readonly source: 'backend' | 'rci';
  /** Route id (backend) or command path (RCI). */
  public readonly target: string;

  constructor(source: 'backend' | 'rci', target: string, message: string) {
    super(message);

    this.name = 'TestUnexpectedRequestError';
    this.source = source;
    this.target = target;
  }
}

export function assertNoUnexpectedRequests(
  fake: string,
  unexpected: readonly TestUnexpectedRequestError[],
): void {
  if (unexpected.length === 0) {
    return;
  }

  const lines = unexpected.map((error) => `  - ${error.message}`).join('\n');

  throw new Error(`${fake} received ${unexpected.length} unexpected request(s):\n${lines}`);
}
