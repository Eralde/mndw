import type {BackendClient, PluginContext} from '@mndw/sdk';
import {type TestPluginContext, createTestPluginContext} from '@mndw/sdk/testing';

const fixtures: TestPluginContext[] = [];

export function makeStubContext(overrides: {backend?: Partial<BackendClient>}): PluginContext {
  const fixture = createTestPluginContext({backend: overrides.backend as BackendClient | undefined});

  fixtures.push(fixture);

  return fixture.context;
}

// Releases what the stub contexts hold (overlay layers in the DOM, tickers, subscriptions).
export function unmountStubContexts(): void {
  for (const fixture of fixtures.splice(0)) {
    fixture.unmount();
  }
}
