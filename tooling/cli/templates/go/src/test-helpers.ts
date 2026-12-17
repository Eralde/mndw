import type {PluginContext} from '@mndw/sdk';
import {type TestBackend, type TestPluginContext, createTestPluginContext} from '@mndw/sdk/testing';

const fixtures: TestPluginContext[] = [];
const backends: TestBackend[] = [];

export function makeStubContext(overrides: {backend?: TestBackend}): PluginContext {
  if (overrides.backend !== undefined) {
    backends.push(overrides.backend);
  }

  const fixture = createTestPluginContext({backend: overrides.backend});

  fixtures.push(fixture);

  return fixture.context;
}

// Releases what the stub contexts hold (overlay layers in the DOM, tickers, subscriptions) and checks that every
// backend call was described.
export function unmountStubContexts(): void {
  for (const fixture of fixtures.splice(0)) {
    fixture.unmount();
  }

  for (const backend of backends.splice(0)) {
    backend.assertNoUnexpected();
  }
}
